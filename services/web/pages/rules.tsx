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
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { RuleDialog } from '../components/RuleDialog';
import { approveChange, getChangeRequests, getRules, rejectChange, ruleDiff, ruleSummary, type ChangeRequest, type RuleRow } from '../lib/admin';
import { getLatest } from '../lib/api';
import { useAuth } from '../lib/auth';

const STATUS_COLOR: Record<string, 'default' | 'warning' | 'success' | 'error'> = { pending: 'warning', applied: 'success', rejected: 'default', failed: 'error' };
const show = (v: unknown) => (v === null || v === undefined || v === '' ? '-' : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v));

/** Alarm rules and their change requests (SDD 7.3): propose, review, approve. */
export default function RulesPage() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState(0);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [channels, setChannels] = useState<{ id: number; tag: string; unit: string }[]>([]);
  const [requests, setRequests] = useState<ChangeRequest[]>([]);
  const [status, setStatus] = useState('pending');
  const [editing, setEditing] = useState<RuleRow | null | undefined>(undefined);
  const [deciding, setDeciding] = useState<{ cr: ChangeRequest; approve: boolean } | null>(null);
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const configure = can('alarm.configure');
  const approve = can('change.approve');
  const seeRequests = can('change.request', 'change.approve', 'alarm.configure');

  const load = useCallback(() => {
    getRules()
      .then((r) => setRules(r.rules))
      .catch((e: Error) => setMessage({ ok: false, text: e.message }));
    if (seeRequests) {
      getChangeRequests(status)
        .then((r) => setRequests(r.changeRequests))
        .catch((e: Error) => setMessage({ ok: false, text: e.message }));
    }
  }, [seeRequests, status]);

  useEffect(() => {
    if (me === null || !can('alarm.view', 'alarm.configure')) return;
    load();
    if (configure) getLatest().then((r) => setChannels(r.channels.map((c) => ({ id: c.channelId, tag: c.tag, unit: c.unit })))).catch(() => {});
  }, [me, can, configure, load]);

  const byId = useMemo(() => new Map(rules.map((r) => [r.id, r])), [rules]);

  const decide = async () => {
    if (deciding === null) return;
    try {
      const r = deciding.approve ? await approveChange(deciding.cr.id, note) : await rejectChange(deciding.cr.id, note);
      setMessage({ ok: true, text: `Request ${r.changeRequest.id} ${r.changeRequest.status}.` });
      setDeciding(null);
      load();
    } catch (e) {
      setMessage({ ok: false, text: (e as Error).message });
      setDeciding(null);
      load();
    }
  };

  if (me !== null && !can('alarm.view', 'alarm.configure')) {
    return (
      <Layout title="Alarm rules">
        <Alert severity="warning">You do not have permission to view alarm rules.</Alert>
      </Layout>
    );
  }

  return (
    <Layout title="Alarm rules">
      <Tabs value={tab} onChange={(_e, v: number) => setTab(v)} sx={{ mb: 2 }}>
        <Tab label={`Rules (${rules.length})`} />
        {seeRequests && <Tab label="Change requests" />}
      </Tabs>
      {message !== null && (
        <Alert severity={message.ok ? 'success' : 'error'} sx={{ mb: 2 }} onClose={() => setMessage(null)}>
          {message.text}
        </Alert>
      )}

      {tab === 0 && (
        <>
          {configure && (
            <Button variant="contained" sx={{ mb: 2 }} onClick={() => setEditing(null)}>
              Propose a new rule
            </Button>
          )}
          <TableContainer component={Paper}>
            <Table size="small" aria-label="Alarm rules">
              <TableHead>
                <TableRow>
                  <TableCell>Channel</TableCell>
                  <TableCell>Priority</TableCell>
                  <TableCell>Type</TableCell>
                  <TableCell>Raises when</TableCell>
                  <TableCell>Message</TableCell>
                  <TableCell>Notes</TableCell>
                  <TableCell>Version</TableCell>
                  {configure && <TableCell />}
                </TableRow>
              </TableHead>
              <TableBody>
                {rules.map((r) => (
                  <TableRow key={r.id} sx={{ opacity: r.enabled ? 1 : 0.55 }}>
                    <TableCell sx={{ fontFamily: 'monospace' }}>{r.channelTag}</TableCell>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <PriorityIcon priority={r.priority} />
                        {r.priority}
                      </Box>
                    </TableCell>
                    <TableCell>{r.type.replace('_', ' ')}</TableCell>
                    <TableCell>{ruleSummary(r, r.unit)}</TableCell>
                    <TableCell>{r.message}</TableCell>
                    <TableCell>
                      {[r.latching && 'latching', !r.enabled && 'disabled', r.advisory && 'advisory (safety channel)', r.onDelayMs > 0 && `on delay ${r.onDelayMs / 1000} s`]
                        .filter(Boolean)
                        .join(', ')}
                    </TableCell>
                    <TableCell>{r.version}</TableCell>
                    {configure && (
                      <TableCell>
                        <Button size="small" onClick={() => setEditing(r)}>
                          Propose change
                        </Button>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}

      {tab === 1 && seeRequests && (
        <>
          <TextField select size="small" label="Show" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ mb: 2, minWidth: 180 }}>
            {['pending', 'applied', 'rejected', 'failed', 'all'].map((s) => (
              <MenuItem key={s} value={s}>
                {s}
              </MenuItem>
            ))}
          </TextField>
          {requests.length === 0 && <Typography color="text.secondary">No {status === 'all' ? '' : status} change requests.</Typography>}
          {requests.map((cr) => {
            const own = me?.user.id === cr.requestedBy.id;
            const current = cr.entityId === null ? undefined : byId.get(Number(cr.entityId));
            return (
              <Paper key={cr.id} sx={{ p: 2, mb: 2 }}>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', mb: 1 }}>
                  <Typography variant="subtitle1" component="h2">
                    Request {cr.id}: {cr.action === 'create' ? 'new rule' : `change rule ${cr.entityId}`}
                    {current !== undefined && ` (${current.channelTag})`}
                  </Typography>
                  <Chip size="small" label={cr.status} color={STATUS_COLOR[cr.status] ?? 'default'} />
                </Box>
                <Typography variant="body2">
                  Asked by {cr.requestedBy.displayName} on {new Date(cr.requestedAt).toLocaleString()}. Reason: {cr.reason}
                </Typography>
                {cr.decidedBy !== null && (
                  <Typography variant="body2">
                    {cr.status === 'applied' ? 'Approved' : cr.status === 'failed' ? 'Could not be applied' : 'Rejected'} by {cr.decidedBy.displayName}
                    {cr.decidedAt !== null && ` on ${new Date(cr.decidedAt).toLocaleString()}`}
                    {cr.decisionNote !== null && `: ${cr.decisionNote}`}
                  </Typography>
                )}
                <Table size="small" sx={{ mt: 1, maxWidth: 800 }} aria-label={`Changes in request ${cr.id}`}>
                  <TableHead>
                    <TableRow>
                      <TableCell>Setting</TableCell>
                      {cr.action === 'update' && <TableCell>Now</TableCell>}
                      <TableCell>Proposed</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {ruleDiff(cr.payload.before, cr.payload.rule).map((d) => (
                      <TableRow key={d.field}>
                        <TableCell>{d.field}</TableCell>
                        {cr.action === 'update' && <TableCell>{show(d.before)}</TableCell>}
                        <TableCell sx={{ fontWeight: 600 }}>{show(d.after)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {cr.status === 'pending' && approve && (
                  <Box sx={{ mt: 1, display: 'flex', gap: 1, alignItems: 'center' }}>
                    <Button
                      variant="contained"
                      disabled={own}
                      onClick={() => {
                        setNote('');
                        setDeciding({ cr, approve: true });
                      }}
                    >
                      Approve
                    </Button>
                    <Button
                      disabled={own}
                      onClick={() => {
                        setNote('');
                        setDeciding({ cr, approve: false });
                      }}
                    >
                      Reject
                    </Button>
                    {own && (
                      <Typography variant="body2" color="text.secondary">
                        You asked for this change, so someone else must decide it.
                      </Typography>
                    )}
                  </Box>
                )}
              </Paper>
            );
          })}
        </>
      )}

      <RuleDialog
        open={editing !== undefined}
        rule={editing ?? null}
        channels={channels}
        onClose={() => setEditing(undefined)}
        onSent={(cr) => {
          setEditing(undefined);
          setMessage({ ok: true, text: `Change request ${cr.id} sent. The rule changes once someone else approves it.` });
          load();
        }}
      />
      <Dialog open={deciding !== null} onClose={() => setDeciding(null)} maxWidth="sm" fullWidth>
        <DialogTitle>
          {deciding?.approve ? 'Approve' : 'Reject'} request {deciding?.cr.id}
        </DialogTitle>
        <DialogContent>
          {deciding?.approve && (
            <Typography variant="body2" sx={{ mb: 2 }}>
              The change is applied at once and the alarm service starts using it within seconds.
            </Typography>
          )}
          <TextField
            fullWidth
            autoFocus
            label={deciding?.approve ? 'Note (optional)' : 'Why is it rejected?'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            helperText={deciding?.approve ? undefined : 'At least 5 characters.'}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeciding(null)}>Cancel</Button>
          <Button variant="contained" onClick={() => void decide()} disabled={deciding?.approve === false && note.trim().length < 5}>
            {deciding?.approve ? 'Approve and apply' : 'Reject'}
          </Button>
        </DialogActions>
      </Dialog>
    </Layout>
  );
}
