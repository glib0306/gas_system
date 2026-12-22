import type { Pool, RowDataPacket } from 'mysql2/promise';
import { parseAddress, type SafetyPoint } from './points.js';

export interface SafetySystemConfig {
  id: number;
  tag: string;
  protocol: 'opcua' | 'modbus_tcp';
  endpoint: string;
  pollMs: number;
  points: SafetyPoint[];
}

/**
 * Loads one safety system and its channels (channels.source = 'safety_system'
 * on devices linked to it). A bad address stops start-up with every problem
 * listed, so a configuration error cannot silently drop a detector.
 */
export async function loadSafetySystem(pool: Pool, tag: string): Promise<SafetySystemConfig> {
  const [[sys]] = await pool.query<RowDataPacket[]>('SELECT id, tag, protocol, endpoint, poll_ms FROM safety_systems WHERE tag = ?', [tag]);
  if (sys === undefined) throw new Error(`safety system ${tag} not found`);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT c.id, c.device_id, c.param, c.source_address
       FROM channels c JOIN devices d ON d.id = c.device_id
      WHERE c.source = 'safety_system' AND c.enabled = 1 AND d.safety_system_id = ?
      ORDER BY c.id`,
    [sys.id],
  );
  const problems: string[] = [];
  const points: SafetyPoint[] = [];
  for (const r of rows) {
    try {
      points.push({ channelId: r.id as number, deviceId: r.device_id as number, param: r.param as string, address: parseAddress(r.source_address as string) });
    } catch (err) {
      problems.push(`channel ${r.id as number}: ${(err as Error).message}`);
    }
  }
  if (problems.length > 0) throw new Error(`safety system ${tag} has bad channel addresses:\n${problems.join('\n')}`);
  return { id: sys.id as number, tag: sys.tag as string, protocol: sys.protocol as 'opcua' | 'modbus_tcp', endpoint: sys.endpoint as string, pollMs: sys.poll_ms as number, points };
}
