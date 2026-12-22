/**
 * Floor plan rules (SDD 12.3). Plain functions so they can be tested without
 * Leaflet or a browser.
 *
 * Plan coordinates are image pixels, x to the right and y down (migration 005).
 * Leaflet's flat map (CRS.Simple) has y up, so a point becomes [height - y, x].
 */
import { formatReading, isUnacked, type AlarmRow, type ChannelReading, type Priority, PRIORITY_STYLE } from './display.js';

export const toLatLng = (x: number, y: number, height: number): [number, number] => [height - y, x];

export type MarkerKind = 'alarm' | 'fault' | 'good' | 'none';

export interface DeviceMarker {
  kind: MarkerKind;
  /** First line: the reading, or the state when there is no good reading. */
  text: string;
  /** Highest priority among the device's open alarms. */
  priority?: Priority;
  unacked: boolean;
  /** Channel to open on click: the PV channel, else the first one. */
  channelId?: number;
}

/**
 * What a device marker shows. An open alarm on any of the device's channels
 * wins. Otherwise the PV reading follows the display rule (SDD 4.4): only a
 * GOOD reading is a plain number.
 */
export function deviceMarker(
  channels: readonly { id: number; param: string }[],
  latest: ReadonlyMap<number, ChannelReading>,
  alarms: Iterable<AlarmRow>,
  now: number,
): DeviceMarker {
  const ids = new Set(channels.map((c) => c.id));
  const pv = channels.find((c) => c.param === 'PV') ?? channels[0];
  let priority: Priority | undefined;
  let unacked = false;
  for (const a of alarms) {
    if (a.channelId === null || !ids.has(a.channelId)) continue;
    if (priority === undefined || PRIORITY_STYLE[a.priority].rank < PRIORITY_STYLE[priority].rank) priority = a.priority;
    if (isUnacked(a.state)) unacked = true;
  }
  const reading = pv === undefined ? undefined : latest.get(pv.id);
  const r = reading === undefined ? undefined : formatReading(reading, now);
  const base = { unacked, ...(pv !== undefined && { channelId: pv.id }) };
  if (priority !== undefined) return { ...base, kind: 'alarm', priority, text: r?.text ?? 'Alarm' };
  if (r === undefined) return { ...base, kind: 'none', text: 'No reading' };
  return { ...base, kind: r.good ? 'good' : 'fault', text: r.text };
}

/**
 * Map extent in plan pixels: the plan image when there is one, else a box
 * around the zone outlines and devices with a margin. Null when there is
 * nothing to place.
 */
export function planExtent(
  plan: { width: number; height: number } | null,
  zones: readonly { points: [number, number][] | null }[],
  devices: readonly { x: number | null; y: number | null }[],
): { width: number; height: number } | null {
  if (plan !== null) return plan;
  let w = 0;
  let h = 0;
  for (const z of zones) for (const [x, y] of z.points ?? []) [w, h] = [Math.max(w, x), Math.max(h, y)];
  for (const d of devices) if (d.x !== null && d.y !== null) [w, h] = [Math.max(w, d.x), Math.max(h, d.y)];
  if (w <= 0 || h <= 0) return null;
  return { width: Math.ceil(w * 1.05), height: Math.ceil(h * 1.05) };
}

/**
 * Top-left corner of a polygon's bounding box, for its label. A corner rather
 * than the middle, where detectors and equipment usually are.
 */
export function labelPoint(points: readonly [number, number][]): [number, number] {
  return [Math.min(...points.map((p) => p[0])), Math.min(...points.map((p) => p[1]))];
}
