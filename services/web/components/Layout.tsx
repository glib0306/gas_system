import { Alert, AlertTitle, AppBar, Badge, Box, Button, Chip, Menu, MenuItem, Stack, Toolbar, Typography } from '@mui/material';
import { AppLink } from './AppLink';
import { useRouter } from 'next/router';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAlarms } from '../lib/alarms';
import { useAuth } from '../lib/auth';
import { isUnacked } from '../lib/display';
import { initSound, soundBlocked, subscribeSound } from '../lib/sound';

const NAV: { href: string; label: string; perms: string[] }[] = [
  { href: '/', label: 'Dashboard', perms: ['monitor.view', 'monitor.view_own'] },
  { href: '/alarms/', label: 'Alarms', perms: ['alarm.view', 'alarm.view_own'] },
  { href: '/history/', label: 'Alarm history', perms: ['alarm.view', 'alarm.view_own'] },
  { href: '/floors/', label: 'Floor plans', perms: ['monitor.view', 'monitor.view_own'] },
  { href: '/live/', label: 'Live values', perms: ['monitor.view', 'monitor.view_own'] },
  { href: '/emergency/', label: 'Emergency', perms: ['incident.manage', 'leak.confirm', 'alarm.view', 'monitor.view'] },
  { href: '/plant/', label: 'Safety and ventilation', perms: ['monitor.view'] },
  { href: '/maintenance/', label: 'Maintenance', perms: ['maintenance.manage', 'device.manage'] },
  { href: '/people/', label: 'People', perms: ['personnel.manage', 'exposure.view', 'exposure.view_own'] },
  { href: '/reports/', label: 'Reports', perms: ['report.view'] },
  { href: '/ai/', label: 'AI advisory', perms: ['ai.view'] },
];

/** Set-up screens, in one menu so the bar stays short. */
const ADMIN: { href: string; label: string; perms: string[] }[] = [
  { href: '/rules/', label: 'Alarm rules', perms: ['alarm.view', 'alarm.configure', 'change.approve'] },
  { href: '/approvals/', label: 'Approvals', perms: ['change.request', 'change.approve', 'alarm.configure'] },
  { href: '/setup/', label: 'Site setup', perms: ['facility.manage', 'device.manage'] },
  { href: '/notifications/', label: 'Notifications', perms: ['system.admin', 'alarm.configure'] },
  { href: '/users/', label: 'Users', perms: ['user.manage'] },
  { href: '/system/', label: 'Roles and system', perms: ['role.manage', 'system.admin'] },
  { href: '/audit/', label: 'Audit', perms: ['audit.view'] },
];

/** Page frame: navigation, unacknowledged alarm count, live link state and the horn silence button. */
export function Layout({ title, children }: { title: string; children: ReactNode }) {
  const { me, loading, can, logout } = useAuth();
  const { rows, link, silence, silenced, notices, dismissNotice } = useAlarms();
  const [adminAnchor, setAdminAnchor] = useState<HTMLElement | null>(null);
  const router = useRouter();

  useEffect(() => {
    if (!loading && me === null) void router.replace({ pathname: '/login', query: { next: router.asPath } });
  }, [loading, me, router]);

  useEffect(() => {
    document.title = `${title} - IGPMS`;
  }, [title]);

  useEffect(() => initSound(), []);
  const muted = useSyncExternalStore(subscribeSound, soundBlocked, () => false);

  if (me === null) return null;
  const unacked = [...rows.values()].filter((r) => isUnacked(r.state)).length;
  const hornOn = [...rows.values()].some((r) => isUnacked(r.state) && (r.priority === 'CRITICAL' || r.priority === 'HIGH'));

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default' }}>
      <AppBar position="sticky" color="default" elevation={1}>
        <Toolbar sx={{ gap: 1, flexWrap: 'wrap' }}>
          <Typography variant="h6" component="span" sx={{ mr: 2, fontWeight: 700 }}>
            IGPMS
          </Typography>
          {NAV.filter((n) => can(...n.perms)).map((n) => (
            <Button key={n.href} component={AppLink} href={n.href} color={router.pathname === n.href.replace(/\/$/, '') || router.pathname === n.href ? 'primary' : 'inherit'}>
              {n.href === '/alarms/' ? (
                <Badge badgeContent={unacked} color="error" max={999}>
                  {n.label}
                </Badge>
              ) : (
                n.label
              )}
            </Button>
          ))}
          {ADMIN.some((n) => can(...n.perms)) && (
            <>
              <Button
                color={ADMIN.some((n) => router.pathname === n.href.replace(/\/$/, '')) ? 'primary' : 'inherit'}
                aria-haspopup="menu"
                aria-expanded={adminAnchor !== null}
                onClick={(e) => setAdminAnchor(e.currentTarget)}
              >
                Admin
              </Button>
              <Menu anchorEl={adminAnchor} open={adminAnchor !== null} onClose={() => setAdminAnchor(null)}>
                {ADMIN.filter((n) => can(...n.perms)).map((n) => (
                  <MenuItem key={n.href} component={AppLink} href={n.href} onClick={() => setAdminAnchor(null)}>
                    {n.label}
                  </MenuItem>
                ))}
              </Menu>
            </>
          )}
          <Box sx={{ flex: 1 }} />
          {hornOn && (
            <Button variant="outlined" color="warning" onClick={silence} disabled={silenced} aria-keyshortcuts="s">
              {silenced ? 'Silenced' : 'Silence horn'}
            </Button>
          )}
          <Chip
            size="small"
            label={link === 'open' ? 'Live' : link === 'connecting' ? 'Connecting' : 'Live link lost'}
            color={link === 'open' ? 'success' : 'error'}
            variant={link === 'open' ? 'outlined' : 'filled'}
          />
          <Typography variant="body2" sx={{ mx: 1 }}>
            {me.user.displayName}
          </Typography>
          <Button onClick={() => void logout()}>Log out</Button>
        </Toolbar>
      </AppBar>
      {muted && (
        <Box
          role="alert"
          sx={{ bgcolor: hornOn ? 'error.main' : 'warning.light', color: hornOn ? 'error.contrastText' : 'text.primary', px: 2, py: 1, cursor: 'pointer', fontWeight: hornOn ? 700 : 400 }}
        >
          {hornOn
            ? 'Alarm sound is off: the browser blocks sound until you click or press a key on this page. Click here to turn it on.'
            : 'Alarm sound is not on yet. The browser needs one click or key press on this page first. Click here to turn it on.'}
        </Box>
      )}
      {link === 'closed' && (
        <Box role="alert" sx={{ bgcolor: 'error.main', color: 'error.contrastText', px: 2, py: 1 }}>
          The live connection to the server is lost. Alarms and values on this screen may be out of date. Reconnecting.
        </Box>
      )}
      {notices.length > 0 && (
        <Stack spacing={1} sx={{ position: 'fixed', right: 16, bottom: 16, zIndex: 1400, maxWidth: 420 }} aria-live="polite">
          {notices.map((n) => (
            <Alert key={n.id} severity="info" variant="filled" onClose={() => dismissNotice(n.id)} sx={{ whiteSpace: 'pre-line' }}>
              <AlertTitle>{n.subject}</AlertTitle>
              {n.incidentId != null && (
                <AppLink href="/emergency/" style={{ color: 'inherit' }}>
                  Open the Emergency screen
                </AppLink>
              )}
              {n.alarmId !== null && (
                <AppLink href="/alarms/" style={{ color: 'inherit' }}>
                  Open the alarm list
                </AppLink>
              )}
            </Alert>
          ))}
        </Stack>
      )}
      <Box component="main" sx={{ p: 2, maxWidth: 1600, mx: 'auto' }}>
        {(me.permissionsNeedingMfa?.length ?? 0) > 0 && (
          <Alert severity="warning" sx={{ mb: 2 }} data-testid="mfa-needed">
            Your roles include administration or change approval, which work only after a login with MFA. Those parts of the system are hidden until an
            administrator turns on MFA for your account and you link an authenticator.
          </Alert>
        )}
        <Typography variant="h5" component="h1" sx={{ mb: 2 }}>
          {title}
        </Typography>
        {children}
      </Box>
    </Box>
  );
}
