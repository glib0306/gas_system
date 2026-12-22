import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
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
import { PRIORITIES, createRoute, getNotifications, getRoles, getRoutes, updateRoute, type NotificationRecord, type NotificationRoute, type Role } from '../lib/admin';
import { getZones, type Zone } from '../lib/api';
import { useAuth } from '../lib/auth';

interface Draft {
  name: string;
  minPriority: string;
  zoneId: string;
  target: 'role' | 'user';
  roleCode: string;
  username: string;
  channel: string;
  delayMin: string;
  enabled: boolean;
  reason: string;
}

const blank: Draft = { name: '', minPriority: 'HIGH', zoneId: '', target: 'role', roleCode: 'operator', username: '', channel: 'mail', delayMin: '0', enabled: true, reason: '' };

const STATUS_COLOR: Record<string, 'default' | 'success' | 'error' | 'warning'> = { sent: 'success', failed: 'error', queued: 'warning' };

/** Who is told about which alarms (SRS FR-010 item 5), and the delivery record. */
export default function NotificationsPage() {
  const { me, can } = useAuth();
  const [routes, setRoutes] = useState<NotificationRoute[]>([]);
  const [log, setLog] = useState<{ notifications: NotificationRecord[]; queued: number; failedLastDay: number } | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState<NotificationRoute | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>(blank);
  const [error, setError] = useState<string | null>(null);
  const allowed = can('system.admin', 'alarm.configure');

  const load = useCallback(() => {
    getRoutes()
      .then((r) => setRoutes(r.routes))
      .catch((e: Error) => setError(e.message));
    getNotifications(filter === '' ? undefined : filter)
      .then(setLog)
      .catch((e: Error) => setError(e.message));
  }, [filter]);

  useEffect(() => {
    if (me === null || !allowed) return;
    load();
    getRoles().then((r) => setRoles(r.roles)).catch(() => {});
    getZones().then((z) => setZones(z.zones)).catch(() => {});
  }, [me, allowed, load]);

  const open = (r: NotificationRoute | null) => {
    setError(null);
    setEditing(r);
    setDraft(
      r === null
        ? blank
        : {
            name: r.name,
            minPriority: r.minPriority,
            zoneId: r.zoneId === null ? '' : String(r.zoneId),
            target: r.roleCode === null ? 'user' : 'role',
            roleCode: r.roleCode ?? 'operator',
            username: r.username ?? '',
            channel: r.channel,
            delayMin: String(r.delayS / 60),
            enabled: r.enabled,
            reason: '',
          },
    );
  };

  const save = async () => {
    setError(null);
    const body: Record<string, unknown> = {
      name: draft.name,
      minPriority: draft.minPriority,
      zoneId: draft.zoneId === '' ? null : Number(draft.zoneId),
      channel: draft.channel,
      delayS: Math.round(Number(draft.delayMin) * 60),
      enabled: draft.enabled,
      reason: draft.reason,
      ...(draft.target === 'role' ? { roleCode: draft.roleCode } : { username: draft.username }),
    };
    try {
      if (editing === null) await createRoute(body);
      else if (editing !== undefined) await updateRoute(editing.id, body);
      setEditing(undefined);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (me !== null && !allowed) {
    return (
      <Layout title="Notifications">
        <Alert severity="warning">You do not have permission to manage notifications.</Alert>
      </Layout>
    );
  }

  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [k]: e.target.value }));

  return (
    <Layout title="Notifications">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        Notifications go out over the site mail server and to IGPMS screens. They are extra information: they do not replace the alarm horn or the safety system.
      </Typography>
      {error !== null && editing === undefined && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      {log !== null && log.failedLastDay > 0 && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {log.failedLastDay} notifications could not be delivered in the last 24 hours. See the failed entries below.
        </Alert>
      )}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1 }}>
        <Typography variant="h6" component="h2">
          Routes
        </Typography>
        <Button variant="contained" size="small" onClick={() => open(null)}>
          Add a route
        </Button>
      </Box>
      <TableContainer component={Paper} sx={{ mb: 3 }}>
        <Table size="small" aria-label="Notification routes">
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell>Alarms</TableCell>
              <TableCell>Zone</TableCell>
              <TableCell>To</TableCell>
              <TableCell>By</TableCell>
              <TableCell>When</TableCell>
              <TableCell />
            </TableRow>
          </TableHead>
          <TableBody>
            {routes.map((r) => (
              <TableRow key={r.id} sx={{ opacity: r.enabled ? 1 : 0.55 }}>
                <TableCell>
                  {r.name}
                  {!r.enabled && ' (off)'}
                </TableCell>
                <TableCell>{r.minPriority} and above</TableCell>
                <TableCell>{r.zoneCode ?? 'all'}</TableCell>
                <TableCell>{r.roleCode !== null ? `everyone with role ${roles.find((x) => x.code === r.roleCode)?.name ?? r.roleCode}` : r.username}</TableCell>
                <TableCell>{r.channel === 'mail' ? 'mail' : 'screen'}</TableCell>
                <TableCell>{r.delayS === 0 ? 'when raised' : `not acknowledged after ${r.delayS / 60} min`}</TableCell>
                <TableCell>
                  <Button size="small" onClick={() => open(r)}>
                    Edit
                  </Button>
                </TableCell>
              </TableRow>
            ))}
            {routes.length === 0 && (
              <TableRow>
                <TableCell colSpan={7}>No routes yet: nobody is notified outside the control room.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1 }}>
        <Typography variant="h6" component="h2">
          Delivery record
        </Typography>
        <TextField
          select
          size="small"
          label="Show"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          // "all" is the empty value; without these the field looks blank.
          InputLabelProps={{ shrink: true }}
          SelectProps={{ displayEmpty: true }}
          sx={{ minWidth: 160 }}
        >
          <MenuItem value="">all</MenuItem>
          <MenuItem value="failed">failed</MenuItem>
          <MenuItem value="queued">waiting</MenuItem>
          <MenuItem value="sent">sent</MenuItem>
        </TextField>
        {log !== null && log.queued > 0 && <Chip label={`${log.queued} waiting`} color="warning" size="small" />}
      </Box>
      <TableContainer component={Paper}>
        <Table size="small" aria-label="Delivery record">
          <TableHead>
            <TableRow>
              <TableCell>Time</TableCell>
              <TableCell>Alarm</TableCell>
              <TableCell>To</TableCell>
              <TableCell>Subject</TableCell>
              <TableCell>Status</TableCell>
              <TableCell>Tries</TableCell>
              <TableCell>Problem</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {log?.notifications.map((n) => (
              <TableRow key={n.id}>
                <TableCell>{new Date(n.ts).toLocaleString()}</TableCell>
                <TableCell>{n.alarmId ?? '-'}</TableCell>
                <TableCell>
                  {n.recipient} ({n.channel === 'mail' ? 'mail' : 'screen'})
                </TableCell>
                <TableCell>{n.subject}</TableCell>
                <TableCell>
                  <Chip size="small" label={n.status === 'queued' ? 'waiting' : n.status} color={STATUS_COLOR[n.status] ?? 'default'} />
                </TableCell>
                <TableCell>{n.attempts}</TableCell>
                <TableCell>{n.lastError ?? ''}</TableCell>
              </TableRow>
            ))}
            {log !== null && log.notifications.length === 0 && (
              <TableRow>
                <TableCell colSpan={7}>No notifications{filter === '' ? '' : ` with status ${filter === 'queued' ? 'waiting' : filter}`}.</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={editing !== undefined} onClose={() => setEditing(undefined)} maxWidth="sm" fullWidth>
        <DialogTitle>{editing === null ? 'Add a notification route' : 'Edit notification route'}</DialogTitle>
        <DialogContent>
          <TextField fullWidth size="small" margin="dense" label="Name" value={draft.name} onChange={set('name')} />
          <TextField select fullWidth size="small" margin="dense" label="Alarms of priority" value={draft.minPriority} onChange={set('minPriority')}>
            {PRIORITIES.map((p) => (
              <MenuItem key={p} value={p}>
                {p} and above
              </MenuItem>
            ))}
          </TextField>
          <TextField select fullWidth size="small" margin="dense" label="Zone" value={draft.zoneId} onChange={set('zoneId')}>
            <MenuItem value="">All zones</MenuItem>
            {zones.map((z) => (
              <MenuItem key={z.id} value={String(z.id)}>
                {z.code} {z.name}
              </MenuItem>
            ))}
          </TextField>
          <TextField select fullWidth size="small" margin="dense" label="Send to" value={draft.target} onChange={set('target')}>
            <MenuItem value="role">Everyone with a role</MenuItem>
            <MenuItem value="user">One user</MenuItem>
          </TextField>
          {draft.target === 'role' ? (
            <TextField select fullWidth size="small" margin="dense" label="Role" value={draft.roleCode} onChange={set('roleCode')}>
              {roles.map((r) => (
                <MenuItem key={r.code} value={r.code}>
                  {r.name}
                </MenuItem>
              ))}
            </TextField>
          ) : (
            <TextField fullWidth size="small" margin="dense" label="Username" value={draft.username} onChange={set('username')} />
          )}
          <TextField select fullWidth size="small" margin="dense" label="By" value={draft.channel} onChange={set('channel')}>
            <MenuItem value="mail">Mail</MenuItem>
            <MenuItem value="push">IGPMS screen (when logged in)</MenuItem>
          </TextField>
          <TextField
            fullWidth
            size="small"
            margin="dense"
            label="Wait (minutes)"
            value={draft.delayMin}
            onChange={set('delayMin')}
            inputProps={{ inputMode: 'decimal' }}
            helperText="0 sends when the alarm is raised. More than 0 is an escalation: sent only if the alarm is still not acknowledged."
          />
          <FormControlLabel control={<Switch checked={draft.enabled} onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))} />} label="On" />
          <TextField fullWidth required size="small" margin="dense" label="Reason" value={draft.reason} onChange={set('reason')} helperText="Kept in the audit record." />
          {error !== null && (
            <Alert severity="error" sx={{ mt: 1 }}>
              {error}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditing(undefined)}>Cancel</Button>
          <Button variant="contained" onClick={() => void save()} disabled={draft.reason.trim().length < 5 || draft.name.trim() === ''}>
            Save
          </Button>
        </DialogActions>
      </Dialog>
    </Layout>
  );
}
