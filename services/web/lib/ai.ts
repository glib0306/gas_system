import { api } from './api';
import type { CrossingLike } from './aiText';

export * from './aiText';

/* AI dashboard calls (SDD 7.2, 9). All AI output is advisory. */

export interface AiPrediction {
  id: number;
  ts: string;
  outcome: string;
  score: number | null;
  confidence: number | null;
  horizonMin: number | null;
  forecast: { minutes: number; value: number }[] | null;
  explanation: Record<string, unknown>;
  shadow: boolean;
  model: { name: string; version: string; kind: string };
  deployment: { id: number; stage: string; confidenceThreshold: number };
  channel: { id: number; tag: string; unit: string } | null;
  zone: { id: number; code: string; name: string } | null;
  reviews: number;
  lastVerdict: string | null;
}

export interface AiReview {
  id: number;
  ts: string;
  verdict: string;
  comment: string | null;
  user: { username: string; displayName: string };
}

export type AiPredictionDetail = AiPrediction & { reviewList: AiReview[] };

export interface AiPerformance {
  from: string;
  to: string;
  channels: number;
  outcomes: Record<string, number>;
  alerts: number;
  reviews: Record<'useful' | 'false_alert' | 'unclear', number>;
  alertsPer100ChannelWeeks: number;
  falseAlertsPer100ChannelWeeks: number;
  lastPredictionAt: string | null;
}

export interface AiDeployment {
  id: number;
  stage: string;
  startedAt: string;
  endedAt: string | null;
  confidenceThreshold: number;
  scope: { channels?: number[]; zones?: number[] } | null;
  changeRequestId: number | null;
  performance: AiPerformance | null;
}

export interface AiModel {
  id: number;
  name: string;
  version: string;
  type: string;
  kind: string;
  trainingFrom: string | null;
  trainingTo: string | null;
  metrics: Record<string, unknown> | null;
  /** Key that signed the model package; null for models added before signed packages. */
  signingKeyId: string | null;
  createdAt: string;
  status: string;
  deployments: AiDeployment[];
}

export interface AiForecast {
  predictionId: number;
  ts: string;
  outcome: string;
  confidence: number | null;
  model: string;
  channel: { id: number; tag: string; unit: string; rangeMin: number; rangeMax: number };
  zone: { id: number; code: string } | null;
  level: number | null;
  points: { minutes: number; value: number }[];
  setpoints: { high: number | null; low: number | null };
  crossing: CrossingLike | null;
  peakFraction: number;
}

export interface PredictionQuery {
  outcome?: string[];
  shadow?: boolean;
  reviewed?: 'yes' | 'no';
  from?: string;
  to?: string;
  limit?: number;
}

export const getAiModels = () => api<{ models: AiModel[]; performanceDays: number; generatedAt: string }>('GET', '/ai/models');

export function getAiPredictions(q: PredictionQuery = {}) {
  const p = new URLSearchParams();
  if (q.outcome !== undefined && q.outcome.length > 0) p.set('outcome', q.outcome.join(','));
  if (q.shadow === true) p.set('shadow', '1');
  if (q.reviewed !== undefined) p.set('reviewed', q.reviewed);
  if (q.from !== undefined) p.set('from', q.from);
  if (q.to !== undefined) p.set('to', q.to);
  if (q.limit !== undefined) p.set('limit', String(q.limit));
  const s = p.toString();
  return api<{ predictions: AiPrediction[]; truncated: boolean; from: string; to: string }>('GET', `/ai/predictions${s === '' ? '' : `?${s}`}`);
}

export const getAiPrediction = (id: number) => api<AiPredictionDetail>('GET', `/ai/predictions/${id}`);
export const reviewAiPrediction = (id: number, verdict: string, comment: string) =>
  api<AiPredictionDetail>('POST', `/ai/predictions/${id}/review`, comment.trim() === '' ? { verdict } : { verdict, comment });
export const getAiForecasts = () => api<{ forecasts: AiForecast[]; total: number; crossing: number }>('GET', '/ai/forecasts');

/* Deployment (SDD 9.4): shadow runs start and stop at once; going active and retiring are change requests. */

export type DeploymentChange =
  | { kind: 'activate'; modelId: number; confidenceThreshold: number; scope: { zones?: number[]; channels?: number[] } | null; replaces: number | null }
  | { kind: 'retire'; deploymentId: number };

export interface AiChangeRequest {
  id: number;
  entityId: string | null;
  action: 'create' | 'update';
  payload: DeploymentChange;
  reason: string;
  requestedBy: { id: number; displayName: string };
  requestedAt: string;
  status: string;
  decidedBy: { id: number; displayName: string } | null;
  decisionNote: string | null;
}

export interface DeployRequest {
  modelId: number;
  stage: 'shadow' | 'active';
  confidenceThreshold: number;
  scope: { zones: number[] } | null;
  replaces?: number;
  reason: string;
}

export const deployModel = (r: DeployRequest) => api<{ deploymentId?: number; changeRequest?: AiChangeRequest }>('POST', '/ai/deployments', r);
export const retireDeployment = (id: number, reason: string) => api<{ ended?: boolean; changeRequest?: AiChangeRequest }>('POST', `/ai/deployments/${id}/retire`, { reason });
export const getAiChangeRequests = (status = 'pending') =>
  api<{ changeRequests: AiChangeRequest[] }>('GET', `/change-requests?status=${status}&entity=ai_model_deployments`);
