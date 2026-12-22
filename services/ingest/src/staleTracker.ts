import { Quality, type ProcessedSample, type QualityCode } from '@igpms/shared';

export interface TrackedChannel {
  id: number;
  /** Gateway tag or safety system tag that delivers this channel. */
  sourceId: string;
  staleTimeoutMs: number;
}

interface ChannelState {
  channel: TrackedChannel;
  lastSeen: number;
  quality: QualityCode;
}

/**
 * Stale and communication-loss detection (SDD 4.3).
 *
 * Only live samples count as fresh data. Backfilled samples fill history but
 * say nothing about whether the channel is reporting now.
 */
export class StaleTracker {
  private readonly channels = new Map<number, ChannelState>();
  private readonly offlineSources = new Set<string>();

  /** startTime counts as "last seen" for every channel, so a channel that never reports goes STALE. */
  constructor(channels: Iterable<TrackedChannel>, startTime: number) {
    for (const channel of channels) {
      this.channels.set(channel.id, { channel, lastSeen: startTime, quality: Quality.GOOD });
    }
  }

  quality(channelId: number): QualityCode | undefined {
    return this.channels.get(channelId)?.quality;
  }

  /** Records a processed sample. A live sample also shows its source is online. */
  observe(sample: ProcessedSample): void {
    if (sample.source !== 'live') return;
    const st = this.channels.get(sample.channelId);
    if (st === undefined) return;
    st.lastSeen = sample.recvTs;
    st.quality = sample.quality;
    this.offlineSources.delete(st.channel.sourceId);
  }

  /** Called every 500 ms. Returns synthetic STALE samples for channels that went quiet. */
  sweep(now: number): ProcessedSample[] {
    const out: ProcessedSample[] = [];
    for (const st of this.channels.values()) {
      if (st.quality === Quality.STALE) continue;
      if (this.offlineSources.has(st.channel.sourceId)) continue;
      if (now - st.lastSeen > st.channel.staleTimeoutMs) {
        st.quality = Quality.STALE;
        out.push(synthetic(st.channel.id, now, Quality.STALE));
      }
    }
    return out;
  }

  /**
   * Gateway or safety system status from MQTT (Last Will or heartbeat).
   * Offline: every channel of that source becomes COMM_LOST at once.
   * Online: channels stay COMM_LOST until fresh data arrives, and go STALE
   * if none arrives within their timeout.
   */
  sourceStatus(sourceId: string, online: boolean, now: number): ProcessedSample[] {
    const out: ProcessedSample[] = [];
    if (online) {
      this.offlineSources.delete(sourceId);
      for (const st of this.channels.values()) {
        if (st.channel.sourceId === sourceId) st.lastSeen = now;
      }
      return out;
    }
    this.offlineSources.add(sourceId);
    for (const st of this.channels.values()) {
      if (st.channel.sourceId !== sourceId || st.quality === Quality.COMM_LOST) continue;
      st.quality = Quality.COMM_LOST;
      out.push(synthetic(st.channel.id, now, Quality.COMM_LOST));
    }
    return out;
  }
}

function synthetic(channelId: number, now: number, quality: QualityCode): ProcessedSample {
  return { channelId, ts: now, value: null, quality, flags: 0, recvTs: now, source: 'synthetic' };
}
