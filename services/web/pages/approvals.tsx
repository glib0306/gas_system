import { Alert, Box, Button, Chip, Paper, Stack, TextField, Typography } from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { approveChange, rejectChange } from '../lib/admin';
import { ENTITY_LABEL, describeChange, getPendingChanges, getRecentChanges, type AnyChangeRequest } from '../lib/approvals';
import { useAuth } from '../lib/auth';

/** Every change waiting for a second person (SDD 7.3), and the latest decisions. */
export default function ApprovalsPage() {
  const { me, can } = useAuth();
  const [pending, setPending] = useState<AnyChangeRequest[]>([]);
  const [recent, setRecent] = useState<AnyChangeRequest[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const allowed = can('change.request', 'change.approve', 'alarm.configure');

  const load = useCallback(() => {
    getPendingChanges()
      .then((r) => setPending(r.changeRequests))
      .catch((e: Error) => setError(e.message));
    getRecentChanges()
      .then((r) => setRecent(r.changeRequests.filter((c) => c.status !== 'pending')))
      .catch(() => {});
  }, []);
  useEffect(() => {
    if (me !== null && allowed) load();
  }, [me, allowed, load]);

  if (me === null) return null;
  if (!allowed) {
    return (
      <Layout title="Approvals">
        <Alert severity="info">Your role does not include change requests.</Alert>
      </Layout>
    );
  }
  const decide = (cr: AnyChangeRequest, approve: boolean) => {
    setError(null);
    const note = notes[cr.id] ?? '';
    (approve ? approveChange(cr.id, note) : rejectChange(cr.id, note))
      .then(load)
      .catch((e: Error) => setError(e.message));
  };
  return (
    <Layout title="Approvals">
      {error !== null && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Typography variant="h6" component="h2" gutterBottom>
        Waiting for approval ({pending.length})
      </Typography>
      {pending.length === 0 && <Typography color="text.secondary">Nothing is waiting.</Typography>}
      {pending.map((cr) => {
        const own = cr.requestedBy.id === me.user.id;
        return (
          <Paper key={cr.id} sx={{ p: 2, mb: 2 }} data-testid={`change-${cr.id}`}>
            <Stack direction="row" spacing={1} alignItems="center">
              <Chip size="small" label={ENTITY_LABEL[cr.entity] ?? cr.entity} />
              <Typography fontWeight={700}>
                Request {cr.id} by {cr.requestedBy.displayName}, {new Date(cr.requestedAt).toLocaleString()}
              </Typography>
            </Stack>
            {describeChange(cr).map((line, i) => (
              <Typography key={i} sx={{ whiteSpace: 'pre-wrap', mt: 0.5 }}>
                {line}
              </Typography>
            ))}
            <Typography color="text.secondary" sx={{ mt: 0.5 }}>
              Reason: {cr.reason}
            </Typography>
            {can('change.approve') && !own && (
              <Stack direction="row" spacing={1} sx={{ mt: 1 }} alignItems="center">
                <TextField size="small" label="Note (needed to reject)" value={notes[cr.id] ?? ''} onChange={(e) => setNotes({ ...notes, [cr.id]: e.target.value })} sx={{ minWidth: 320 }} />
                <Button variant="contained" onClick={() => decide(cr, true)}>
                  Approve
                </Button>
                <Button color="error" onClick={() => decide(cr, false)}>
                  Reject
                </Button>
              </Stack>
            )}
            {own && <Typography sx={{ mt: 1 }}>You asked for this change, so someone else must decide it.</Typography>}
          </Paper>
        );
      })}
      <Typography variant="h6" component="h2" gutterBottom sx={{ mt: 3 }}>
        Recent decisions
      </Typography>
      <Box>
        {recent.map((cr) => (
          <Typography key={cr.id}>
            {cr.id} {ENTITY_LABEL[cr.entity] ?? cr.entity}: {cr.status}
            {cr.decisionNote === null ? '' : `, ${cr.decisionNote}`}
          </Typography>
        ))}
      </Box>
    </Layout>
  );
}
