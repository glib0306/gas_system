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
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { AppLink } from '../components/AppLink';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { findAlarms, getAlarm, getZones, type AlarmEventRow, type AlarmRecord, type Zone } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatNumber, PRIORITY_STYLE, STATE_LABEL, type Priority } from '../lib/display';

const PRESETS = [
  { key: '24h', label: 'Last 24 hours', ms: 86_400_000 },
  { key: '7d', label: 'Last 7 days', ms: 7 * 86_400_000 },
  { key: '30d', label: 'Last 30 days', ms: 30 * 86_400_000 },
  { key: '90d', label: 'Last 90 days', ms: 90 * 86_400_000 },
  { key: 'custom', label: 'Custom', ms: 0 },
] as const;
type PresetKey = (typeof PRESETS)[number]['key'];

const PRIORITIES: Priority[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const LIMIT = 500;

const time = (iso: string | null) => (iso === null ? '-' : new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' }));
/** Value for a datetime-local input, in local time. */
const localInput = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};
const duration = (a: string | null, b: string | null) => {
  if (a === null || b === null) return '-';
  const s = Math.round((Date.parse(b) - Date.parse(a)) / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
};

/** Alarm history (SDD 12.1): filter by time, zone, priority and channel; each alarm's event timeline. */
export default function HistoryPage() {
  const router = useRouter();
  const { me } = useAuth();
  const [zones, setZones] = useState<Zone[]>([]);
  const [preset, setPreset] = useState<PresetKey>('7d');
  const [customFrom, setCustomFrom] = useState(() => localInput(Date.now() - 86_400_000));
  const [customTo, setCustomTo] = useState(() => localInput(Date.now()));
  const [zoneId, setZoneId] = useState<number | 'all'>('all');
  const [priorities, setPriorities] = useState<Priority[]>([]);
  const [state, setState] = useState<'all' | 'open' | 'closed'>('all');
  const channelId = router.isReady && router.query.channelId !== undefined ? Number(router.query.channelId) : undefined;
  const [rows, setRows] = useState<AlarmRecord[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ alarm: AlarmRecord; events: AlarmEventRow[] } | null>(null);

  useEffect(() => {
    if (me === null) return;
    getZones()
      .then((r) => setZones(r.zones))
      .catch(() => {});
  }, [me]);

  useEffect(() => {
    if (me === null || !router.isReady) return;
    let from: string;
    let to: string | undefined;
    if (preset === 'custom') {
      const f = Date.parse(customFrom);
      const t = Date.parse(customTo);
      if (!Number.isFinite(f) || !Number.isFinite(t) || f >= t) {
        setError('Choose a start time before the end time.');
        return;
      }
      from = new Date(f).toISOString();
      to = new Date(t).toISOString();
    } else {
      from = new Date(Date.now() - (PRESETS.find((p) => p.key === preset)?.ms ?? 0)).toISOString();
    }
    setLoading(true);
    findAlarms({
      state,
      order: 'recent',
      from,
      limit: LIMIT,
      ...(to !== undefined && { to }),
      ...(zoneId !== 'all' && { zoneId }),
      ...(priorities.length > 0 && { priority: priorities }),
      ...(channelId !== undefined && Number.isSafeInteger(channelId) && { channelId }),
    })
      .then((r) => {
        setRows(r.alarms);
        setTruncated(r.truncated);
        setError(null);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [me, router.isReady, preset, customFrom, customTo, zoneId, priorities, state, channelId]);

  const openAlarm = (id: number | null) => {
    if (id === null) return;
    getAlarm(id)
      .then(setOpen)
      .catch((e: Error) => setError(e.message));
  };

  return (
    <Layout title="Alarm history">
      <Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap', mb: 2 }}>
        <TextField select size="small" label="Period" value={preset} onChange={(e) => setPreset(e.target.value as PresetKey)} sx={{ minWidth: 170 }}>
          {PRESETS.map((p) => (
            <MenuItem key={p.key} value={p.key}>
              {p.label}
            </MenuItem>
          ))}
        </TextField>
        {preset === 'custom' && (
          <>
            <TextField size="small" type="datetime-local" label="From" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} InputLabelProps={{ shrink: true }} />
            <TextField size="small" type="datetime-local" label="To" value={customTo} onChange={(e) => setCustomTo(e.target.value)} InputLabelProps={{ shrink: true }} />
          </>
        )}
        <TextField select size="small" label="Zone" value={zoneId} onChange={(e) => setZoneId(e.target.value === 'all' ? 'all' : Number(e.target.value))} sx={{ minWidth: 200 }}>
          <MenuItem value="all">All zones</MenuItem>
          {zones.map((z) => (
            <MenuItem key={z.id} value={z.id}>
              {z.code} {z.name}
            </MenuItem>
          ))}
        </TextField>
        <ToggleButtonGroup size="small" value={priorities} onChange={(_e, v: Priority[]) => setPriorities(v)} aria-label="Priority">
          {PRIORITIES.map((p) => (
            <ToggleButton key={p} value={p} sx={{ gap: 0.75 }}>
              <PriorityIcon priority={p} />
              {PRIORITY_STYLE[p].label}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
        <TextField select size="small" label="State" value={state} onChange={(e) => setState(e.target.value as typeof state)} sx={{ minWidth: 130 }}>
          <MenuItem value="all">All</MenuItem>
          <MenuItem value="open">Open</MenuItem>
          <MenuItem value="closed">Closed</MenuItem>
        </TextField>
        {channelId !== undefined && (
          <Chip label={`Channel ${channelId}`} onDelete={() => void router.replace('/history/')} />
        )}
      </Box>
      {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {truncated && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Showing the newest {LIMIT} alarms. Narrow the filters to see older ones.
        </Alert>
      )}
      <TableContainer component={Paper} sx={{ opacity: loading ? 0.5 : 1, transition: 'opacity 150ms' }}>
        <Table size="small" aria-label="Alarm history">
          <TableHead>
            <TableRow>
              <TableCell>Raised</TableCell>
              <TableCell>Priority</TableCell>
              <TableCell>Message</TableCell>
              <TableCell>Channel</TableCell>
              <TableCell>Zone</TableCell>
              <TableCell align="right">Value</TableCell>
              <TableCell>Acknowledged</TableCell>
              <TableCell>Cleared</TableCell>
              <TableCell>State</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows?.length === 0 && (
              <TableRow>
                <TableCell colSpan={9}>No alarms match these filters.</TableCell>
              </TableRow>
            )}
            {rows?.map((r) => (
              <TableRow
                key={r.id}
                hover
                tabIndex={0}
                onClick={() => openAlarm(r.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') openAlarm(r.id);
                }}
                sx={{ cursor: 'pointer' }}
              >
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{time(r.raisedAt)}</TableCell>
                <TableCell>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <PriorityIcon priority={r.priority} />
                    {PRIORITY_STYLE[r.priority].label}
                  </Box>
                </TableCell>
                <TableCell>{r.message}</TableCell>
                <TableCell sx={{ fontFamily: 'monospace' }}>{r.channelTag ?? '-'}</TableCell>
                <TableCell>{r.zoneCode ?? '-'}</TableCell>
                <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                  {r.raisedValue === null ? '-' : `${formatNumber(r.raisedValue)} ${r.unit ?? ''}`}
                </TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.ackedAt === null ? 'No' : `after ${duration(r.raisedAt, r.ackedAt)}`}</TableCell>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{r.clearedAt === null ? '-' : `after ${duration(r.raisedAt, r.clearedAt)}`}</TableCell>
                <TableCell>{r.closedAt !== null ? 'Closed' : (STATE_LABEL[r.state] ?? r.state)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={open !== null} onClose={() => setOpen(null)} maxWidth="md" fullWidth>
        {open !== null && (
          <>
            <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <PriorityIcon priority={open.alarm.priority} />
              {open.alarm.message}
            </DialogTitle>
            <DialogContent>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                {open.alarm.channelTag ?? 'System alarm'} · {open.alarm.zoneCode ?? ''} {open.alarm.zoneName ?? ''} · setpoint{' '}
                {open.alarm.setpoint === null ? '-' : `${formatNumber(open.alarm.setpoint)} ${open.alarm.unit ?? ''}`}
              </Typography>
              <Typography variant="body2" sx={{ mb: 2 }}>
                Operator action: {open.alarm.operatorAction}
              </Typography>
              <Table size="small" aria-label="Alarm events">
                <TableHead>
                  <TableRow>
                    <TableCell>Time</TableCell>
                    <TableCell>Change</TableCell>
                    <TableCell>By</TableCell>
                    <TableCell align="right">Value</TableCell>
                    <TableCell>Comment</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {open.events.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{time(e.ts)}</TableCell>
                      <TableCell>
                        {e.from === null ? '' : `${STATE_LABEL[e.from] ?? e.from} to `}
                        {STATE_LABEL[e.to] ?? e.to}
                      </TableCell>
                      <TableCell>{e.userName ?? 'system'}</TableCell>
                      <TableCell align="right">{e.value === null ? '' : formatNumber(e.value)}</TableCell>
                      <TableCell>{e.comment ?? ''}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </DialogContent>
            <DialogActions>
              {open.alarm.channelId !== null && (
                <Button component={AppLink} href={`/channel/?id=${open.alarm.channelId}`}>
                  Open channel
                </Button>
              )}
              <Button onClick={() => setOpen(null)} autoFocus>
                Close
              </Button>
            </DialogActions>
          </>
        )}
      </Dialog>
    </Layout>
  );
}
