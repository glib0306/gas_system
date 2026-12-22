import express from 'express';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { fromSqlDateTime, Quality, qualityName } from '@igpms/shared';
import { intParam, isoTime, type RouteKit } from './routeKit.js';

/*
 * Safety systems and ventilation, read only (SDD 7.2, SRS Modules 07 and 08).
 * IGPMS never writes to the safety controller and, in phase 1, never commands
 * a fan. These endpoints show what the poller and the gateways report.
 */

export type VentStatus = 'running' | 'stopped' | 'fault' | 'low_airflow' | 'unknown';

export interface Reading {
  value: number | null;
  quality: number;
  ts: number;
  staleMs: number;
}

/** Airflow below this share of design flow counts as low. */
export const LOW_AIRFLOW_SHARE = 0.8;

const usable = (r: Reading | undefined, now: number): r is Reading & { value: number } =>
  r !== undefined && r.value !== null && r.quality <= Quality.UNCERTAIN && now - r.ts <= r.staleMs;

/**
 * Status from the linked channels. A fault input wins; then the run signal;
 * then airflow against design. Without a usable run or airflow reading the
 * status is unknown, never assumed running.
 */
export function ventilationStatus(v: { run?: Reading; fault?: Reading; airflow?: Reading; designAirflow: number | null }, now: number): VentStatus {
  if (usable(v.fault, now) && v.fault.value >= 0.5) return 'fault';
  const runKnown = usable(v.run, now);
  if (runKnown && (v.run as Reading & { value: number }).value < 0.5) return 'stopped';
  if (usable(v.airflow, now) && v.designAirflow !== null && v.designAirflow > 0) {
    return v.airflow.value < LOW_AIRFLOW_SHARE * v.designAirflow ? 'low_airflow' : 'running';
  }
  return runKnown ? 'running' : 'unknown';
}

/** The poller marks a controller comm_lost; if the poller itself stops, the age shows it. Three missed polls, at least 10 s. */
export function safetyStale(lastSeen: number | null, pollMs: number, now: number): boolean {
  return lastSeen === null || now - lastSeen > Math.max(10_000, 3 * pollMs);
}

export async function loadSafetySystems(pool: Pool, t: number) {
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT s.*, (SELECT COUNT(*) FROM devices d WHERE d.safety_system_id = s.id) AS devices,
            (SELECT COUNT(*) FROM channels c WHERE c.source = 'safety_system' AND c.device_id IN (SELECT d.id FROM devices d WHERE d.safety_system_id = s.id)) AS channels
       FROM safety_systems s ORDER BY s.tag`,
  );
  return rows.map((s) => {
      const lastSeen = s.last_seen_at === null ? null : fromSqlDateTime(s.last_seen_at as string);
      return {
        id: s.id as number,
        tag: s.tag as string,
        name: s.name as string,
        vendor: s.vendor as string | null,
        model: s.model as string | null,
        protocol: s.protocol as string,
        pollMs: s.poll_ms as number,
        status: s.status as string,
        lastSeenAt: isoTime(s.last_seen_at),
        stale: safetyStale(lastSeen, s.poll_ms as number, t),
        devices: Number(s.devices),
        channels: Number(s.channels),
      };
    });
}

export async function loadVentilation(pool: Pool, t: number, zoneId?: number) {
  const params: unknown[] = [];
  let where = '';
  if (zoneId !== undefined) {
    where = ' WHERE v.zone_id = ?';
    params.push(zoneId);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT v.*, z.code AS zone_code, z.name AS zone_name FROM ventilation_systems v JOIN zones z ON z.id = v.zone_id${where} ORDER BY v.tag`,
    params,
  );
  const ids = rows.flatMap((v) => [v.fan_run_channel_id, v.fan_fault_channel_id, v.airflow_channel_id, v.dp_channel_id]).filter((x): x is number => x !== null);
  const values = new Map<number, Reading & { tag: string; unit: string | null }>();
  if (ids.length > 0) {
    const [vals] = await pool.query<RowDataPacket[]>(
      `SELECT c.id, c.tag, c.unit, c.stale_timeout_ms, l.ts, l.value, l.quality
         FROM channels c LEFT JOIN channel_last_value l ON l.channel_id = c.id WHERE c.id IN (?)`,
      [[...new Set(ids)]],
    );
    for (const v of vals) {
      values.set(v.id as number, {
        tag: v.tag as string,
        unit: v.unit as string | null,
        value: v.value === null || v.value === undefined ? null : Number(v.value),
        quality: v.quality === null ? Quality.COMM_LOST : (v.quality as number),
        ts: v.ts === null ? 0 : fromSqlDateTime(v.ts as string),
        staleMs: v.stale_timeout_ms as number,
      });
    }
  }
  const point = (id: number | null) => {
    if (id === null) return null;
    const v = values.get(id);
    if (v === undefined) return null;
    const stale = v.ts === 0 || t - v.ts > v.staleMs;
    return {
      channelId: id,
      tag: v.tag,
      unit: v.unit,
      value: v.value,
      quality: qualityName((stale && v.quality <= Quality.UNCERTAIN ? Quality.STALE : v.quality) as Parameters<typeof qualityName>[0]),
      ts: v.ts === 0 ? null : new Date(v.ts).toISOString(),
    };
  };
  const get = (id: number | null) => (id === null ? undefined : values.get(id));
  return rows.map((v) => ({
      id: v.id as number,
      tag: v.tag as string,
      name: v.name as string,
      zone: { id: v.zone_id as number, code: v.zone_code as string, name: v.zone_name as string },
      designAirflow: v.design_airflow === null ? null : Number(v.design_airflow),
      designAirflowUnit: v.design_airflow_unit as string | null,
      status: ventilationStatus(
        {
          ...(get(v.fan_run_channel_id) && { run: get(v.fan_run_channel_id) }),
          ...(get(v.fan_fault_channel_id) && { fault: get(v.fan_fault_channel_id) }),
          ...(get(v.airflow_channel_id) && { airflow: get(v.airflow_channel_id) }),
          designAirflow: v.design_airflow === null ? null : Number(v.design_airflow),
        },
        t,
      ),
      run: point(v.fan_run_channel_id),
      fault: point(v.fan_fault_channel_id),
      airflow: point(v.airflow_channel_id),
      dp: point(v.dp_channel_id),
    }));
}


export function plantRouter(kit: RouteKit): express.Router {
  const { pool, now, authenticate, requirePerm } = kit;
  const r = express.Router();

  r.get('/safety-systems', authenticate(), requirePerm('monitor.view'), async (_req, res) => {
    const t = now();
    res.json({ time: new Date(t).toISOString(), safetySystems: await loadSafetySystems(pool, t) });
  });

  r.get('/ventilation', authenticate(), requirePerm('monitor.view'), async (req, res) => {
    const zoneId = req.query.zoneId === undefined ? undefined : intParam(req.query.zoneId, 'zoneId');
    const t = now();
    res.json({ time: new Date(t).toISOString(), ventilation: await loadVentilation(pool, t, zoneId) });
  });

  return r;
}
