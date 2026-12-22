import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Paper,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { AppLink } from '../components/AppLink';
import { Layout } from '../components/Layout';
import { reloadOnEvents } from '../lib/live';
import {
  FALSE_ALERT_TARGET,
  OUTCOME_LABEL,
  VERDICT_LABEL,
  crossingText,
  deployModel,
  getAiChangeRequests,
  retireDeployment,
  scopeText,
  shadowDaysLeft,
  explain,
  falseAlertStatus,
  getAiForecasts,
  getAiModels,
  getAiPrediction,
  getAiPredictions,
  reviewAiPrediction,
  type AiChangeRequest,
  type AiDeployment,
  type AiForecast,
  type AiModel,
  type AiPrediction,
  type AiPredictionDetail,
  type PredictionQuery,
} from '../lib/ai';
import { approveChange, rejectChange } from '../lib/admin';
import { getZones, type Zone } from '../lib/api';
import { useAuth } from '../lib/auth';

/** AI output changes slowly (models run every minute or so), so a poll is enough. */
const POLL_MS = 60_000;

const OUTCOME_COLOR: Record<string, 'error' | 'warning' | 'info' | 'default'> = {
  anomaly: 'error',
  watch: 'warning',
  sensor_fault: 'warning',
  maintenance: 'info',
  uncertain: 'default',
};

const pct = (v: number | null) => (v === null ? '-' : `${Math.round(v * 100)}%`);
const time = (iso: string) => new Date(iso).toLocaleString();

type View = 'attention' | 'unreviewed' | 'shadow';
const VIEWS: Record<View, { label: string; query: PredictionQuery }> = {
  attention: { label: 'Last 24 hours', query: {} },
  unreviewed: { label: 'Not yet reviewed', query: { reviewed: 'no' } },
  shadow: { label: 'Shadow models', query: { shadow: true } },
};

function ChannelCell({ p }: { p: { channel: { id: number; tag: string } | null; zone: { code: string } | null } }) {
  return (
    <>
      {p.channel === null ? '-' : <AppLink href={`/channel/?id=${p.channel.id}`}>{p.channel.tag}</AppLink>}
      {p.zone !== null && (
        <Typography variant="caption" color="text.secondary" component="div">
          Zone {p.zone.code}
        </Typography>
      )}
    </>
  );
}

function Forecasts({ data }: { data: { forecasts: AiForecast[]; total: number; crossing: number } | null }) {
  if (data === null) return null;
  return (
    <Box component="section" sx={{ mb: 4 }} aria-labelledby="forecasts-h">
      <Typography variant="h6" component="h2" id="forecasts-h">
        Forecasts
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        {data.total === 0
          ? 'No current forecasts.'
          : `${data.crossing} of ${data.total} channels are forecast to reach an alarm setpoint. Nearest first.`}
      </Typography>
      {data.forecasts.length > 0 && (
        <TableContainer component={Paper}>
          <Table size="small" aria-label="Forecasts">
            <TableHead>
              <TableRow>
                <TableCell>Channel</TableCell>
                <TableCell align="right">Now</TableCell>
                <TableCell>Forecast</TableCell>
                <TableCell align="right">Confidence</TableCell>
                <TableCell>Model</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data.forecasts.map((f) => {
                const horizon = f.points.reduce((m, p) => Math.max(m, p.minutes), 0);
                return (
                  <TableRow key={f.predictionId} data-testid="forecast-row">
                    <TableCell>
                      <ChannelCell p={f} />
                    </TableCell>
                    <TableCell align="right">{f.level === null ? '-' : `${Math.round(f.level * 100) / 100} ${f.channel.unit}`}</TableCell>
                    <TableCell sx={{ color: f.crossing === null ? 'text.secondary' : 'warning.dark', fontWeight: f.crossing === null ? undefined : 600 }}>
                      {crossingText(f.crossing, f.channel.unit, horizon === 0 ? null : horizon)}
                    </TableCell>
                    <TableCell align="right">{pct(f.confidence)}</TableCell>
                    <TableCell>{f.model}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </Box>
  );
}

type DeployMode = 'shadow' | 'active' | 'stop' | 'retire';
interface DeployAction {
  mode: DeployMode;
  model: AiModel;
  deployment: AiDeployment | null;
}

/** What a holder of ai.deploy may do with one row of the models table (SDD 9.4). */
function DeployButtons({ m, d, pending, onAction }: { m: AiModel; d: AiDeployment | null; pending: boolean; onAction: (a: DeployAction) => void }) {
  if (pending) {
    return (
      <Typography variant="caption" color="text.secondary">
        Waiting for approval
      </Typography>
    );
  }
  if (d === null) {
    return (
      <Button size="small" onClick={() => onAction({ mode: 'shadow', model: m, deployment: null })}>
        Start shadow
      </Button>
    );
  }
  if (d.stage === 'shadow') {
    const left = shadowDaysLeft(d.startedAt, Date.now());
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start' }}>
        <Button size="small" disabled={left > 0} onClick={() => onAction({ mode: 'active', model: m, deployment: d })}>
          Request go-live
        </Button>
        {left > 0 && (
          <Typography variant="caption" color="text.secondary" sx={{ px: 0.6 }}>
            {left} more {left === 1 ? 'day' : 'days'} in shadow
          </Typography>
        )}
        <Button size="small" color="inherit" onClick={() => onAction({ mode: 'stop', model: m, deployment: d })}>
          Stop shadow
        </Button>
      </Box>
    );
  }
  return (
    <Button size="small" color="inherit" onClick={() => onAction({ mode: 'retire', model: m, deployment: d })}>
      Request retirement
    </Button>
  );
}

function Models({
  models,
  days,
  seesShadow,
  onAction,
  pendingModels,
  pendingDeployments,
}: {
  models: AiModel[];
  days: number;
  seesShadow: boolean;
  onAction: ((a: DeployAction) => void) | null;
  pendingModels: Set<number>;
  pendingDeployments: Set<number>;
}) {
  const rows = models.flatMap((m): { m: AiModel; d: AiDeployment | null }[] => {
    const live = m.deployments.filter((d) => d.endedAt === null);
    return live.length === 0 ? [{ m, d: null }] : live.map((d) => ({ m, d }));
  });
  return (
    <Box component="section" aria-labelledby="models-h">
      <Typography variant="h6" component="h2" id="models-h">
        Models
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Figures cover the last {days} days. Target: at most {FALSE_ALERT_TARGET} false alert per 100 channels per week (SRS FR-011), counted from operator reviews.
        {!seesShadow && ' Figures for models in shadow mode are shown only to those who approve deployments.'}
      </Typography>
      <TableContainer component={Paper}>
        <Table size="small" aria-label="Models">
          <TableHead>
            <TableRow>
              <TableCell>Model</TableCell>
              <TableCell>Status</TableCell>
              <TableCell align="right">Channels</TableCell>
              <TableCell align="right">Confidence threshold</TableCell>
              <TableCell align="right">Alerts per 100 channels a week</TableCell>
              <TableCell align="right">Reviewed (useful / false / unclear)</TableCell>
              <TableCell align="right">False alerts per 100 channels a week</TableCell>
              <TableCell>Last result</TableCell>
              {onAction !== null && <TableCell>Deployment</TableCell>}
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(({ m, d }) => {
              const perf = d?.performance ?? null;
              const reviewed = perf === null ? 0 : perf.reviews.useful + perf.reviews.false_alert + perf.reviews.unclear;
              const status = perf === null ? 'unknown' : falseAlertStatus(perf.falseAlertsPer100ChannelWeeks, reviewed);
              return (
                <TableRow key={`${m.id}-${d?.id ?? 0}`} data-testid="model-row">
                  <TableCell>
                    {m.name} {m.version}
                    <Typography variant="caption" color="text.secondary" component="div">
                      {m.type}, {m.kind}
                      {m.signingKeyId !== null && `, signed by key ${m.signingKeyId}`}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Chip size="small" label={d === null ? m.status : d.stage} color={d?.stage === 'active' ? 'success' : 'default'} variant={d?.stage === 'shadow' ? 'outlined' : 'filled'} />
                    {d !== null && (
                      <Typography variant="caption" color="text.secondary" component="div">
                        since {new Date(d.startedAt).toLocaleDateString()}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell align="right">{perf?.channels ?? '-'}</TableCell>
                  <TableCell align="right">{d === null ? '-' : pct(d.confidenceThreshold)}</TableCell>
                  <TableCell align="right">{perf?.alertsPer100ChannelWeeks ?? '-'}</TableCell>
                  <TableCell align="right">{perf === null ? '-' : `${perf.reviews.useful} / ${perf.reviews.false_alert} / ${perf.reviews.unclear}`}</TableCell>
                  <TableCell align="right" sx={{ color: status === 'over' ? 'error.main' : status === 'ok' ? 'success.dark' : undefined, fontWeight: status === 'unknown' ? undefined : 600 }}>
                    {perf === null ? '-' : reviewed === 0 ? 'no reviews yet' : perf.falseAlertsPer100ChannelWeeks}
                  </TableCell>
                  <TableCell>{perf?.lastPredictionAt == null ? '-' : time(perf.lastPredictionAt)}</TableCell>
                  {onAction !== null && (
                    <TableCell>
                      <DeployButtons m={m} d={d} pending={pendingModels.has(m.id) || (d !== null && pendingDeployments.has(d.id))} onAction={onAction} />
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
    </Box>
  );
}

const DEPLOY_TITLE: Record<DeployMode, string> = {
  shadow: 'Start shadow run',
  active: 'Request go-live',
  stop: 'Stop shadow run',
  retire: 'Request retirement',
};
const DEPLOY_NOTE: Record<DeployMode, string> = {
  shadow: 'Starts now. Results are stored but shown only to those who approve deployments, for at least 30 days.',
  active: 'Creates a change request. Operators see the results only after a second person with change approval approves it.',
  stop: 'Ends the shadow run now. Its results stay on record.',
  retire: 'Creates a change request. The model keeps running until the request is approved.',
};

function DeployDialog({
  action,
  zones,
  models,
  onClose,
  onDone,
}: {
  action: DeployAction;
  zones: Zone[];
  models: AiModel[];
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const { mode, model, deployment } = action;
  const [threshold, setThreshold] = useState(String(deployment?.confidenceThreshold ?? 0.6));
  const [zoneIds, setZoneIds] = useState<number[]>(deployment?.scope?.zones ?? []);
  const [replaces, setReplaces] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const withSettings = mode === 'shadow' || mode === 'active';
  const thr = Number(threshold);
  const thrOk = threshold.trim() !== '' && Number.isFinite(thr) && thr >= 0 && thr <= 1;
  // Active deployments of other models of the same output kind that this one may take over from.
  const replaceable = models.flatMap((m) =>
    m.id === model.id || m.kind !== model.kind ? [] : m.deployments.filter((d) => d.stage === 'active' && d.endedAt === null).map((d) => ({ d, m })),
  );

  const submit = () => {
    setBusy(true);
    setError(null);
    const done =
      mode === 'stop' || mode === 'retire'
        ? retireDeployment((deployment as AiDeployment).id, reason)
        : deployModel({
            modelId: model.id,
            stage: mode,
            confidenceThreshold: thr,
            scope: zoneIds.length === 0 ? null : { zones: zoneIds },
            ...(mode === 'active' && replaces !== '' ? { replaces: Number(replaces) } : {}),
            reason,
          });
    done
      .then((r) => onDone(r.changeRequest !== undefined ? `Change request ${r.changeRequest.id} is waiting for approval.` : mode === 'shadow' ? `${model.name} ${model.version} is running in shadow mode.` : 'The shadow run has ended.'))
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth aria-labelledby="deploy-title">
      <DialogTitle id="deploy-title">
        {DEPLOY_TITLE[mode]}: {model.name} {model.version}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" gutterBottom>
          {DEPLOY_NOTE[mode]}
        </Typography>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 2 }}>
          {withSettings && (
            <>
              <TextField
                size="small"
                label="Confidence threshold"
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
                error={!thrOk}
                helperText="0 to 1. Results below it are marked uncertain."
                inputProps={{ inputMode: 'decimal' }}
              />
              <TextField
                select
                size="small"
                label="Zones"
                value={zoneIds}
                onChange={(e) => setZoneIds((e.target.value as unknown as (number | string)[]).map(Number))}
                SelectProps={{ multiple: true, renderValue: (v) => scopeText((v as number[]).length === 0 ? null : { zones: v as number[] }, Object.fromEntries(zones.map((z) => [z.id, z.code]))) }}
                helperText="Leave empty for the whole site"
              >
                {zones.map((z) => (
                  <MenuItem key={z.id} value={z.id}>
                    {z.code} {z.name}
                  </MenuItem>
                ))}
              </TextField>
            </>
          )}
          {mode === 'active' && replaceable.length > 0 && (
            <TextField select size="small" label="Takes over from" value={replaces} onChange={(e) => setReplaces(e.target.value)} helperText="Retired when this request is approved">
              <MenuItem value="">Nothing; runs alongside</MenuItem>
              {replaceable.map(({ d, m }) => (
                <MenuItem key={d.id} value={String(d.id)}>
                  {m.name} {m.version} (deployment {d.id})
                </MenuItem>
              ))}
            </TextField>
          )}
          <TextField size="small" label="Reason" multiline minRows={2} value={reason} onChange={(e) => setReason(e.target.value)} inputProps={{ maxLength: 2000 }} helperText="At least 5 characters. Kept in the audit trail." />
        </Box>
        {error !== null && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={submit} disabled={busy || reason.trim().length < 5 || (withSettings && !thrOk)}>
          {mode === 'active' || mode === 'retire' ? 'Send request' : DEPLOY_TITLE[mode]}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function changeText(c: AiChangeRequest, models: AiModel[], zoneCodes: Record<number, string>): string {
  const p = c.payload;
  const deps = models.flatMap((m) => m.deployments.map((d) => ({ d, m })));
  const depName = (id: number) => {
    const x = deps.find((y) => y.d.id === id);
    return x === undefined ? `deployment ${id}` : `${x.m.name} ${x.m.version}`;
  };
  if (p.kind === 'retire') return `Retire ${depName(p.deploymentId)}`;
  const m = models.find((y) => y.id === p.modelId);
  const name = m === undefined ? `model ${p.modelId}` : `${m.name} ${m.version}`;
  return `Go live: ${name}, threshold ${pct(p.confidenceThreshold)}, ${scopeText(p.scope, zoneCodes)}${p.replaces === null ? '' : `, replacing ${depName(p.replaces)}`}`;
}

function PendingChanges({
  changes,
  models,
  zones,
  meId,
  canApprove,
  onDone,
}: {
  changes: AiChangeRequest[];
  models: AiModel[];
  zones: Zone[];
  meId: number;
  canApprove: boolean;
  onDone: (ok: boolean, text: string) => void;
}) {
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const zoneCodes = Object.fromEntries(zones.map((z) => [z.id, z.code]));
  if (changes.length === 0) return null;
  const decide = (p: Promise<unknown>, text: string) =>
    p
      .then(() => {
        setRejecting(null);
        setNote('');
        onDone(true, text);
      })
      .catch((e: Error) => onDone(false, e.message));
  return (
    <Box component="section" sx={{ mb: 4 }} aria-labelledby="changes-h">
      <Typography variant="h6" component="h2" id="changes-h">
        Deployment changes waiting for approval
      </Typography>
      <TableContainer component={Paper}>
        <Table size="small" aria-label="Deployment changes">
          <TableHead>
            <TableRow>
              <TableCell>Change</TableCell>
              <TableCell>Reason</TableCell>
              <TableCell>Asked by</TableCell>
              <TableCell>Decision</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {changes.map((c) => (
              <TableRow key={c.id} data-testid="ai-change-row">
                <TableCell>{changeText(c, models, zoneCodes)}</TableCell>
                <TableCell>{c.reason}</TableCell>
                <TableCell>
                  {c.requestedBy.displayName}
                  <Typography variant="caption" color="text.secondary" component="div">
                    {time(c.requestedAt)}
                  </Typography>
                </TableCell>
                <TableCell>
                  {!canApprove ? (
                    <Typography variant="caption" color="text.secondary">
                      Waiting for approval
                    </Typography>
                  ) : c.requestedBy.id === meId ? (
                    <Typography variant="caption" color="text.secondary">
                      Needs a second person
                    </Typography>
                  ) : rejecting === c.id ? (
                    <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                      <TextField size="small" label="Why not" value={note} onChange={(e) => setNote(e.target.value)} />
                      <Button size="small" color="error" disabled={note.trim().length < 5} onClick={() => void decide(rejectChange(c.id, note), `Change request ${c.id} rejected.`)}>
                        Reject
                      </Button>
                      <Button size="small" onClick={() => setRejecting(null)}>
                        Cancel
                      </Button>
                    </Box>
                  ) : (
                    <Box sx={{ display: 'flex', gap: 1 }}>
                      <Button size="small" variant="contained" onClick={() => void decide(approveChange(c.id), `Change request ${c.id} approved and applied.`)}>
                        Approve
                      </Button>
                      <Button size="small" color="error" onClick={() => setRejecting(c.id)}>
                        Reject
                      </Button>
                    </Box>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Box>
  );
}

function ReviewDialog({ id, canReview, onClose, onSaved }: { id: number; canReview: boolean; onClose: () => void; onSaved: () => void }) {
  const [p, setP] = useState<AiPredictionDetail | null>(null);
  const [verdict, setVerdict] = useState('useful');
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getAiPrediction(id)
      .then(setP)
      .catch((e: Error) => setError(e.message));
  }, [id]);

  const needsComment = verdict !== 'useful' && comment.trim() === '';
  const save = () => {
    setBusy(true);
    setError(null);
    reviewAiPrediction(id, verdict, comment)
      .then((d) => {
        setP(d);
        setComment('');
        onSaved();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth aria-labelledby="review-title">
      <DialogTitle id="review-title">AI result {p === null ? '' : `on ${p.channel?.tag ?? `zone ${p.zone?.code ?? '-'}`}`}</DialogTitle>
      <DialogContent>
        {p !== null && (
          <>
            <Typography gutterBottom>
              <Chip size="small" label={OUTCOME_LABEL[p.outcome] ?? p.outcome} color={OUTCOME_COLOR[p.outcome] ?? 'default'} sx={{ mr: 1 }} />
              {time(p.ts)}, confidence {pct(p.confidence)}
            </Typography>
            <Typography variant="body2" gutterBottom>
              {explain(p.explanation, p.channel?.unit ?? null) || 'No explanation recorded.'}
            </Typography>
            <Typography variant="body2" color="text.secondary" gutterBottom>
              {p.model.name} {p.model.version}, {p.deployment.stage}
              {p.shadow && '. Shadow result: not shown to operators and not reviewed.'}
            </Typography>
            <Typography variant="subtitle2" sx={{ mt: 2 }}>
              Reviews
            </Typography>
            {p.reviewList.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                None yet.
              </Typography>
            ) : (
              <Box component="ul" sx={{ pl: 2, my: 0 }} data-testid="review-list">
                {p.reviewList.map((r) => (
                  <li key={r.id}>
                    <Typography variant="body2">
                      <strong>{VERDICT_LABEL[r.verdict] ?? r.verdict}</strong> by {r.user.displayName}, {time(r.ts)}
                      {r.comment !== null && `: ${r.comment}`}
                    </Typography>
                  </li>
                ))}
              </Box>
            )}
            {canReview && !p.shadow && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 2 }}>
                <TextField select size="small" label="Your verdict" value={verdict} onChange={(e) => setVerdict(e.target.value)}>
                  {Object.entries(VERDICT_LABEL).map(([k, v]) => (
                    <MenuItem key={k} value={k}>
                      {v}
                    </MenuItem>
                  ))}
                </TextField>
                <TextField
                  size="small"
                  label="Comment"
                  multiline
                  minRows={2}
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                  inputProps={{ maxLength: 2000 }}
                  helperText={verdict === 'useful' ? 'Optional' : 'Required: say what was wrong or unclear'}
                />
              </Box>
            )}
          </>
        )}
        {error !== null && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
        {canReview && p !== null && !p.shadow && (
          <Button variant="contained" onClick={save} disabled={busy || needsComment}>
            Save review
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

/**
 * AI dashboard (SRS 6.4, FR-011; SDD 9). Advisory only: nothing here raises,
 * clears or changes an alarm.
 */
export default function AiPage() {
  const { me, can } = useAuth();
  const seesShadow = can('ai.deploy') || can('change.approve');
  const [view, setView] = useState<View>('attention');
  const [preds, setPreds] = useState<{ predictions: AiPrediction[]; truncated: boolean } | null>(null);
  const [forecasts, setForecasts] = useState<{ forecasts: AiForecast[]; total: number; crossing: number } | null>(null);
  const [models, setModels] = useState<{ models: AiModel[]; performanceDays: number } | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [deploy, setDeploy] = useState<DeployAction | null>(null);
  const [changes, setChanges] = useState<AiChangeRequest[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const canDeploy = can('ai.deploy');
  const seesChanges = can('change.request') || can('change.approve');

  useEffect(() => {
    if (me === null || !(canDeploy || seesChanges)) return;
    getZones()
      .then((z) => setZones(z.zones))
      .catch(() => setZones([]));
  }, [me, canDeploy, seesChanges]);

  const load = useCallback(() => {
    Promise.all([getAiPredictions(VIEWS[view].query), getAiForecasts(), getAiModels(), seesChanges ? getAiChangeRequests() : Promise.resolve({ changeRequests: [] })])
      .then(([p, f, m, c]) => {
        setChanges(c.changeRequests);
        setPreds(p);
        setForecasts(f);
        setModels(m);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, [view, seesChanges]);

  useEffect(() => {
    if (me === null || !can('ai.view')) return undefined;
    const stop = reloadOnEvents(['ai'], ['ai.'], load);
    const t = setInterval(load, POLL_MS);
    return () => {
      stop();
      clearInterval(t);
    };
  }, [me, can, load]);

  if (me !== null && !can('ai.view')) {
    return (
      <Layout title="AI">
        <Alert severity="warning">You do not have permission to view AI results.</Alert>
      </Layout>
    );
  }

  return (
    <Layout title="AI advisory">
      <Alert severity="info" sx={{ mb: 3 }}>
        AI results are advice. They never raise or clear an alarm; the alarm list and the safety system stay the authority.
      </Alert>
      {error !== null && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      {notice !== null && (
        <Alert severity={notice.ok ? 'success' : 'error'} sx={{ mb: 2 }} onClose={() => setNotice(null)} data-testid="ai-notice">
          {notice.text}
        </Alert>
      )}

      <Box component="section" sx={{ mb: 4 }} aria-labelledby="results-h">
        <Typography variant="h6" component="h2" id="results-h">
          Results to look at
        </Typography>
        <Tabs value={view} onChange={(_e, v: View) => setView(v)} sx={{ mb: 1 }}>
          {(Object.keys(VIEWS) as View[])
            .filter((k) => k !== 'shadow' || seesShadow)
            .map((k) => (
              <Tab key={k} value={k} label={VIEWS[k].label} />
            ))}
        </Tabs>
        {preds !== null && preds.predictions.length === 0 && (
          <Typography variant="body2" color="text.secondary">
            Nothing to look at.
          </Typography>
        )}
        {preds !== null && preds.predictions.length > 0 && (
          <TableContainer component={Paper}>
            <Table size="small" aria-label="AI results">
              <TableHead>
                <TableRow>
                  <TableCell>Time</TableCell>
                  <TableCell>Result</TableCell>
                  <TableCell>Channel</TableCell>
                  <TableCell>Why</TableCell>
                  <TableCell align="right">Confidence</TableCell>
                  <TableCell>Model</TableCell>
                  <TableCell>Review</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {preds.predictions.map((p) => (
                  <TableRow key={p.id} hover data-testid="prediction-row">
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{time(p.ts)}</TableCell>
                    <TableCell>
                      <Chip size="small" label={OUTCOME_LABEL[p.outcome] ?? p.outcome} color={OUTCOME_COLOR[p.outcome] ?? 'default'} />
                    </TableCell>
                    <TableCell>
                      <ChannelCell p={p} />
                    </TableCell>
                    <TableCell>{explain(p.explanation, p.channel?.unit ?? null)}</TableCell>
                    <TableCell align="right" sx={{ color: p.confidence !== null && p.confidence < p.deployment.confidenceThreshold ? 'text.secondary' : undefined }}>
                      {pct(p.confidence)}
                    </TableCell>
                    <TableCell>
                      {p.model.name} {p.model.version}
                    </TableCell>
                    <TableCell>
                      <Button size="small" onClick={() => setOpen(p.id)}>
                        {p.lastVerdict === null ? (can('ai.review') && !p.shadow ? 'Review' : 'Details') : `${VERDICT_LABEL[p.lastVerdict] ?? p.lastVerdict}${p.reviews > 1 ? ` (+${p.reviews - 1})` : ''}`}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
        {preds?.truncated === true && (
          <Typography variant="caption" color="text.secondary">
            Showing the newest {preds.predictions.length}.
          </Typography>
        )}
      </Box>

      <Forecasts data={forecasts} />
      {models !== null && me !== null && (
        <PendingChanges
          changes={changes}
          models={models.models}
          zones={zones}
          meId={me.user.id}
          canApprove={can('change.approve')}
          onDone={(ok, text) => {
            setNotice({ ok, text });
            load();
          }}
        />
      )}
      {models !== null && (
        <Models
          models={models.models}
          days={models.performanceDays}
          seesShadow={seesShadow}
          onAction={canDeploy ? setDeploy : null}
          pendingModels={new Set(changes.flatMap((c) => (c.payload.kind === 'activate' ? [c.payload.modelId] : [])))}
          pendingDeployments={new Set(changes.flatMap((c) => (c.payload.kind === 'retire' ? [c.payload.deploymentId] : c.payload.replaces === null ? [] : [c.payload.replaces])))}
        />
      )}
      {deploy !== null && models !== null && (
        <DeployDialog
          action={deploy}
          zones={zones}
          models={models.models}
          onClose={() => setDeploy(null)}
          onDone={(text) => {
            setDeploy(null);
            setNotice({ ok: true, text });
            load();
          }}
        />
      )}

      {open !== null && <ReviewDialog id={open} canReview={can('ai.review')} onClose={() => setOpen(null)} onSaved={load} />}
    </Layout>
  );
}
