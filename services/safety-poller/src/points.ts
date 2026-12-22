import type { QualityName } from '@igpms/shared';
import { MAX_BITS, MAX_REGISTERS, type ReadFunctionCode } from './modbus.js';

/**
 * Where a channel's value sits in the safety controller, from
 * channels.source_address. Grammar:
 *
 *   co:<n>                coil (function 1), value 0 or 1
 *   di:<n>                discrete input (function 2)
 *   hr:<n>[.<bit>][:<type>][*<scale>]   holding register (function 3)
 *   ir:<n>[.<bit>][:<type>][*<scale>]   input register (function 4)
 *
 * <n> is the 0-based protocol address. <type> is u16 (default), i16, u32,
 * i32 or f32; add "sw" (u32sw, f32sw) when the controller puts the low word
 * first. <bit> picks one bit (0-15) of a register.
 * Examples: ir:100:f32, hr:20:i16*0.1, hr:300.4
 */
export type Table = 'co' | 'di' | 'hr' | 'ir';
export type RegType = 'u16' | 'i16' | 'u32' | 'i32' | 'f32';

export interface Address {
  table: Table;
  offset: number;
  type: RegType;
  wordSwap: boolean;
  bit?: number;
  scale: number;
}

const FC: Record<Table, ReadFunctionCode> = { co: 1, di: 2, hr: 3, ir: 4 };
const RE = /^(co|di|hr|ir):(\d{1,5})(?:\.(\d{1,2}))?(?::(u16|i16|u32|i32|f32)(sw)?)?(?:\*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?))?$/i;

export function parseAddress(s: string): Address {
  const m = RE.exec(s.trim());
  if (m === null) throw new Error(`bad safety controller address "${s}"`);
  const table = (m[1] as string).toLowerCase() as Table;
  const offset = Number(m[2]);
  const bit = m[3] === undefined ? undefined : Number(m[3]);
  const type = ((m[4] as string | undefined)?.toLowerCase() ?? 'u16') as RegType;
  const scale = m[6] === undefined ? 1 : Number(m[6]);
  const bitTable = table === 'co' || table === 'di';
  if (offset > 0xffff) throw new Error(`address out of range in "${s}"`);
  if (bitTable && (m[3] !== undefined || m[4] !== undefined || m[6] !== undefined)) throw new Error(`coils and discrete inputs take no bit, type or scale: "${s}"`);
  if (bit !== undefined && (bit > 15 || m[4] !== undefined || m[6] !== undefined)) throw new Error(`a register bit is 0-15 and takes no type or scale: "${s}"`);
  if (m[5] !== undefined && !['u32', 'i32', 'f32'].includes(type)) throw new Error(`word swap needs a 32-bit type: "${s}"`);
  if (!Number.isFinite(scale) || scale === 0) throw new Error(`bad scale in "${s}"`);
  if (registerCount({ table, type, bit }) + offset > 0x10000) throw new Error(`address out of range in "${s}"`);
  return { table, offset, type, wordSwap: m[5] !== undefined, scale, ...(bit !== undefined && { bit }) };
}

function registerCount(a: Pick<Address, 'table' | 'type' | 'bit'>): number {
  if (a.table === 'co' || a.table === 'di' || a.bit !== undefined) return 1;
  return a.type === 'u16' || a.type === 'i16' ? 1 : 2;
}

export interface ReadRequest {
  fc: ReadFunctionCode;
  start: number;
  count: number;
}

/**
 * Groups addresses into as few reads as possible. Neighbours are merged when
 * the gap between them is at most maxGap, within the protocol limit per read.
 */
export function planReads(addresses: readonly Address[], maxGap = 8): ReadRequest[] {
  const out: ReadRequest[] = [];
  for (const table of ['co', 'di', 'hr', 'ir'] as const) {
    const limit = table === 'co' || table === 'di' ? MAX_BITS : MAX_REGISTERS;
    const spans = addresses
      .filter((a) => a.table === table)
      .map((a) => [a.offset, a.offset + registerCount(a)] as const)
      .sort((x, y) => x[0] - y[0]);
    let cur: ReadRequest | undefined;
    for (const [lo, hi] of spans) {
      if (cur !== undefined && lo <= cur.start + cur.count + maxGap && Math.max(hi, cur.start + cur.count) - cur.start <= limit) {
        cur.count = Math.max(cur.count, hi - cur.start);
      } else {
        cur = { fc: FC[table], start: lo, count: hi - lo };
        out.push(cur);
      }
    }
  }
  return out;
}

export function requestFor(a: Address, reads: readonly ReadRequest[]): ReadRequest | undefined {
  return reads.find((r) => r.fc === FC[a.table] && a.offset >= r.start && a.offset + registerCount(a) <= r.start + r.count);
}

/** Decodes one value from a read result (register words or bits). */
export function decode(a: Address, req: ReadRequest, data: readonly (number | boolean)[]): number {
  const i = a.offset - req.start;
  if (a.table === 'co' || a.table === 'di') return data[i] === true ? 1 : 0;
  const w0 = data[i] as number;
  if (a.bit !== undefined) return (w0 >> a.bit) & 1;
  let raw: number;
  if (a.type === 'u16') raw = w0;
  else if (a.type === 'i16') raw = w0 >= 0x8000 ? w0 - 0x10000 : w0;
  else {
    const w1 = data[i + 1] as number;
    const [hi, lo] = a.wordSwap ? [w1, w0] : [w0, w1];
    const b = Buffer.alloc(4);
    b.writeUInt16BE(hi, 0);
    b.writeUInt16BE(lo, 2);
    raw = a.type === 'u32' ? b.readUInt32BE(0) : a.type === 'i32' ? b.readInt32BE(0) : b.readFloatBE(0);
  }
  return raw * a.scale;
}

/** A channel the poller reads (channels with source = safety_system). */
export interface SafetyPoint {
  channelId: number;
  deviceId: number;
  /** PV, ALM, FLT, INH, DIAG or RUN. */
  param: string;
  address: Address;
}

export interface PointReading {
  value: number | null;
  /** False when the read covering this point failed. */
  ok: boolean;
}

/**
 * Quality of each point (SDD 4.1). Status channels (ALM, FLT, INH, ...) are
 * GOOD when read. A PV takes its quality from the same detector's status
 * channels: fault gives BAD with no value, inhibit gives INHIBITED. If a
 * status channel could not be read, the PV is UNCERTAIN.
 */
export function pointQualities(
  points: readonly SafetyPoint[],
  readings: ReadonlyMap<number, PointReading>,
): Map<number, { v: number | null; q: QualityName; state?: string }> {
  const status = new Map<string, PointReading>();
  for (const p of points) if (p.param === 'FLT' || p.param === 'INH') status.set(`${p.deviceId}:${p.param}`, readings.get(p.channelId) as PointReading);
  const out = new Map<number, { v: number | null; q: QualityName; state?: string }>();
  for (const p of points) {
    const r = readings.get(p.channelId);
    if (r === undefined || !r.ok || r.value === null || !Number.isFinite(r.value)) {
      out.set(p.channelId, { v: null, q: 'BAD', state: 'READ_ERROR' });
      continue;
    }
    if (p.param !== 'PV') {
      out.set(p.channelId, { v: r.value, q: 'GOOD' });
      continue;
    }
    const flt = status.get(`${p.deviceId}:FLT`);
    const inh = status.get(`${p.deviceId}:INH`);
    if (flt?.ok && flt.value !== 0) out.set(p.channelId, { v: null, q: 'BAD', state: 'FAULT' });
    else if (inh?.ok && inh.value !== 0) out.set(p.channelId, { v: r.value, q: 'INHIBITED', state: 'INHIBIT' });
    else if ((flt !== undefined && !flt.ok) || (inh !== undefined && !inh.ok)) out.set(p.channelId, { v: r.value, q: 'UNCERTAIN', state: 'STATUS_UNKNOWN' });
    else out.set(p.channelId, { v: r.value, q: 'GOOD' });
  }
  return out;
}
