import { EventEmitter } from 'events';
import { type IClientOptions, type MqttClient } from 'mqtt';
import { connectAsync, endAsync, randomUUID, subscribeAsync } from '@igpms/shared';
import { parseSourceStatus, parseSourceTopic, topics, type AlarmCommand, type AlarmCommandReply, type ProcBatch, type SourceStatus } from '@igpms/shared';

/** Alarm topic payload as the API reads it (published by the alarm service). */
export interface AlarmBusMessage {
  sent: number | null;
  tIng: number | null;
  tAlm: number;
  events: {
    ruleId: number;
    alarmId: number | null;
    channelId: number;
    zoneId: number | null;
    priority: string;
    from: string;
    to: string;
    cause: string;
    ts: number;
    value: number | null;
    userId?: number;
    comment?: string;
  }[];
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type AlarmCommandRequest = DistributiveOmit<AlarmCommand, 'requestId' | 'replyTo'>;

/** Push notification from the notification service, for one user. */
export interface NotifyMessage {
  id: number;
  alarmId: number | null;
  incidentId?: number | null;
  subject: string;
  body: string;
  ts: number;
}

/** Incident change on the incident topic. incident is the API's incident row. */
export interface IncidentMessage {
  type: 'incident.created' | 'incident.updated';
  incident: { id: number; zones: { id: number }[] } & Record<string, unknown>;
}

/** Findings from active AI models on the ai topic (services/ai runner.py). Shadow results are never published. */
export interface AiBusMessage {
  type: 'ai_predictions';
  ts: string;
  predictions: {
    deploymentId: number;
    model: string;
    channelId: number;
    tag: string;
    zoneId: number | null;
    outcome: string;
    score: number | null;
    confidence: number | null;
    explanation: string | null;
  }[];
}

/** Heartbeat on the sys topic (shared startHeartbeat, and the AI service). */
export interface Heartbeat {
  service: string;
  instance?: string;
  ts?: string;
  [k: string]: unknown;
}

export interface BusEvents {
  proc: [ProcBatch];
  alarm: [AlarmBusMessage];
  notify: [string, NotifyMessage];
  incident: [IncidentMessage];
  /** Gateway (gw) or safety poller (sc) status: online, or offline from the broker Last Will. */
  sourceStatus: ['gw' | 'sc', string, SourceStatus];
  ai: [AiBusMessage];
  sys: [Heartbeat];
}

// Node 12's EventEmitter types are not generic, so the event names and
// argument lists are declared here instead.
export interface Bus {
  on<K extends keyof BusEvents>(event: K, listener: (...args: BusEvents[K]) => void): this;
  off<K extends keyof BusEvents>(event: K, listener: (...args: BusEvents[K]) => void): this;
  emit<K extends keyof BusEvents>(event: K, ...args: BusEvents[K]): boolean;
}

/**
 * The API service's MQTT connection. Receives proc and alarm messages for
 * WebSocket clients, and sends operator actions to the alarm service.
 */
export class Bus extends EventEmitter {
  private readonly pending = new Map<string, { resolve: (r: AlarmCommandReply) => void; timer: NodeJS.Timeout }>();
  private readonly t;
  private readonly replyTopic: string;

  private constructor(
    readonly client: MqttClient,
    private readonly site: string,
    clientId: string,
  ) {
    super();
    this.t = topics(site);
    this.replyTopic = this.t.reply(clientId);
  }

  static async connect(url: string, site: string, opts: IClientOptions = {}): Promise<Bus> {
    const clientId = `igpms-api-${site}-${randomUUID().slice(0, 8)}`;
    const client = await connectAsync(url, { clientId, ...opts });
    const bus = new Bus(client, site, clientId);
    client.on('message', (topic: string, payload: Buffer) => bus.onMessage(topic, payload));
    await subscribeAsync(client, { [bus.t.proc]: { qos: 0 }, [bus.t.alarm]: { qos: 1 }, [bus.replyTopic]: { qos: 1 }, [bus.t.notifyAll]: { qos: 1 }, [bus.t.incident]: { qos: 1 },
      [bus.t.gwStatus('+')]: { qos: 1 }, [bus.t.scStatus('+')]: { qos: 1 }, [bus.t.ai]: { qos: 1 }, [bus.t.sys]: { qos: 0 } });
    return bus;
  }

  get connected(): boolean {
    return this.client.connected;
  }

  /** Sends an operator action and waits for the alarm service's answer. */
  sendAlarmCommand(cmd: AlarmCommandRequest, timeoutMs = 3000): Promise<AlarmCommandReply> {
    const requestId = randomUUID();
    const full = { ...cmd, requestId, replyTo: this.replyTopic } as AlarmCommand;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve({ requestId, ok: false, error: { code: 'ALARM_SERVICE_TIMEOUT', message: 'alarm service did not answer' } });
      }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      this.client.publish(this.t.alarmCmd, JSON.stringify(full), { qos: 1 });
    });
  }

  /** Tells the services that configuration changed (topic config, SDD 7.3). */
  publishConfig(entity: string): void {
    this.client.publish(this.t.config, JSON.stringify({ entity, ts: Date.now() }), { qos: 1 });
  }

  /** Tells every API instance, this one included, that an incident changed. */
  publishIncident(msg: IncidentMessage): void {
    this.client.publish(this.t.incident, JSON.stringify(msg), { qos: 1 });
  }

  close(): Promise<void> {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    return endAsync(this.client);
  }

  private onMessage(topic: string, payload: Buffer): void {
    let body: unknown;
    try {
      body = JSON.parse(payload.toString('utf8'));
    } catch {
      return;
    }
    if (topic === this.replyTopic) {
      const reply = body as AlarmCommandReply;
      const p = this.pending.get(reply.requestId);
      if (p === undefined) return;
      clearTimeout(p.timer);
      this.pending.delete(reply.requestId);
      p.resolve(reply);
    } else if (topic === this.t.proc) {
      this.emit('proc', body as ProcBatch);
    } else if (topic === this.t.alarm) {
      this.emit('alarm', body as AlarmBusMessage);
    } else if (topic === this.t.incident) {
      this.emit('incident', body as IncidentMessage);
    } else if (topic.startsWith(this.t.notify(''))) {
      this.emit('notify', topic.slice(this.t.notify('').length), body as NotifyMessage);
    } else if (topic === this.t.ai) {
      const m = body as AiBusMessage;
      if (m?.type === 'ai_predictions' && Array.isArray(m.predictions)) this.emit('ai', m);
    } else if (topic === this.t.sys) {
      const h = body as Heartbeat;
      if (typeof h?.service === 'string' && h.service.length > 0 && h.service.length <= 64) this.emit('sys', h);
    } else {
      const src = parseSourceTopic(this.site, topic);
      const status = src?.kind === 'status' ? parseSourceStatus(body) : undefined;
      if (src !== undefined && status !== undefined) this.emit('sourceStatus', src.sourceType, src.source, status);
    }
  }
}
