import type { Pool } from 'mysql2/promise';
import { seal } from '../../services/api/src/index.js';

/** Test users: [id, username, role code, needs MFA]. Display names are the username in capitals; mail is username@site.local. */
export type SeedUser = readonly [number, string, string, boolean];

export async function seedUsers(pool: Pool, pwHash: string, users: readonly SeedUser[], mfaKey: Buffer, secret: Buffer): Promise<void> {
  for (const [id, username, role, mfa] of users) {
    await pool.query('INSERT INTO users (id, username, display_name, email, password_hash, mfa_required, mfa_secret_enc) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      id,
      username,
      username.toUpperCase(),
      `${username}@site.local`,
      pwHash,
      mfa,
      mfa ? seal(mfaKey, secret) : null,
    ]);
    await pool.query('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [id, role]);
  }
}

/**
 * One facility (S01) with zones A01 and A02, one gas detector in A01 with an
 * H2S channel 101, and a second facility S02 with zone B01.
 */
export async function seedSite(pool: Pool): Promise<void> {
  await pool.query(`INSERT INTO facilities (id, code, name, classification) VALUES (1,'S01','Site one','chemical_plant'), (2,'S02','Site two','chemical_plant')`);
  await pool.query(`INSERT INTO zones (id, facility_id, code, name) VALUES (1,1,'A01','Process area'), (2,1,'A02','Tank farm'), (3,2,'B01','Other site')`);
  await pool.query(`INSERT INTO devices (id, tag, device_type, zone_id, technology, status) VALUES (1,'S01-A01-GD-001','GD',1,'electrochemical','active')`);
  await pool.query(
    `INSERT INTO channels (id, device_id, param, tag, measurement_type, gas_code, unit, range_min, range_max, source, source_address)
     VALUES (101,1,'PV','S01-A01-GD-001.PV','concentration','H2S','ppm',0,100,'gateway','AI1')`,
  );
}
