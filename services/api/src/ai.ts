import express from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { toSqlDateTime } from '@igpms/shared';
import { ApiError, badRequest } from './errors.js';
import { auth, intParam, isoTime, obj, str, type RouteKit } from './routeKit.js';

/*
 * AI dashboard (SRS 6.4 and FR-011, SDD 9). Read only, apart from operator
 * reviews of predictions.
 * - AI output is advisory. It is served here and never enters the alarm list (SDD 9.5).
 * - Results of models in shadow mode are hidden from operators (SDD 9.4).
 *   Only holders of ai.deploy or change.approve, who judge whether a model
 *   may go active, see them.
 */

/** Outcomes worth a person's attention, listed by default. */
export const ATTENTION_OUTCOMES = ['anomaly', 'watch', 'sensor_fault', 'maintenance', 'uncertain'];
const ALL_OUTCOMES = [...ATTENTION_OUTCOMES, 'normal', 'insufficient_data'];
/** Outcomes counted as alerts in model performance. */
const ALERTS = ['anomaly', 'watch', 'sensor_fault', 'maintenance'];
const VERDICTS = ['useful', 'false_alert', 'unclear'];
/** Days of history behind the performance figures. */
export const PERFORMANCE_DAYS = 7;
/** Forecasts older than this are not shown as current. */
const FORECAST_FRESH_MS = 5 * 60_000;

export interface ForecastPoint {
  minutes: number;
  value: number;
  band?: number;
}

export interface Crossing {
  rule: 'HIGH' | 'LOW';
  setpoint: number;
  minutes: number;
}

/**
 * The first forecast point at or past the channel's lowest enabled HIGH
 * setpoint, or at or below its highest LOW setpoint (oxygen deficiency).
 * Null when the forecast stays inside both.
 */
export function forecastCrossing(points: readonly ForecastPoint[], high: number | null, low: number | null): Crossing | null {
  for (const p of [...points].sort((a, b) => a.minutes - b.minutes)) {
    if (high !== null && p.value >= high) return { rule: 'HIGH', setpoint: high, minutes: p.minutes };
    if (low !== null && p.value <= low) return { rule: 'LOW', setpoint: low, minutes: p.minutes };
  }
  return null;
}

/**
 * A count as a rate per 100 channels per week, the unit of the acceptance
 * figure in SRS FR-011 (at most 1 false anomaly alert per 100 channels a week).
 */
export function per100ChannelWeeks(count: number, channels: number, days: number): number | null {
  if (channels <= 0 || days <= 0) return null;
  return Math.round(((count * 100) / channels) * (7 / days) * 100) / 100;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

const predictionView = (r: RowDataPacket) => ({
  id: Number(r.id),
  ts: isoTime(r.ts) as string,
  outcome: r.outcome as string,
  score: num(r.score),
  confidence: num(r.confidence),
  horizonMin: num(r.horizon_min),
  forecast: (r.forecast as ForecastPoint[] | null) ?? null,
  explanation: (r.explanation as Record<string, unknown> | null) ?? {},
  shadow: r.shadow === 1,
  model: { name: r.model_name as string, version: r.model_version as string, kind: r.output_kind as string },
  deployment: { id: Number(r.deployment_id), stage: r.stage as string, confidenceThreshold: Number(r.confidence_threshold) },
  channel: r.channel_id === null ? null : { id: Number(r.channel_id), tag: r.tag as string, unit: r.unit as string },
  zone: r.zone_id === null ? null : { id: Number(r.zone_id), code: r.zone_code as string, name: r.zone_name as string },
  reviews: Number(r.reviews ?? 0),
  lastVerdict: (r.last_verdict as string | null) ?? null,
});

const PREDICTION_SELECT = `
  SELECT p.id, p.deployment_id, p.ts, p.channel_id, p.zone_id, p.outcome, p.score, p.confidence, p.horizon_min,
         p.forecast, p.explanation, p.shadow,
         m.name AS model_name, m.version AS model_version, m.output_kind, d.stage, d.confidence_threshold,
         c.tag, c.unit, z.code AS zone_code, z.name AS zone_name,
         (SELECT COUNT(*) FROM ai_reviews r WHERE r.prediction_id = p.id) AS reviews,
         (SELECT r.verdict FROM ai_reviews r WHERE r.prediction_id = p.id ORDER BY r.id DESC LIMIT 1) AS last_verdict
    FROM ai_predictions p
    JOIN ai_model_deployments d ON d.id = p.deployment_id
    JOIN ai_models m ON m.id = d.model_id
    LEFT JOIN channels c ON c.id = p.channel_id
    LEFT JOIN zones z ON z.id = p.zone_id`;

export function aiRouter(kit: RouteKit, parseTime: (v: unknown, name: string) => number): express.Router {
  const { pool, now, authenticate, requirePerm, audit } = kit;
  const r = express.Router();
  const seesShadow = (res: express.Response) => {
    const p = auth(res).permissions;
    return p.has('ai.deploy') || p.has('change.approve');
  };

  const getPrediction = async (id: number, res: express.Response) => {
    const [[row]] = await pool.query<RowDataPacket[]>(`${PREDICTION_SELECT} WHERE p.id = ?`, [id]);
    // A shadow result is "not found" for those who may not see it, so its existence does not show.
    if (row === undefined || (row.shadow === 1 && !seesShadow(res))) throw new ApiError(404, 'NOT_FOUND', `prediction ${id} not found`);
    const [reviews] = await pool.query<RowDataPacket[]>(
      `SELECT r.id, r.ts, r.verdict, r.comment, u.username, u.display_name
         FROM ai_reviews r JOIN users u ON u.id = r.user_id WHERE r.prediction_id = ? ORDER BY r.id`,
      [id],
    );
    return {
      ...predictionView(row),
      reviewList: reviews.map((x) => ({
        id: Number(x.id),
        ts: isoTime(x.ts) as string,
        verdict: x.verdict as string,
        comment: (x.comment as string | null) ?? null,
        user: { username: x.username as string, displayName: x.display_name as string },
      })),
    };
  };

  // Models, their deployments and how each is doing (SRS 6.4 model status and performance).
  r.get('/ai/models', authenticate(), requirePerm('ai.view'), async (_req, res) => {
    const shadowOk = seesShadow(res);
    const t = now();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT m.id, m.name, m.version, m.model_type, m.output_kind, m.training_from, m.training_to, m.metrics, m.created_at, m.signing_key_id,
              d.id AS dep_id, d.stage, d.started_at, d.ended_at, d.confidence_threshold, d.scope, d.change_request_id
         FROM ai_models m LEFT JOIN ai_model_deployments d ON d.model_id = m.id
        ORDER BY m.name, m.version, d.id`,
    );
    const [[all]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM channels');
    const siteChannels = Number(all?.n ?? 0);

    const performance = async (depId: number, startedAt: number, endedAt: number | null, scope: unknown) => {
      const until = endedAt ?? t;
      const from = Math.max(startedAt, until - PERFORMANCE_DAYS * 86_400_000);
      const days = Math.max((until - from) / 86_400_000, 1 / 24);
      const [counts] = await pool.query<RowDataPacket[]>(
        'SELECT outcome, COUNT(*) AS n FROM ai_predictions WHERE deployment_id = ? AND outcome IN (?) AND ts >= ? AND ts < ? GROUP BY outcome',
        [depId, ALL_OUTCOMES.filter((o) => o !== 'normal'), toSqlDateTime(from), toSqlDateTime(until)],
      );
      // One index lookup per outcome (loose index scan on deployment_id, outcome, ts).
      const [last] = await pool.query<RowDataPacket[]>('SELECT outcome, MAX(ts) AS ts FROM ai_predictions WHERE deployment_id = ? GROUP BY outcome', [depId]);
      const [verdicts] = await pool.query<RowDataPacket[]>(
        `SELECT r.verdict, COUNT(*) AS n FROM ai_reviews r JOIN ai_predictions p ON p.id = r.prediction_id
          WHERE p.deployment_id = ? AND p.ts >= ? AND p.ts < ? GROUP BY r.verdict`,
        [depId, toSqlDateTime(from), toSqlDateTime(until)],
      );
      const sc = scope as { channels?: unknown[]; zones?: unknown[] } | null;
      let channels = siteChannels;
      if (Array.isArray(sc?.channels)) channels = sc?.channels.length ?? 0;
      else if (Array.isArray(sc?.zones) && (sc?.zones.length ?? 0) > 0) {
        const [[n]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM channels c JOIN devices d ON d.id = c.device_id WHERE d.zone_id IN (?)', [sc?.zones]);
        channels = Number(n?.n ?? 0);
      }
      const byOutcome = Object.fromEntries(counts.map((x) => [x.outcome as string, Number(x.n)]));
      const byVerdict = Object.fromEntries(VERDICTS.map((v) => [v, Number(verdicts.find((x) => x.verdict === v)?.n ?? 0)]));
      const alerts = ALERTS.reduce((s, o) => s + (byOutcome[o] ?? 0), 0);
      const lastTs = last.map((x) => (x.ts === null ? 0 : Date.parse(isoTime(x.ts) as string))).reduce((a, b) => Math.max(a, b), 0);
      return {
        from: new Date(from).toISOString(),
        to: new Date(until).toISOString(),
        channels,
        outcomes: byOutcome,
        alerts,
        reviews: byVerdict,
        alertsPer100ChannelWeeks: per100ChannelWeeks(alerts, channels, days),
        falseAlertsPer100ChannelWeeks: per100ChannelWeeks(byVerdict.false_alert ?? 0, channels, days),
        lastPredictionAt: lastTs === 0 ? null : new Date(lastTs).toISOString(),
      };
    };

    const models = new Map<number, Record<string, unknown> & { deployments: Record<string, unknown>[] }>();
    for (const x of rows) {
      const id = Number(x.id);
      if (!models.has(id)) {
        models.set(id, {
          id,
          name: x.name as string,
          version: x.version as string,
          type: x.model_type as string,
          kind: x.output_kind as string,
          trainingFrom: x.training_from === null ? null : String(x.training_from).slice(0, 10),
          trainingTo: x.training_to === null ? null : String(x.training_to).slice(0, 10),
          metrics: x.metrics ?? null,
          signingKeyId: (x.signing_key_id as string | null) ?? null,
          createdAt: isoTime(x.created_at),
          deployments: [],
        });
      }
      if (x.dep_id === null) continue;
      const startedAt = Date.parse(isoTime(x.started_at) as string);
      const endedAt = x.ended_at === null ? null : Date.parse(isoTime(x.ended_at) as string);
      const open = endedAt === null;
      const showStats = x.stage !== 'shadow' || shadowOk;
      // Performance for deployments still running or ended within the window.
      const recent = open || (endedAt as number) > t - PERFORMANCE_DAYS * 86_400_000;
      (models.get(id) as { deployments: Record<string, unknown>[] }).deployments.push({
        id: Number(x.dep_id),
        stage: x.stage as string,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: endedAt === null ? null : new Date(endedAt).toISOString(),
        confidenceThreshold: Number(x.confidence_threshold),
        scope: x.scope ?? null,
        changeRequestId: x.change_request_id === null ? null : Number(x.change_request_id),
        performance: showStats && recent ? await performance(Number(x.dep_id), startedAt, endedAt, x.scope) : null,
      });
    }
    const out = [...models.values()].map((m) => {
      const current = m.deployments.find((d) => d.endedAt === null);
      return { ...m, status: current !== undefined ? (current.stage as string) : m.deployments.length > 0 ? 'retired' : 'not deployed' };
    });
    res.json({ models: out, performanceDays: PERFORMANCE_DAYS, generatedAt: new Date(t).toISOString() });
  });

  // Predictions to look at, newest first (SRS 6.4 anomaly detection, sensor fault predictions, confidence).
  r.get('/ai/predictions', authenticate(), requirePerm('ai.view'), async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const outcomes = q.outcome === undefined ? ATTENTION_OUTCOMES : q.outcome.split(',');
    for (const o of outcomes) if (!ALL_OUTCOMES.includes(o)) throw badRequest(`unknown outcome ${o}`);
    const shadow = q.shadow === '1';
    if (shadow && !seesShadow(res)) throw new ApiError(403, 'FORBIDDEN', 'shadow results need ai.deploy or change.approve');
    const to = q.to === undefined ? now() : parseTime(q.to, 'to');
    const from = q.from === undefined ? to - 86_400_000 : parseTime(q.from, 'from');
    if (from >= to) throw badRequest('from must be before to');
    if (to - from > 31 * 86_400_000) throw badRequest('at most 31 days at a time');
    const where = ['p.shadow = ?', 'p.outcome IN (?)', 'p.ts >= ?', 'p.ts < ?'];
    const params: unknown[] = [shadow, outcomes, toSqlDateTime(from), toSqlDateTime(to)];
    for (const [key, col] of [
      ['zoneId', 'p.zone_id'],
      ['channelId', 'p.channel_id'],
      ['deploymentId', 'p.deployment_id'],
    ] as const) {
      if (q[key] !== undefined) {
        where.push(`${col} = ?`);
        params.push(intParam(q[key], key));
      }
    }
    if (q.reviewed === 'no') where.push('NOT EXISTS (SELECT 1 FROM ai_reviews r WHERE r.prediction_id = p.id)');
    else if (q.reviewed === 'yes') where.push('EXISTS (SELECT 1 FROM ai_reviews r WHERE r.prediction_id = p.id)');
    else if (q.reviewed !== undefined) throw badRequest('reviewed must be yes or no');
    const limit = intParam(q.limit, 'limit', { max: 500, def: 200 });
    const [rows] = await pool.query<RowDataPacket[]>(`${PREDICTION_SELECT} WHERE ${where.join(' AND ')} ORDER BY p.ts DESC, p.id DESC LIMIT ?`, [...params, limit + 1]);
    res.json({ predictions: rows.slice(0, limit).map(predictionView), truncated: rows.length > limit, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  });

  r.get('/ai/predictions/:id', authenticate(), requirePerm('ai.view'), async (req, res) => {
    res.json(await getPrediction(intParam(req.params.id, 'id'), res));
  });

  // Human review records (SRS FR-011 item 10, 6.4): feedback that feeds model acceptance.
  r.post('/ai/predictions/:id/review', authenticate(), requirePerm('ai.review'), async (req, res) => {
    const id = intParam(req.params.id, 'id');
    const body = obj(req.body, 'body');
    for (const k of Object.keys(body)) if (!['verdict', 'comment'].includes(k)) throw badRequest(`unknown field ${k}`);
    const verdict = body.verdict;
    if (typeof verdict !== 'string' || !VERDICTS.includes(verdict)) throw badRequest(`verdict must be one of ${VERDICTS.join(', ')}`);
    const comment = str(body, 'comment', { max: 2000, optional: true })?.trim() || null;
    if (verdict !== 'useful' && comment === null) throw badRequest('say why in a comment when the result was a false alert or unclear');
    const before = await getPrediction(id, res);
    if (before.shadow) throw new ApiError(409, 'SHADOW', 'results of models in shadow mode are not reviewed by operators');
    const a = auth(res);
    await pool.query('INSERT INTO ai_reviews (prediction_id, user_id, ts, verdict, comment) VALUES (?, ?, ?, ?, ?)', [id, a.session.userId, toSqlDateTime(now()), verdict, comment]);
    await audit(req, res, { userId: a.session.userId, action: 'ai.review', entity: 'ai_prediction', entityId: String(id), after: { verdict, model: `${before.model.name} ${before.model.version}` }, reason: comment });
    res.status(201).json(await getPrediction(id, res));
  });

  // The newest forecast per channel from active models, nearest to an alarm setpoint first (SRS 6.4 concentration forecasting).
  r.get('/ai/forecasts', authenticate(), requirePerm('ai.view'), async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const t = now();
    const where = ['p.ts >= ?', 'p.shadow = 0', 'p.forecast IS NOT NULL'];
    const params: unknown[] = [toSqlDateTime(t - FORECAST_FRESH_MS)];
    if (q.zoneId !== undefined) {
      where.push('p.zone_id = ?');
      params.push(intParam(q.zoneId, 'zoneId'));
    }
    const limit = intParam(q.limit, 'limit', { max: 500, def: 50 });
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT p.id, p.ts, p.channel_id, p.outcome, p.confidence, p.forecast, p.explanation,
              m.name AS model_name, m.version AS model_version,
              c.tag, c.unit, c.range_min, c.range_max, z.id AS zone_id, z.code AS zone_code
         FROM ai_predictions p
         JOIN ai_model_deployments d ON d.id = p.deployment_id
         JOIN ai_models m ON m.id = d.model_id
         JOIN channels c ON c.id = p.channel_id
         LEFT JOIN zones z ON z.id = p.zone_id
        WHERE ${where.join(' AND ')}
        ORDER BY p.ts DESC, p.id DESC`,
      params,
    );
    const newest = new Map<number, RowDataPacket>();
    for (const x of rows) if (!newest.has(Number(x.channel_id))) newest.set(Number(x.channel_id), x);
    const ids = [...newest.keys()];
    const limits = new Map<number, { high: number | null; low: number | null }>();
    for (let i = 0; i < ids.length; i += 1000) {
      const [sp] = await pool.query<RowDataPacket[]>(
        `SELECT channel_id,
                MIN(CASE WHEN rule_type IN ('HIGH', 'HIGH_HIGH') THEN setpoint END) AS high,
                MAX(CASE WHEN rule_type IN ('LOW', 'LOW_LOW') THEN setpoint END) AS low
           FROM alarm_rules WHERE enabled = 1 AND channel_id IN (?) GROUP BY channel_id`,
        [ids.slice(i, i + 1000)],
      );
      for (const x of sp) limits.set(Number(x.channel_id), { high: num(x.high), low: num(x.low) });
    }
    const items = [...newest.values()].map((x) => {
      const points = (x.forecast as ForecastPoint[]) ?? [];
      const lim = limits.get(Number(x.channel_id)) ?? { high: null, low: null };
      const lo = Number(x.range_min);
      const hi = Number(x.range_max);
      const peak = points.reduce((m, p) => Math.max(m, p.value), -Infinity);
      return {
        predictionId: Number(x.id),
        ts: isoTime(x.ts) as string,
        outcome: x.outcome as string,
        confidence: num(x.confidence),
        model: `${x.model_name as string} ${x.model_version as string}`,
        channel: { id: Number(x.channel_id), tag: x.tag as string, unit: x.unit as string, rangeMin: lo, rangeMax: hi },
        zone: x.zone_id === null ? null : { id: Number(x.zone_id), code: x.zone_code as string },
        level: num((x.explanation as Record<string, unknown> | null)?.level),
        points,
        setpoints: lim,
        crossing: forecastCrossing(points, lim.high, lim.low),
        peakFraction: hi > lo && Number.isFinite(peak) ? (peak - lo) / (hi - lo) : 0,
      };
    });
    items.sort((a, b) => (a.crossing === null ? 1 : 0) - (b.crossing === null ? 1 : 0) || (a.crossing?.minutes ?? 0) - (b.crossing?.minutes ?? 0) || b.peakFraction - a.peakFraction);
    res.json({ forecasts: items.slice(0, limit), total: items.length, crossing: items.filter((i) => i.crossing !== null).length });
  });

  return r;
}
