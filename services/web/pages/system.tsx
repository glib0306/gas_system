import { Alert, Box, Button, Checkbox, Chip, FormControlLabel, Grid, MenuItem, Paper, Stack, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, TextField, Typography } from '@mui/material';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { getRoles, type Role } from '../lib/admin';
import { getPendingChanges } from '../lib/approvals';
import type { AnyChangeRequest } from '../lib/approvalText';
import { useAuth } from '../lib/auth';
import {
  getBackups,
  getPermissions,
  getUpdates,
  recordRestoreTest,
  recordUpdate,
  requestRolePermissions,
  sizeText,
  type BackupState,
  type Permission,
  type SoftwareUpdate,
} from '../lib/system';

const when = (v: string | null) => (v === null ? '-' : new Date(v).toLocaleString());
/** A datetime-local value for an input, in local time. */
const localInput = (ms: number) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return d.toISOString().slice(0, 16);
};
const fromLocal = (v: string) => new Date(v).toISOString();

/**
 * Role permissions (a change request another person approves), backup state
 * and software update records (SDD 7.2).
 */
export default function SystemPage() {
  const { me, can } = useAuth();
  const roleAdmin = can('role.manage');
  const sysAdmin = can('system.admin');
  const tabs = [...(roleAdmin ? ['Role permissions'] : []), ...(sysAdmin ? ['Backups', 'Software updates'] : [])];
  const [tab, setTab] = useState(0);
  const current = tabs[Math.min(tab, tabs.length - 1)];

  if (me !== null && tabs.length === 0) {
    return (
      <Layout title="System">
        <Alert severity="warning">You do not have permission to manage roles or the system.</Alert>
      </Layout>
    );
  }
  return (
    <Layout title="System">
      <Tabs value={Math.min(tab, Math.max(0, tabs.length - 1))} onChange={(_e, v: number) => setTab(v)} sx={{ mb: 2 }}>
        {tabs.map((t) => (
          <Tab key={t} label={t} />
        ))}
      </Tabs>
      {current === 'Role permissions' && <RolesTab />}
      {current === 'Backups' && <BackupsTab />}
      {current === 'Software updates' && <UpdatesTab />}
    </Layout>
  );
}

function RolesTab() {
  const [roles, setRoles] = useState<Role[]>([]);
  const [perms, setPerms] = useState<Permission[]>([]);
  const [roleId, setRoleId] = useState<number | ''>('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState<AnyChangeRequest[]>([]);

  // Requests already waiting. A role manager without change rights cannot list them;
  // the server still refuses a second request for the same role.
  const loadPending = useCallback(() => {
    getPendingChanges()
      .then((r) => setPending(r.changeRequests.filter((c) => c.entity === 'role_permissions')))
      .catch(() => setPending([]));
  }, []);
  useEffect(loadPending, [loadPending]);

  useEffect(() => {
    Promise.all([getRoles(), getPermissions()])
      .then(([r, p]) => {
        setRoles(r.roles);
        setPerms(p.permissions);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  const role = roles.find((r) => r.id === roleId);
  const waiting = role === undefined ? undefined : pending.find((c) => c.entityId === String(role.id));
  useEffect(() => {
    setChosen(new Set(role?.permissions ?? []));
    setDone(null);
    setError(null);
  }, [role]);

  const add = useMemo(() => [...chosen].filter((p) => role !== undefined && !role.permissions.includes(p)).sort(), [chosen, role]);
  const remove = useMemo(() => (role?.permissions ?? []).filter((p) => !chosen.has(p)), [chosen, role]);

  const submit = () => {
    if (role === undefined) return;
    setError(null);
    requestRolePermissions(role.id, [...chosen].sort(), reason.trim())
      .then((cr) => {
        setDone(`Change request ${cr.id} is waiting for a second person to approve it on the Approvals page.`);
        setReason('');
        loadPending();
      })
      .catch((e: Error) => setError(e.message));
  };

  return (
    <Paper sx={{ p: 2, maxWidth: 1000 }}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        A permission change takes effect only after another person with change approval approves it. The system refuses a change that would leave no
        active user able to manage roles, approve changes, manage users or run the system.
      </Typography>
      <TextField select size="small" label="Role" value={roleId} onChange={(e) => setRoleId(Number(e.target.value))} sx={{ minWidth: 280, mb: 2 }}>
        {roles.map((r) => (
          <MenuItem key={r.id} value={r.id}>
            {r.name} ({r.code})
          </MenuItem>
        ))}
      </TextField>
      {error !== null && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      {done !== null && (
        <Alert severity="success" sx={{ mb: 2 }}>
          {done}
        </Alert>
      )}
      {waiting !== undefined && (
        <Alert severity="info" sx={{ mb: 2 }}>
          Change request {waiting.id} for this role, from {waiting.requestedBy.displayName} on {new Date(waiting.requestedAt).toLocaleString()}, is waiting for
          approval. A new request for this role can be made after it is decided.
        </Alert>
      )}
      {role !== undefined && (
        <>
          <Grid container>
            {perms.map((p) => (
              <Grid item xs={12} sm={6} md={4} key={p.code}>
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={chosen.has(p.code)}
                      onChange={(e) => {
                        const next = new Set(chosen);
                        if (e.target.checked) next.add(p.code);
                        else next.delete(p.code);
                        setChosen(next);
                      }}
                    />
                  }
                  label={
                    <span title={p.description ?? undefined}>
                      <code>{p.code}</code>
                    </span>
                  }
                />
              </Grid>
            ))}
          </Grid>
          <Stack direction="row" spacing={1} sx={{ my: 2, flexWrap: 'wrap' }} useFlexGap>
            {add.map((p) => (
              <Chip key={p} color="success" size="small" label={`+ ${p}`} />
            ))}
            {remove.map((p) => (
              <Chip key={p} color="error" size="small" label={`- ${p}`} />
            ))}
          </Stack>
          <TextField
            label="Reason"
            fullWidth
            multiline
            minRows={2}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            helperText="Kept with the change request and the audit record"
            sx={{ mb: 2 }}
          />
          <Button variant="contained" disabled={waiting !== undefined || (add.length === 0 && remove.length === 0) || reason.trim().length < 5} onClick={submit}>
            Request change
          </Button>
        </>
      )}
    </Paper>
  );
}

function BackupsTab() {
  const [state, setState] = useState<BackupState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ status: 'ok' as 'ok' | 'failed', startedAt: localInput(Date.now() - 3_600_000), finishedAt: localInput(Date.now()), backupId: '', notes: '' });
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(() => {
    getBackups()
      .then(setState)
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const save = () => {
    setFormError(null);
    recordRestoreTest({
      status: form.status,
      startedAt: fromLocal(form.startedAt),
      finishedAt: fromLocal(form.finishedAt),
      ...(form.backupId === '' ? {} : { backupId: Number(form.backupId) }),
      notes: form.notes.trim(),
    })
      .then(() => {
        setForm({ ...form, notes: '' });
        load();
      })
      .catch((e: Error) => setFormError(e.message));
  };

  if (error !== null) return <Alert severity="error">{error}</Alert>;
  if (state === null) return null;
  const goodBackups = state.records.filter((r) => r.status === 'ok' && (r.kind === 'full' || r.kind === 'incremental'));
  return (
    <>
      <Stack spacing={1} sx={{ mb: 2, maxWidth: 900 }}>
        <Alert severity={state.backupOverdue ? 'error' : 'success'}>
          {state.lastBackup === null ? 'No successful backup is recorded.' : `Last successful backup finished ${when(state.lastBackup.finishedAt ?? state.lastBackup.startedAt)}.`}
          {state.backupOverdue && ' Backups run daily; check the backup job.'}
        </Alert>
        <Alert severity={state.restoreTestOverdue ? 'warning' : 'success'}>
          {state.lastRestoreTest === null
            ? 'No restore test is recorded.'
            : `Last restore test ${state.lastRestoreTest.status === 'ok' ? 'passed' : 'failed'} on ${when(state.lastRestoreTest.startedAt)}.`}
          {state.restoreTestOverdue && ' A restore test is due (monthly).'}
        </Alert>
      </Stack>

      <Typography variant="h6" component="h2" gutterBottom>
        History
      </Typography>
      <Paper sx={{ mb: 3, overflowX: 'auto' }}>
        <Table size="small" aria-label="Backup history">
          <TableHead>
            <TableRow>
              <TableCell>Kind</TableCell>
              <TableCell>Status</TableCell>
              <TableCell>Started</TableCell>
              <TableCell>Finished</TableCell>
              <TableCell align="right">Size</TableCell>
              <TableCell>Location</TableCell>
              <TableCell>Verified</TableCell>
              <TableCell>Notes</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {state.records.map((r) => (
              <TableRow key={r.id}>
                <TableCell>{r.kind.replace('_', ' ')}</TableCell>
                <TableCell>
                  <Chip size="small" label={r.status} color={r.status === 'ok' ? 'success' : r.status === 'failed' ? 'error' : 'default'} />
                </TableCell>
                <TableCell>{when(r.startedAt)}</TableCell>
                <TableCell>{when(r.finishedAt)}</TableCell>
                <TableCell align="right">{sizeText(r.sizeBytes)}</TableCell>
                <TableCell sx={{ fontFamily: 'monospace' }}>{r.location ?? '-'}</TableCell>
                <TableCell>{when(r.verifiedAt)}</TableCell>
                <TableCell>{r.notes ?? ''}</TableCell>
              </TableRow>
            ))}
            {state.records.length === 0 && (
              <TableRow>
                <TableCell colSpan={8}>No backups recorded. The backup script writes a record for each run.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Paper>

      <Typography variant="h6" component="h2" gutterBottom>
        Record a restore test done by hand
      </Typography>
      <Paper sx={{ p: 2, maxWidth: 700 }}>
        {formError !== null && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {formError}
          </Alert>
        )}
        <Stack spacing={2}>
          <TextField select size="small" label="Result" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as 'ok' | 'failed' })}>
            <MenuItem value="ok">Passed</MenuItem>
            <MenuItem value="failed">Failed</MenuItem>
          </TextField>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
            <TextField size="small" type="datetime-local" label="Started" InputLabelProps={{ shrink: true }} value={form.startedAt} onChange={(e) => setForm({ ...form, startedAt: e.target.value })} />
            <TextField size="small" type="datetime-local" label="Finished" InputLabelProps={{ shrink: true }} value={form.finishedAt} onChange={(e) => setForm({ ...form, finishedAt: e.target.value })} />
          </Box>
          <TextField select size="small" label="Backup restored (optional)" value={form.backupId} onChange={(e) => setForm({ ...form, backupId: e.target.value })}>
            <MenuItem value="">Not recorded</MenuItem>
            {goodBackups.map((b) => (
              <MenuItem key={b.id} value={String(b.id)}>
                {b.kind} {when(b.startedAt)} {b.location ?? ''}
              </MenuItem>
            ))}
          </TextField>
          <TextField label="What was checked" multiline minRows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          <Box>
            <Button variant="contained" onClick={save} disabled={form.notes.trim().length < 5}>
              Record restore test
            </Button>
          </Box>
        </Stack>
      </Paper>
    </>
  );
}

function UpdatesTab() {
  const [data, setData] = useState<{ runningVersion: string; updates: SoftwareUpdate[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState({ version: '', manifestSha256: '', installedAt: localInput(Date.now()), hosts: '', result: 'installed', notes: '' });
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(() => {
    getUpdates()
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const save = () => {
    setFormError(null);
    recordUpdate({
      version: form.version.trim(),
      manifestSha256: form.manifestSha256.trim(),
      installedAt: fromLocal(form.installedAt),
      hosts: form.hosts.trim(),
      result: form.result,
      ...(form.notes.trim() === '' ? {} : { notes: form.notes.trim() }),
    })
      .then(() => {
        setForm({ ...form, version: '', manifestSha256: '', notes: '' });
        load();
      })
      .catch((e: Error) => setFormError(e.message));
  };

  if (error !== null) return <Alert severity="error">{error}</Alert>;
  if (data === null) return null;
  return (
    <>
      <Typography sx={{ mb: 2 }}>
        This server runs version <strong>{data.runningVersion}</strong>.
      </Typography>
      <Paper sx={{ mb: 3, overflowX: 'auto' }}>
        <Table size="small" aria-label="Software updates">
          <TableHead>
            <TableRow>
              <TableCell>Version</TableCell>
              <TableCell>Installed</TableCell>
              <TableCell>Hosts</TableCell>
              <TableCell>Result</TableCell>
              <TableCell>Manifest SHA-256</TableCell>
              <TableCell>Recorded by</TableCell>
              <TableCell>Notes</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {data.updates.map((u) => (
              <TableRow key={u.id}>
                <TableCell>{u.version}</TableCell>
                <TableCell>{when(u.installedAt)}</TableCell>
                <TableCell>{u.hosts}</TableCell>
                <TableCell>
                  <Chip size="small" label={u.result.replace('_', ' ')} color={u.result === 'installed' ? 'success' : 'error'} />
                </TableCell>
                <TableCell sx={{ fontFamily: 'monospace', fontSize: 12 }}>{u.manifestSha256.slice(0, 16)}...</TableCell>
                <TableCell>{u.recordedBy.displayName}</TableCell>
                <TableCell>{u.notes ?? ''}</TableCell>
              </TableRow>
            ))}
            {data.updates.length === 0 && (
              <TableRow>
                <TableCell colSpan={7}>No updates recorded.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Paper>

      <Typography variant="h6" component="h2" gutterBottom>
        Record an update
      </Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Install the signed bundle on each host first. igpms-verify-bundle prints the manifest SHA-256 when the signature and files check out.
      </Typography>
      <Paper sx={{ p: 2, maxWidth: 700 }}>
        {formError !== null && (
          <Alert severity="error" sx={{ mb: 2 }}>
            {formError}
          </Alert>
        )}
        <Stack spacing={2}>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
            <TextField size="small" label="Version" placeholder="1.2.3" value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} />
            <TextField size="small" type="datetime-local" label="Installed" InputLabelProps={{ shrink: true }} value={form.installedAt} onChange={(e) => setForm({ ...form, installedAt: e.target.value })} />
            <TextField select size="small" label="Result" value={form.result} onChange={(e) => setForm({ ...form, result: e.target.value })} sx={{ minWidth: 160 }}>
              <MenuItem value="installed">Installed</MenuItem>
              <MenuItem value="rolled_back">Rolled back</MenuItem>
              <MenuItem value="failed">Failed</MenuItem>
            </TextField>
          </Box>
          <TextField size="small" label="Manifest SHA-256" value={form.manifestSha256} onChange={(e) => setForm({ ...form, manifestSha256: e.target.value })} inputProps={{ style: { fontFamily: 'monospace' } }} />
          <TextField size="small" label="Hosts" placeholder="APP-1, APP-2" value={form.hosts} onChange={(e) => setForm({ ...form, hosts: e.target.value })} />
          <TextField label="Notes" multiline minRows={2} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} helperText="Required when the update failed or was rolled back" />
          <Box>
            <Button variant="contained" onClick={save} disabled={form.version.trim() === '' || form.hosts.trim() === ''}>
              Record update
            </Button>
          </Box>
        </Stack>
      </Paper>
    </>
  );
}
