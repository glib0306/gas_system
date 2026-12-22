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
  Snackbar,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  Paper,
} from '@mui/material';
import { keyframes } from '@emotion/react';
import { AppLink } from '../components/AppLink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { ackAlarm, ApiError, commentAlarm, resetAlarm, shelveAlarm, unshelveAlarm } from '../lib/api';
import { useAlarms } from '../lib/alarms';
import { useAuth } from '../lib/auth';
import { formatNumber, isUnacked, PRIORITY_STYLE, sortAlarms, STATE_LABEL, type AlarmRow } from '../lib/display';

// Unacknowledged alarms flash once per second (SDD 12.2), well under the 3 Hz seizure limit.
const flash = keyframes`
  0%, 49% { background-color: var(--flash-color); }
  50%, 100% { background-color: transparent; }
`;

const SHELVE_CHOICES = [
  { label: '15 minutes', ms: 15 * 60_000 },
  { label: '1 hour', ms: 3_600_000 },
  { label: '4 hours', ms: 4 * 3_600_000 },
  { label: '8 hours', ms: 8 * 3_600_000 },
  { label: '12 hours (maximum)', ms: 12 * 3_600_000 },
];

const time = (iso: string | null) => (iso === null ? '-' : new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' }));

type DialogState = { kind: 'comment' | 'shelve'; row: AlarmRow } | null;

export default function AlarmsPage() {
  const { can } = useAuth();
  const { rows, reload, silence } = useAlarms();
  const sorted = useMemo(() => sortAlarms(rows.values()), [rows]);
  const [selected, setSelected] = useState(0);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [text, setText] = useState('');
  const [shelveMs, setShelveMs] = useState(SHELVE_CHOICES[1]?.ms ?? 3_600_000);
  const [message, setMessage] = useState<{ severity: 'success' | 'error'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async (label: string, fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn();
        setMessage({ severity: 'success', text: label });
      } catch (err) {
        const code = err instanceof ApiError ? err.code : '';
        setMessage({
          severity: 'error',
          text:
            code === 'ALARM_SERVICE_TIMEOUT'
              ? 'The alarm service did not answer. Nothing was changed. Try again.'
              : code === 'CRITICAL_NOT_SHELVABLE'
                ? 'Critical alarms cannot be shelved.'
                : (err as Error).message,
        });
      } finally {
        setBusy(false);
        void reload().catch(() => {});
      }
    },
    [reload],
  );

  const ack = useCallback(
    (r: AlarmRow) => {
      if (r.id !== null && isUnacked(r.state) && can('alarm.ack')) void run(`Acknowledged ${r.channelTag ?? r.message}`, () => ackAlarm(r.id as number));
    },
    [can, run],
  );

  // Keyboard: arrows select, A acknowledges, C comments, S silences (SDD 12.2).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (dialog !== null || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const cur = sorted[selected];
      if (e.key === 'ArrowDown') {
        setSelected((s) => Math.min(s + 1, sorted.length - 1));
        e.preventDefault();
      } else if (e.key === 'ArrowUp') {
        setSelected((s) => Math.max(s - 1, 0));
        e.preventDefault();
      } else if (e.key === 'a' && cur !== undefined) ack(cur);
      else if (e.key === 'c' && cur !== undefined && cur.id !== null && can('alarm.ack')) {
        setText('');
        setDialog({ kind: 'comment', row: cur });
      } else if (e.key === 's') silence();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sorted, selected, dialog, ack, can, silence]);

  useEffect(() => {
    if (selected >= sorted.length) setSelected(Math.max(0, sorted.length - 1));
  }, [sorted.length, selected]);

  const submitDialog = () => {
    if (dialog === null || dialog.row.id === null) return;
    const id = dialog.row.id;
    if (dialog.kind === 'comment') void run('Comment saved', () => commentAlarm(id, text.trim()));
    else void run('Alarm shelved', () => shelveAlarm(id, Date.now() + shelveMs, text.trim()));
    setDialog(null);
  };

  return (
    <Layout title="Active alarms">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Keys: ↑ ↓ select, A acknowledge, C comment, S silence horn. Unacknowledged alarms flash and are listed first.
      </Typography>
      {sorted.length === 0 ? (
        <Alert severity="success">No active alarms.</Alert>
      ) : (
        <TableContainer component={Paper}>
          <Table size="small" aria-label="Active alarms">
            <TableHead>
              <TableRow>
                <TableCell>Priority</TableCell>
                <TableCell>State</TableCell>
                <TableCell>Raised</TableCell>
                <TableCell>Zone</TableCell>
                <TableCell>Channel</TableCell>
                <TableCell>Alarm</TableCell>
                <TableCell align="right">Value</TableCell>
                <TableCell>Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {sorted.map((r, i) => {
                const p = PRIORITY_STYLE[r.priority];
                const unacked = isUnacked(r.state);
                return (
                  <TableRow
                    key={r.ruleId}
                    hover
                    selected={i === selected}
                    onClick={() => setSelected(i)}
                    aria-selected={i === selected}
                    sx={{
                      '--flash-color': `${p.color}40`,
                      ...(unacked && { animation: `${flash} 1s step-end infinite`, '@media (prefers-reduced-motion: reduce)': { animation: 'none', bgcolor: `${p.color}30` } }),
                      outline: i === selected ? '2px solid #1976d2' : 'none',
                    }}
                  >
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <PriorityIcon priority={r.priority} />
                        {p.label}
                      </Box>
                    </TableCell>
                    <TableCell sx={{ fontWeight: unacked ? 700 : 400 }}>
                      {STATE_LABEL[r.state] ?? r.state}
                      {r.state === 'SHELVED' && r.shelvedUntil !== null && <Typography variant="caption" sx={{ display: 'block' }}>until {time(r.shelvedUntil)}</Typography>}
                    </TableCell>
                    <TableCell>{time(r.raisedAt)}</TableCell>
                    <TableCell>{r.zoneCode ?? '-'}</TableCell>
                    <TableCell sx={{ fontFamily: 'monospace' }}>
                      {r.channelId === null ? (r.channelTag ?? '-') : <AppLink href={`/channel/?id=${r.channelId}`}>{r.channelTag ?? r.channelId}</AppLink>}
                    </TableCell>
                    <TableCell>
                      {r.message} {r.advisory && <Chip size="small" label="Advisory" variant="outlined" sx={{ ml: 0.5 }} />}
                      {r.operatorAction !== '' && (
                        <Typography variant="caption" sx={{ display: 'block' }} color="text.secondary">
                          Action: {r.operatorAction}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell align="right">{r.raisedValue === null ? '-' : `${formatNumber(r.raisedValue)} ${r.unit ?? ''}`}</TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                        {r.id === null && <Typography variant="caption">Saving...</Typography>}
                        {r.id !== null && unacked && can('alarm.ack') && (
                          <Button size="small" variant="contained" disabled={busy} onClick={() => ack(r)}>
                            Acknowledge
                          </Button>
                        )}
                        {r.id !== null && r.state === 'LATCHED' && can('alarm.reset') && (
                          <Button size="small" variant="outlined" disabled={busy} onClick={() => void run('Alarm reset', () => resetAlarm(r.id as number))}>
                            Reset
                          </Button>
                        )}
                        {r.id !== null && r.state !== 'SHELVED' && r.priority !== 'CRITICAL' && can('alarm.shelve') && (
                          <Button
                            size="small"
                            disabled={busy}
                            onClick={() => {
                              setText('');
                              setDialog({ kind: 'shelve', row: r });
                            }}
                          >
                            Shelve
                          </Button>
                        )}
                        {r.id !== null && r.state === 'SHELVED' && can('alarm.shelve') && (
                          <Button size="small" disabled={busy} onClick={() => void run('Alarm unshelved', () => unshelveAlarm(r.id as number))}>
                            Unshelve
                          </Button>
                        )}
                        {r.id !== null && can('alarm.ack') && (
                          <Button
                            size="small"
                            disabled={busy}
                            onClick={() => {
                              setText('');
                              setDialog({ kind: 'comment', row: r });
                            }}
                          >
                            Comment
                          </Button>
                        )}
                      </Box>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Dialog open={dialog !== null} onClose={() => setDialog(null)} fullWidth maxWidth="sm">
        <DialogTitle>{dialog?.kind === 'shelve' ? 'Shelve alarm' : 'Comment on alarm'}</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2, pt: '8px !important' }}>
          <Typography variant="body2">
            {dialog?.row.channelTag} {dialog?.row.message}
          </Typography>
          {dialog?.kind === 'shelve' && (
            <TextField select label="Shelve for" value={shelveMs} onChange={(e) => setShelveMs(Number(e.target.value))}>
              {SHELVE_CHOICES.map((c) => (
                <MenuItem key={c.ms} value={c.ms}>
                  {c.label}
                </MenuItem>
              ))}
            </TextField>
          )}
          <TextField
            label={dialog?.kind === 'shelve' ? 'Reason (required)' : 'Comment'}
            value={text}
            onChange={(e) => setText(e.target.value)}
            multiline
            minRows={2}
            autoFocus
            helperText={dialog?.kind === 'shelve' ? 'At least 5 characters. Shelving is recorded in the audit log.' : undefined}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDialog(null)}>Cancel</Button>
          <Button variant="contained" onClick={submitDialog} disabled={dialog?.kind === 'shelve' ? text.trim().length < 5 : text.trim().length === 0}>
            {dialog?.kind === 'shelve' ? 'Shelve' : 'Save comment'}
          </Button>
        </DialogActions>
      </Dialog>

      {message !== null && (
        <Snackbar open autoHideDuration={6000} onClose={() => setMessage(null)}>
          <Alert severity={message.severity} onClose={() => setMessage(null)} variant="filled">
            {message.text}
          </Alert>
        </Snackbar>
      )}
    </Layout>
  );
}
