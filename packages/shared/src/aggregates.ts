/**
 * Aggregation of raw readings into the 1-minute and 15-minute tiers (SDD 6.2).
 * One definition, used by the aggregation job to store the tiers and by the
 * API to compute the newest buckets the job has not stored yet.
 */

/** Bucket start in pure DATETIME arithmetic, so the session time zone cannot shift it. */
const bucketExpr = (seconds: number) =>
  `DATE_ADD('2000-01-01 00:00:00', INTERVAL FLOOR(TIMESTAMPDIFF(SECOND, '2000-01-01 00:00:00', ts) / ${seconds}) * ${seconds} SECOND)`;

/**
 * Buckets for raw rows with ts in [?, ?), plus any extra condition, as
 * (channel_id, b, mn, mx, av, n, g, w). Minimum, maximum and average use GOOD
 * and UNCERTAIN values only; BAD, INHIBITED, STALE and COMM_LOST rows are
 * counted but carry no usable value. g counts GOOD rows. w is the worst
 * (highest) quality code.
 */
export function aggregateSelectSql(seconds: 60 | 900, extraWhere = ''): string {
  return `
    SELECT channel_id, ${bucketExpr(seconds)} AS b,
           MIN(IF(quality <= 1, value, NULL)) AS mn,
           MAX(IF(quality <= 1, value, NULL)) AS mx,
           AVG(IF(quality <= 1, value, NULL)) AS av,
           LEAST(COUNT(*), 65535) AS n,
           LEAST(SUM(quality = 0), 65535) AS g,
           MAX(quality) AS w
      FROM readings_raw
     WHERE ts >= ? AND ts < ?${extraWhere}
     GROUP BY channel_id, b`;
}
