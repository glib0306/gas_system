import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Grid,
  MenuItem,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { useEffect, useState } from 'react';
import { PRIORITIES, RULE_TYPES, requestNewRule, requestRuleChange, type ChangeRequest, type RuleRow, type RuleSpec } from '../lib/admin';

type Form = Record<keyof RuleSpec, string | boolean>;

const NUMERIC: (keyof RuleSpec)[] = ['channelId', 'setpoint', 'deadband', 'ratePerMin', 'rateWindowS', 'qualityMask', 'discreteValue', 'onDelayMs', 'offDelayMs', 'responseTimeS'];

const toForm = (r: Partial<RuleSpec>): Form => ({
  channelId: r.channelId === undefined ? '' : String(r.channelId),
  type: r.type ?? 'HIGH',
  priority: r.priority ?? 'HIGH',
  setpoint: r.setpoint == null ? '' : String(r.setpoint),
  deadband: r.deadband == null ? '' : String(r.deadband),
  ratePerMin: r.ratePerMin == null ? '' : String(r.ratePerMin),
  rateWindowS: r.rateWindowS == null ? '' : String(r.rateWindowS),
  qualityMask: r.qualityMask == null ? '' : String(r.qualityMask),
  discreteValue: r.discreteValue == null ? '' : String(r.discreteValue),
  onDelayMs: String(r.onDelayMs ?? 0),
  offDelayMs: String(r.offDelayMs ?? 0),
  latching: r.latching ?? false,
  message: r.message ?? '',
  operatorAction: r.operatorAction ?? '',
  cause: r.cause ?? '',
  consequence: r.consequence ?? '',
  responseTimeS: r.responseTimeS == null ? '' : String(r.responseTimeS),
  enabled: r.enabled ?? true,
});

/** Form values to a rule. Blank numbers become null; the server checks the rest. */
export function fromForm(f: Form): RuleSpec {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) {
    if (NUMERIC.includes(k as keyof RuleSpec)) out[k] = v === '' ? null : Number(v);
    else if (k === 'cause' || k === 'consequence') out[k] = v === '' ? null : v;
    else out[k] = v;
  }
  return out as unknown as RuleSpec;
}

/**
 * Proposes a new rule or a change to one. Nothing changes until someone else
 * approves the request (SDD 7.3), and the dialog says so.
 */
export function RuleDialog({
  open,
  rule,
  channels,
  onClose,
  onSent,
}: {
  open: boolean;
  rule: RuleRow | null;
  channels: { id: number; tag: string; unit: string }[];
  onClose: () => void;
  onSent: (cr: ChangeRequest) => void;
}) {
  const [form, setForm] = useState<Form>(toForm({}));
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setForm(toForm(rule ?? {}));
      setReason('');
      setError(null);
    }
  }, [open, rule]);

  const set = (k: keyof RuleSpec) => (e: { target: { value: string; checked?: boolean } }) =>
    setForm((f) => ({ ...f, [k]: typeof f[k] === 'boolean' ? Boolean(e.target.checked) : e.target.value }));
  const type = form.type as string;
  const unit = channels.find((c) => String(c.id) === form.channelId)?.unit ?? rule?.unit ?? '';

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const spec = fromForm(form);
      let cr: ChangeRequest;
      if (rule === null) cr = await requestNewRule(spec, reason);
      else {
        const changes: Partial<RuleSpec> = {};
        for (const k of Object.keys(spec) as (keyof RuleSpec)[]) if (spec[k] !== rule[k]) (changes as Record<string, unknown>)[k] = spec[k];
        cr = await requestRuleChange(rule.id, rule.version, changes, reason);
      }
      onSent(cr);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const num = (k: keyof RuleSpec, label: string, help?: string) => (
    <Grid item xs={6} sm={4}>
      <TextField fullWidth size="small" label={label} value={form[k]} onChange={set(k)} inputProps={{ inputMode: 'decimal' }} helperText={help} />
    </Grid>
  );

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>{rule === null ? 'Propose a new alarm rule' : `Propose a change to rule ${rule.id} (${rule.channelTag})`}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          This sends a change request. The rule stays as it is until another person with approval rights approves it.
        </Typography>
        <Grid container spacing={2}>
          <Grid item xs={12} sm={6}>
            <TextField select fullWidth size="small" label="Channel" value={form.channelId} onChange={set('channelId')} disabled={rule !== null}>
              {(rule === null ? channels : [{ id: rule.channelId, tag: rule.channelTag, unit: rule.unit }]).map((c) => (
                <MenuItem key={c.id} value={String(c.id)}>
                  {c.tag}
                </MenuItem>
              ))}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3}>
            <TextField select fullWidth size="small" label="Type" value={form.type} onChange={set('type')}>
              {RULE_TYPES.map((t) => (
                <MenuItem key={t} value={t}>
                  {t.replace('_', ' ')}
                </MenuItem>
              ))}
            </TextField>
          </Grid>
          <Grid item xs={6} sm={3}>
            <TextField select fullWidth size="small" label="Priority" value={form.priority} onChange={set('priority')}>
              {PRIORITIES.map((p) => (
                <MenuItem key={p} value={p}>
                  {p}
                </MenuItem>
              ))}
            </TextField>
          </Grid>
          {['HIGH', 'HIGH_HIGH', 'LOW', 'LOW_LOW'].includes(type) && (
            <>
              {num('setpoint', `Setpoint${unit === '' ? '' : ` (${unit})`}`)}
              {num('deadband', `Deadband${unit === '' ? '' : ` (${unit})`}`, 'Clears this far back past the setpoint')}
            </>
          )}
          {type === 'RATE' && (
            <>
              {num('ratePerMin', `Rise per minute${unit === '' ? '' : ` (${unit})`}`)}
              {num('rateWindowS', 'Window (s)')}
            </>
          )}
          {type === 'QUALITY' && num('qualityMask', 'Quality mask', 'Bit n set: quality code n raises the alarm')}
          {type === 'DISCRETE' && num('discreteValue', 'Alarm value')}
          {num('onDelayMs', 'On delay (ms)')}
          {num('offDelayMs', 'Off delay (ms)')}
          {num('responseTimeS', 'Response time (s)')}
          <Grid item xs={12}>
            <TextField fullWidth size="small" label="Message" value={form.message} onChange={set('message')} inputProps={{ maxLength: 255 }} />
          </Grid>
          <Grid item xs={12}>
            <TextField fullWidth size="small" multiline minRows={2} label="Operator action" value={form.operatorAction} onChange={set('operatorAction')} />
          </Grid>
          <Grid item xs={12} sm={6}>
            <TextField fullWidth size="small" multiline label="Cause" value={form.cause} onChange={set('cause')} />
          </Grid>
          <Grid item xs={12} sm={6}>
            <TextField fullWidth size="small" multiline label="Consequence" value={form.consequence} onChange={set('consequence')} />
          </Grid>
          <Grid item xs={12} sm={6}>
            <FormControlLabel control={<Switch checked={form.latching as boolean} onChange={set('latching')} />} label="Latching (needs a reset after it clears)" />
          </Grid>
          <Grid item xs={12} sm={6}>
            <FormControlLabel control={<Switch checked={form.enabled as boolean} onChange={set('enabled')} />} label="Enabled" />
          </Grid>
          <Grid item xs={12}>
            <TextField
              fullWidth
              required
              size="small"
              label="Reason for the change"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              helperText="At least 5 characters. Name the HAZOP action, MOC or ticket if there is one."
            />
          </Grid>
        </Grid>
        {error !== null && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={() => void submit()} disabled={busy || reason.trim().length < 5 || form.channelId === ''}>
          Send for approval
        </Button>
      </DialogActions>
    </Dialog>
  );
}
