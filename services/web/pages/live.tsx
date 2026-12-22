import { Alert, Box, Card, CardContent, Chip, MenuItem, TextField, Typography } from '@mui/material';
import { AppLink } from '../components/AppLink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { getLatest, getZones, type ChannelLatest, type Zone } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatAge, formatReading, QUALITY_LABEL, type QualityName } from '../lib/display';
import { LiveConnection } from '../lib/live';

interface Sample {
  channelId: number;
  ts: string;
  value: number | null;
  quality: QualityName;
  flags: number;
}

const QUALITY_COLOR: Record<QualityName, 'success' | 'warning' | 'error' | 'default' | 'info'> = {
  GOOD: 'success',
  UNCERTAIN: 'warning',
  BAD: 'error',
  INHIBITED: 'info',
  STALE: 'warning',
  COMM_LOST: 'error',
};

/** Merges a live sample; a GOOD sample also becomes the last good value. */
function merge(c: ChannelLatest, s: Sample): ChannelLatest {
  if (c.ts !== null && s.ts < c.ts) return c;
  return {
    ...c,
    ts: s.ts,
    value: s.value,
    quality: s.quality,
    flags: s.flags,
    ...(s.quality === 'GOOD' && { lastGoodValue: s.value, lastGoodTs: s.ts }),
  };
}

export default function LivePage() {
  const { me } = useAuth();
  const [zones, setZones] = useState<Zone[]>([]);
  const [zoneId, setZoneId] = useState<number | 'all'>('all');
  const [channels, setChannels] = useState<Map<number, ChannelLatest>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (me === null) return;
    getZones()
      .then((r) => setZones(r.zones))
      .catch((e: Error) => setError(e.message));
  }, [me]);

  const load = useCallback(async () => {
    const r = await getLatest(zoneId === 'all' ? undefined : zoneId);
    setChannels(new Map(r.channels.map((c) => [c.channelId, c])));
    setError(null);
  }, [zoneId]);

  // Live updates for the zone shown. Reload from REST after every (re)connect (SDD 7.4).
  useEffect(() => {
    if (me === null) return;
    const conn = new LiveConnection([zoneId === 'all' ? 'telemetry' : `zone:${zoneId}`], {
      onOpen: () => void load().catch((e: Error) => setError(e.message)),
      onMessage: (m) => {
        if (m.type !== 'telemetry.updated') return;
        const samples = m.samples as Sample[];
        setChannels((cur) => {
          const next = new Map(cur);
          for (const s of samples) {
            const c = next.get(s.channelId);
            if (c !== undefined) next.set(s.channelId, merge(c, s));
          }
          return next;
        });
      },
    });
    return () => conn.close();
  }, [me, zoneId, load]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const zoneName = useMemo(() => new Map(zones.map((z) => [z.id, `${z.code} ${z.name}`])), [zones]);
  const list = [...channels.values()].sort((a, b) => a.tag.localeCompare(b.tag));

  return (
    <Layout title="Live values">
      <Box sx={{ display: 'flex', gap: 2, mb: 2, alignItems: 'center', flexWrap: 'wrap' }}>
        <TextField select size="small" label="Zone" value={zoneId} onChange={(e) => setZoneId(e.target.value === 'all' ? 'all' : Number(e.target.value))} sx={{ minWidth: 260 }}>
          <MenuItem value="all">All zones</MenuItem>
          {zones.map((z) => (
            <MenuItem key={z.id} value={z.id}>
              {z.code} {z.name}
            </MenuItem>
          ))}
        </TextField>
        <Typography variant="body2" color="text.secondary">
          A plain number means a good reading. Any other state shows its label and the last good value.
        </Typography>
      </Box>
      {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {list.length === 0 && error === null && <Alert severity="info">No channels in this view.</Alert>}
      <Box sx={{ display: 'grid', gap: 1.5, gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))' }}>
        {list.map((c) => {
          const r = formatReading(c, now);
          const age = c.ts === null ? null : formatAge(now - Date.parse(c.ts));
          return (
            <Card key={c.channelId} variant="outlined" sx={{ borderLeft: 6, borderLeftColor: r.good ? 'success.main' : 'error.main' }}>
              <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
                <Typography variant="caption" sx={{ fontFamily: 'monospace', display: 'block' }}>
                  <AppLink href={`/channel/?id=${c.channelId}`}>{c.tag}</AppLink>
                </Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  {c.gas ?? ''} {zoneName.get(c.zoneId) ?? ''}
                </Typography>
                <Typography variant="h5" component="p" sx={{ my: 0.5, fontWeight: r.good ? 600 : 400 }}>
                  {r.text}
                </Typography>
                {r.detail !== undefined && (
                  <Typography variant="body2" color="text.secondary">
                    {r.detail}
                  </Typography>
                )}
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', mt: 0.5 }}>
                  <Chip size="small" label={QUALITY_LABEL[c.quality] ?? c.quality} color={QUALITY_COLOR[c.quality] ?? 'default'} variant={c.quality === 'GOOD' ? 'outlined' : 'filled'} />
                  {age !== null && (
                    <Typography variant="caption" color="text.secondary">
                      {age} ago
                    </Typography>
                  )}
                </Box>
              </CardContent>
            </Card>
          );
        })}
      </Box>
    </Layout>
  );
}
