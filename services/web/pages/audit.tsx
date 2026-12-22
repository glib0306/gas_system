import { Alert, Box, Button, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { getAudit, verifyAudit, type AuditRecord } from '../lib/api';
import { useAuth } from '../lib/auth';

type Check = Awaited<ReturnType<typeof verifyAudit>>;

const REASONS: Record<string, string> = {
  missing: 'a record is missing',
  prev_hash: 'a record does not link to the one before it',
  row_hash: 'a record was changed after it was written',
  head: 'the newest records are missing',
};

/** Audit records and the hash chain check (SDD 10.4). */
export default function AuditPage() {
  const { me, can } = useAuth();
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [check, setCheck] = useState<Check | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (me === null || !can('audit.view')) return;
    getAudit()
      .then((r) => setRecords(r.records))
      .catch((e: Error) => setError(e.message));
  }, [me, can]);

  const runCheck = () => {
    setBusy(true);
    verifyAudit()
      .then(setCheck)
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  return (
    <Layout title="Audit">
      {!can('audit.view') ? (
        <Alert severity="warning">You do not have permission to view audit records.</Alert>
      ) : (
        <>
          <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
            <Button variant="contained" onClick={runCheck} disabled={busy}>
              {busy ? 'Checking...' : 'Check the audit chain'}
            </Button>
            {check !== null &&
              (check.ok ? (
                <Alert severity="success">All {check.checked} records are intact.</Alert>
              ) : (
                <Alert severity="error">
                  The chain is broken at record {check.brokenAt?.id}: {REASONS[check.brokenAt?.reason ?? ''] ?? check.brokenAt?.reason}. {check.checked} records before it are intact.
                </Alert>
              ))}
          </Box>
          {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            The newest 200 records, newest first.
          </Typography>
          <TableContainer component={Paper}>
            <Table size="small" aria-label="Audit records">
              <TableHead>
                <TableRow>
                  <TableCell>ID</TableCell>
                  <TableCell>Time</TableCell>
                  <TableCell>User</TableCell>
                  <TableCell>From</TableCell>
                  <TableCell>Action</TableCell>
                  <TableCell>Item</TableCell>
                  <TableCell>Reason</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {records.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>{r.id}</TableCell>
                    <TableCell>{new Date(r.ts).toLocaleString()}</TableCell>
                    <TableCell>{r.userId === null ? 'system' : (r.userName ?? `user ${r.userId}`)}</TableCell>
                    <TableCell>{r.deviceIdentity ?? '-'}</TableCell>
                    <TableCell sx={{ fontFamily: 'monospace' }}>{r.action}</TableCell>
                    <TableCell>{r.entity === null ? '-' : `${r.entity} ${r.entityId ?? ''}`}</TableCell>
                    <TableCell>{r.reason ?? ''}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}
    </Layout>
  );
}
