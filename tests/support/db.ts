import type { Pool, RowDataPacket } from 'mysql2/promise';

/**
 * Empties every igpms_db table except the seeded role and permission tables,
 * and resets the audit chain head so audit IDs start at 1 again.
 * DESTRUCTIVE: only for the test database.
 */
export async function resetDatabase(pool: Pool): Promise<void> {
  const [tables] = await pool.query<RowDataPacket[]>(
    `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name NOT IN
       ('roles','permissions','role_permissions','schema_migrations','audit_chain_head')`,
  );
  const conn = await pool.getConnection();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const r of tables) {
      const name = r.t as string;
      // The no-delete trigger blocks DELETE on audit_log, and TRUNCATE does not fire triggers.
      await conn.query(name === 'audit_log' ? 'TRUNCATE TABLE audit_log' : `DELETE FROM \`${name}\``);
    }
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    await conn.query('UPDATE audit_chain_head SET last_id = 0, last_hash = UNHEX(REPEAT(?, 32)) WHERE id = 1', ['00']);
  } finally {
    conn.release();
  }
}

/**
 * Test files that use the database run in parallel but share one schema.
 * Each holds this named lock for its whole run, so they take turns.
 */
export async function lockTestDatabase(pool: Pool): Promise<() => Promise<void>> {
  const conn = await pool.getConnection();
  const [[r]] = await conn.query<RowDataPacket[]>("SELECT GET_LOCK('igpms_test_db', 600) AS ok");
  if (r?.ok !== 1) {
    conn.release();
    throw new Error('could not lock the test database');
  }
  return async () => {
    await conn.query("SELECT RELEASE_LOCK('igpms_test_db')");
    conn.release();
  };
}

const READINGS_TABLES = ['readings_raw', 'readings_event', 'readings_1m', 'readings_15m'];

/** Puts the readings tables back to the partitions migration 001 creates. Run on empty tables. */
export async function resetPartitions(pool: Pool): Promise<void> {
  for (const t of READINGS_TABLES) {
    await pool.query(
      `ALTER TABLE ${t} PARTITION BY RANGE COLUMNS (ts) (
         PARTITION p_hist VALUES LESS THAN ('2027-01-01 00:00:00'),
         PARTITION p_future VALUES LESS THAN (MAXVALUE))`,
    );
  }
}
