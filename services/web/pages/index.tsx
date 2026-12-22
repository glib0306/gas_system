import { Alert, Box, Card, CardContent, Chip, Typography } from '@mui/material';
import { AppLink } from '../components/AppLink';
import { useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { getLatest, getZones, type ChannelLatest, type Zone } from '../lib/api';
import { useAlarms } from '../lib/alarms';
import { useAuth } from '../lib/auth';
import { api } from '../lib/api';
import { reloadOnEvents } from '../lib/live';
import { isUnacked, PRIORITY_STYLE, QUALITY_LABEL, zoneStatus, type Priority, type QualityName } from '../lib/display';

const STATUS_STYLE = {
  clear: { label: 'Clear', color: 'success' },
  alarm: { label: 'Alarm', color: 'error' },
  degraded: { label: 'Not all readings good', color: 'warning' },
  empty: { label: 'No channels', color: 'default' },
} as const;

/** Main dashboard (SDD 12.1): alarm counts, reading quality counts and zone states. */
export default function Dashboard() {
  const { me, can } = useAuth();
  const [services, setServices] = useState<{ service: string; instance: string | null; state: 'up' | 'down'; lastSeenAt: string }[] | null>(null);
  const { rows } = useAlarms();
  const [zones, setZones] = useState<Zone[]>([]);
  const [channels, setChannels] = useState<ChannelLatest[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (me === null) return;
    const load = () =>
      Promise.all([getZones(), getLatest()])
        .then(([z, l]) => {
          setZones(z.zones);
          setChannels(l.channels);
          setError(null);
        })
        .catch((e: Error) => setError(e.message));
    void load();
    const t = setInterval(() => void load(), 5000);
    // Quality changes and lost gateway links show at once rather than at the next poll.
    const stop = reloadOnEvents(['sensors'], ['sensor.'], () => void load());
    return () => {
      stop();
      clearInterval(t);
    };
  }, [me]);

  const seesServices = can('system.admin', 'monitor.view');
  useEffect(() => {
    if (me === null || !seesServices) return undefined;
    const loadServices = () =>
      api<{ services: NonNullable<typeof services> }>('GET', '/system/services')
        .then((r) => setServices(r.services))
        .catch(() => setServices(null));
    return reloadOnEvents(['system'], ['system.'], () => void loadServices());
  }, [me, seesServices]);

  const alarms = [...rows.values()];
  const byPriority = (p: Priority) => alarms.filter((a) => a.priority === p);
  const qualityCounts = useMemo(() => {
    const m = new Map<QualityName, number>();
    for (const c of channels) m.set(c.quality, (m.get(c.quality) ?? 0) + 1);
    return m;
  }, [channels]);

  return (
    <Layout title="Dashboard">
      {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', mb: 3 }}>
        <Card>
          <CardContent>
            <Typography variant="h6" component="h2">
              Active alarms
            </Typography>
            {(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const).map((p) => {
              const all = byPriority(p);
              return (
                <Box key={p} sx={{ display: 'flex', alignItems: 'center', gap: 1, my: 0.5 }}>
                  <PriorityIcon priority={p} />
                  <Typography sx={{ flex: 1 }}>{PRIORITY_STYLE[p].label}</Typography>
                  <Typography sx={{ fontWeight: 700 }}>{all.length}</Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ width: 110, textAlign: 'right' }}>
                    {all.filter((a) => isUnacked(a.state)).length} not acknowledged
                  </Typography>
                </Box>
              );
            })}
            <AppLink href="/alarms/">Open the alarm list</AppLink>
          </CardContent>
        </Card>
        <Card>
          <CardContent>
            <Typography variant="h6" component="h2">
              Readings
            </Typography>
            {(['GOOD', 'UNCERTAIN', 'INHIBITED', 'BAD', 'STALE', 'COMM_LOST'] as const).map((q) => (
              <Box key={q} sx={{ display: 'flex', my: 0.5 }}>
                <Typography sx={{ flex: 1 }}>{QUALITY_LABEL[q]}</Typography>
                <Typography sx={{ fontWeight: q !== 'GOOD' && (qualityCounts.get(q) ?? 0) > 0 ? 700 : 400 }}>{qualityCounts.get(q) ?? 0}</Typography>
              </Box>
            ))}
            <AppLink href="/live/">Open live values</AppLink>
          </CardContent>
        </Card>
        {services !== null && (
          <Card>
            <CardContent>
              <Typography variant="h6" component="h2">
                Services
              </Typography>
              {services.length === 0 && <Typography color="text.secondary">No heartbeats received yet.</Typography>}
              {services.map((s) => (
                <Box key={s.service} sx={{ display: 'flex', alignItems: 'center', gap: 1, my: 0.5 }}>
                  <Typography sx={{ flex: 1 }}>{s.service}</Typography>
                  <Chip size="small" label={s.state === 'up' ? 'Running' : 'No heartbeat'} color={s.state === 'up' ? 'success' : 'error'} />
                </Box>
              ))}
            </CardContent>
          </Card>
        )}
      </Box>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
        Zones
      </Typography>
      <Box sx={{ display: 'grid', gap: 1, gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))' }}>
        {zones.map((z) => {
          const zc = channels.filter((c) => c.zoneId === z.id);
          const st = STATUS_STYLE[zoneStatus(zc.map((c) => c.quality), alarms.filter((a) => a.zoneId === z.id).length)];
          return (
            <Card key={z.id} variant="outlined">
              <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography sx={{ fontWeight: 600 }}>
                  {z.code} {z.name}
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  {z.facilityName} · {zc.length} channels
                </Typography>
                <Chip size="small" label={st.label} color={st.color} sx={{ mt: 0.5 }} />
              </CardContent>
            </Card>
          );
        })}
      </Box>
    </Layout>
  );
}
