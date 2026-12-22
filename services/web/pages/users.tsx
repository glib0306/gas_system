import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormGroup,
  Paper,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { createUser, getRoles, getUsers, updateUser, type Role, type UserRow } from '../lib/admin';
import { rolesNeedingMfa } from '../lib/mfaRoles';
import { useAuth } from '../lib/auth';

interface Draft {
  username: string;
  displayName: string;
  email: string;
  password: string;
  roles: string[];
  mfaRequired: boolean;
  disabled: boolean;
  unlock: boolean;
  resetMfa: boolean;
  reason: string;
}

const empty: Draft = { username: '', displayName: '', email: '', password: '', roles: [], mfaRequired: false, disabled: false, unlock: false, resetMfa: false, reason: '' };

const locked = (u: UserRow) => u.lockedUntil !== null && Date.parse(u.lockedUntil) > Date.now();

function mfaState(u: UserRow): string {
  if (!u.mfaRequired) return 'off';
  if (u.mfaEnrolled) return 'required, set up';
  if (u.mfaSetupExpires === null) return 'required, no setup code';
  if (Date.parse(u.mfaSetupExpires) <= Date.now()) return 'required, setup code expired';
  return `required, waiting for setup (code valid until ${new Date(u.mfaSetupExpires).toLocaleString()})`;
}

/** User accounts and roles (SDD 7.2, 8). Every change asks for a reason and is audited. */
export default function UsersPage() {
  const { me, can } = useAuth();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [editing, setEditing] = useState<UserRow | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>(empty);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Administration and approval roles need MFA (SDD 10.3); the API refuses them without it.
  const mfaForced = rolesNeedingMfa(roles, draft.roles);
  const [issued, setIssued] = useState<{ username: string; displayName: string; code: string; expires: string | null } | null>(null);

  const load = useCallback(() => {
    Promise.all([getUsers(), getRoles()])
      .then(([u, r]) => {
        setUsers(u.users);
        setRoles(r.roles);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    if (me !== null && can('user.manage')) load();
  }, [me, can, load]);

  const open = (u: UserRow | null) => {
    setError(null);
    setEditing(u);
    setDraft(
      u === null
        ? empty
        : { ...empty, username: u.username, displayName: u.displayName, email: u.email ?? '', roles: u.roles, mfaRequired: u.mfaRequired, disabled: u.status === 'disabled' },
    );
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (editing === null) {
        const u = await createUser({
          username: draft.username,
          displayName: draft.displayName,
          ...(draft.email !== '' && { email: draft.email }),
          password: draft.password,
          roles: draft.roles,
          mfaRequired: draft.mfaRequired || mfaForced.length > 0,
          reason: draft.reason,
        });
        setNotice(`User ${u.username} created.`);
        if (u.mfaSetupCode !== undefined) setIssued({ username: u.username, displayName: u.displayName, code: u.mfaSetupCode, expires: u.mfaSetupExpires });
      } else if (editing !== undefined) {
        const c: Record<string, unknown> = { reason: draft.reason };
        if (draft.displayName !== editing.displayName) c.displayName = draft.displayName;
        if (draft.email !== (editing.email ?? '')) c.email = draft.email === '' ? null : draft.email;
        if (draft.roles.slice().sort().join() !== editing.roles.join()) c.roles = draft.roles;
        const wantMfa = draft.mfaRequired || mfaForced.length > 0;
        if (wantMfa !== editing.mfaRequired) c.mfaRequired = wantMfa;
        if (draft.disabled !== (editing.status === 'disabled')) c.status = draft.disabled ? 'disabled' : 'active';
        if (draft.password !== '') c.password = draft.password;
        if (draft.unlock) c.unlock = true;
        if (draft.resetMfa) c.resetMfa = true;
        const u = await updateUser(editing.id, c);
        setNotice(`User ${u.username} updated.`);
        if (u.mfaSetupCode !== undefined) setIssued({ username: u.username, displayName: u.displayName, code: u.mfaSetupCode, expires: u.mfaSetupExpires });
      }
      setEditing(undefined);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (me !== null && !can('user.manage')) {
    return (
      <Layout title="Users">
        <Alert severity="warning">You do not have permission to manage users.</Alert>
      </Layout>
    );
  }

  const field = (k: keyof Draft, label: string, extra: Record<string, unknown> = {}) => (
    <TextField fullWidth size="small" margin="dense" label={label} value={draft[k] as string} onChange={(e) => setDraft((d) => ({ ...d, [k]: e.target.value }))} {...extra} />
  );

  return (
    <Layout title="Users">
      {notice !== null && (
        <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {error !== null && editing === undefined && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      <Button variant="contained" sx={{ mb: 2 }} onClick={() => open(null)}>
        Add a user
      </Button>
      <TableContainer component={Paper}>
        <Table size="small" aria-label="Users">
          <TableHead>
            <TableRow>
              <TableCell>Username</TableCell>
              <TableCell>Name</TableCell>
              <TableCell>Roles</TableCell>
              <TableCell>Status</TableCell>
              <TableCell>MFA</TableCell>
              <TableCell>Last login</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {users.map((u) => (
              <TableRow key={u.id}>
                <TableCell sx={{ fontFamily: 'monospace' }}>{u.username}</TableCell>
                <TableCell>{u.displayName}</TableCell>
                <TableCell>
                  <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
                    {u.roles.map((r) => (
                      <Chip key={r} size="small" label={roles.find((x) => x.code === r)?.name ?? r} />
                    ))}
                  </Box>
                </TableCell>
                <TableCell>
                  {u.status === 'disabled' ? <Chip size="small" label="disabled" /> : locked(u) ? <Chip size="small" color="error" label="locked" /> : 'active'}
                </TableCell>
                <TableCell>{mfaState(u)}</TableCell>
                <TableCell>{u.lastLoginAt === null ? 'never' : new Date(u.lastLoginAt).toLocaleString()}</TableCell>
                <TableCell>
                  <Button size="small" onClick={() => open(u)}>
                    Edit
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={editing !== undefined} onClose={() => setEditing(undefined)} maxWidth="sm" fullWidth>
        <DialogTitle>{editing === null ? 'Add a user' : `Edit ${editing?.username ?? ''}`}</DialogTitle>
        <DialogContent>
          {editing === null && field('username', 'Username', { helperText: 'Lower-case letters, digits, dot, dash or underscore' })}
          {field('displayName', 'Name')}
          {field('email', 'Mail address (for notifications)')}
          {field('password', editing === null ? 'Password' : 'New password (leave empty to keep)', {
            type: 'password',
            autoComplete: 'new-password',
            helperText: 'At least 12 characters. A new password ends the user’s sessions.',
          })}
          <Typography variant="subtitle2" sx={{ mt: 2 }}>
            Roles
          </Typography>
          <FormGroup>
            {roles.map((r) => (
              <FormControlLabel
                key={r.code}
                label={r.name}
                control={
                  <Checkbox
                    size="small"
                    checked={draft.roles.includes(r.code)}
                    onChange={(e) => setDraft((d) => ({ ...d, roles: e.target.checked ? [...d.roles, r.code] : d.roles.filter((x) => x !== r.code) }))}
                  />
                }
              />
            ))}
          </FormGroup>
          <FormControlLabel
            control={<Switch checked={draft.mfaRequired || mfaForced.length > 0} disabled={mfaForced.length > 0} onChange={(e) => setDraft((d) => ({ ...d, mfaRequired: e.target.checked }))} />}
            label="Require MFA"
          />
          {mfaForced.length > 0 && (
            <Typography variant="caption" component="p" color="text.secondary">
              Required for {mfaForced.join(', ')}: administration and change approval need MFA.
            </Typography>
          )}
          {editing !== null && editing !== undefined && (
            <FormGroup>
              <FormControlLabel control={<Switch checked={draft.disabled} onChange={(e) => setDraft((d) => ({ ...d, disabled: e.target.checked }))} />} label="Disabled" />
              {locked(editing) && (
                <FormControlLabel control={<Checkbox checked={draft.unlock} onChange={(e) => setDraft((d) => ({ ...d, unlock: e.target.checked }))} />} label="Unlock the account" />
              )}
              {editing.mfaRequired && (draft.mfaRequired || mfaForced.length > 0) && (
                <FormControlLabel
                  control={<Checkbox checked={draft.resetMfa} onChange={(e) => setDraft((d) => ({ ...d, resetMfa: e.target.checked }))} />}
                  label={editing.mfaEnrolled ? 'Unlink the authenticator (lost device) and issue a new setup code' : 'Issue a new setup code'}
                />
              )}
            </FormGroup>
          )}
          {field('reason', 'Reason', { required: true, helperText: 'At least 5 characters, kept in the audit record.' })}
          {error !== null && (
            <Alert severity="error" sx={{ mt: 1 }}>
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditing(undefined)}>Cancel</Button>
          <Button variant="contained" onClick={() => void save()} disabled={busy || draft.reason.trim().length < 5}>
            Save
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={issued !== null} maxWidth="xs" fullWidth aria-labelledby="setup-code-title">
        <DialogTitle id="setup-code-title">MFA setup code for {issued?.username}</DialogTitle>
        <DialogContent>
          <Typography
            component="p"
            data-testid="setup-code"
            sx={{ fontFamily: 'monospace', fontSize: '2rem', letterSpacing: '0.1em', textAlign: 'center', my: 2, userSelect: 'all' }}
          >
            {issued?.code}
          </Typography>
          <Typography variant="body2" component="p" sx={{ mb: 1 }}>
            Give this code to {issued?.displayName} in person or by phone after checking who they are. They need it, with their password, to link an authenticator app at their next login.
          </Typography>
          <Typography variant="body2" component="p" color="text.secondary">
            It is shown only this once and works until {issued?.expires === null || issued === null ? 'it is used' : new Date(issued.expires).toLocaleString()}. If it is lost, edit the user and issue a new one.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button variant="contained" onClick={() => setIssued(null)}>
            I have noted the code
          </Button>
        </DialogActions>
      </Dialog>
    </Layout>
  );
}
