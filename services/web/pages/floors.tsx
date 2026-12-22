import { Alert, Box, MenuItem, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography } from '@mui/material';
import { useRouter } from 'next/router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { FloorMap, type ZoneState } from '../components/FloorMap';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { getFloor, getFloors, getLatest, type ChannelLatest, type Floor, type FloorDetail } from '../lib/api';
import { useAlarms } from '../lib/alarms';
import { useAuth } from '../lib/auth';
import { PRIORITY_STYLE, zoneStatus } from '../lib/display';
import { LiveConnection } from '../lib/live';
import { deviceMarker, type DeviceMarker } from '../lib/plan';

interface Sample {
  channelId: number;
  ts: string;
  value: number | null;
  quality: ChannelLatest['quality'];
  flags: number;
}

const RANK = { alarm: 0, fault: 1, none: 2, good: 3 } as const;
const floorLabel = (f: Floor) => `${f.facilityCode} · ${f.buildingName} · ${f.name}`;

/** Zone view (SDD 12.1, 12.3): floor plan with live detector values and zone states. */
export default function FloorsPage() {
  const router = useRouter();
  const { me } = useAuth();
  const { rows } = useAlarms();
  const [floors, setFloors] = useState<Floor[] | null>(null);
  const [floorId, setFloorId] = useState<number | null>(null);
  const [detail, setDetail] = useState<FloorDetail | null>(null);
  const [latest, setLatest] = useState<Map<number, ChannelLatest>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (me === null || !router.isReady) return;
    getFloors()
      .then((r) => {
        setFloors(r.floors);
        const asked = Number(router.query.floor);
        const pick = r.floors.find((f) => f.id === asked) ?? r.floors[0];
        if (pick !== undefined) setFloorId(pick.id);
      })
      .catch((e: Error) => setError(e.message));
  }, [me, router.isReady, router.query.floor]);

  useEffect(() => {
    if (floorId === null) return;
    setDetail(null);
    getFloor(floorId)
      .then(setDetail)
      .catch((e: Error) => setError(e.message));
  }, [floorId]);

  const loadLatest = useCallback(async () => {
    const r = await getLatest();
    setLatest(new Map(r.channels.map((c) => [c.channelId, c])));
  }, []);

  // Live values for the zones on this floor; reload from REST after every (re)connect.
  const zoneKey = detail?.zones.map((z) => z.id).join(',') ?? '';
  useEffect(() => {
    if (zoneKey === '') return;
    const conn = new LiveConnection(
      zoneKey.split(',').map((id) => `zone:${id}`),
      {
        onOpen: () => void loadLatest().catch((e: Error) => setError(e.message)),
        onMessage: (m) => {
          if (m.type !== 'telemetry.updated') return;
          setLatest((cur) => {
            const next = new Map(cur);
            for (const s of m.samples as Sample[]) {
              const c = next.get(s.channelId);
              if (c === undefined || (c.ts !== null && s.ts < c.ts)) continue;
              next.set(s.channelId, { ...c, ts: s.ts, value: s.value, quality: s.quality, flags: s.flags, ...(s.quality === 'GOOD' && { lastGoodValue: s.value, lastGoodTs: s.ts }) });
            }
            return next;
          });
        },
      },
    );
    return () => conn.close();
  }, [zoneKey, loadLatest]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const alarms = useMemo(() => [...rows.values()], [rows]);
  const markers = useMemo(() => {
    const m = new Map<number, DeviceMarker>();
    for (const d of detail?.devices ?? []) m.set(d.id, deviceMarker(d.channels, latest, alarms, now));
    return m;
  }, [detail, latest, alarms, now]);
  const zoneStates = useMemo(() => {
    const m = new Map<number, ZoneState>();
    for (const z of detail?.zones ?? []) {
      const qualities = [...latest.values()].filter((c) => c.zoneId === z.id).map((c) => c.quality);
      m.set(z.id, zoneStatus(qualities, alarms.filter((a) => a.zoneId === z.id).length));
    }
    return m;
  }, [detail, latest, alarms]);

  const openChannel = useCallback((id: number) => void router.push(`/channel/?id=${id}`), [router]);
  const zoneCode = new Map(detail?.zones.map((z) => [z.id, z.code]) ?? []);
  const list = [...(detail?.devices ?? [])].sort((a, b) => {
    const ma = markers.get(a.id);
    const mb = markers.get(b.id);
    return RANK[ma?.kind ?? 'none'] - RANK[mb?.kind ?? 'none'] || a.tag.localeCompare(b.tag);
  });
  const unplaced = (detail?.devices ?? []).filter((d) => d.x === null || d.y === null).length;
  const unoutlined = (detail?.zones ?? []).filter((z) => z.points === null).length;

  return (
    <Layout title="Floor plans">
      {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {floors !== null && floors.length === 0 && <Alert severity="info">No floors are set up, or none has a zone you can see.</Alert>}
      {floors !== null && floors.length > 0 && (
        <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
          <TextField
            select
            size="small"
            label="Floor"
            value={floorId ?? ''}
            onChange={(e) => {
              const id = Number(e.target.value);
              setFloorId(id);
              void router.replace({ pathname: '/floors/', query: { floor: id } }, undefined, { shallow: true });
            }}
            sx={{ minWidth: 320 }}
          >
            {floors.map((f) => (
              <MenuItem key={f.id} value={f.id}>
                {floorLabel(f)}
              </MenuItem>
            ))}
          </TextField>
          <Typography variant="body2" color="text.secondary">
            Select a detector to open its trend.
          </Typography>
        </Box>
      )}
      {detail !== null && (
        <>
          {detail.floor.plan === null && <Alert severity="info" sx={{ mb: 1 }}>This floor has no plan image yet. Zone outlines and detectors are drawn on a blank background.</Alert>}
          {(unplaced > 0 || unoutlined > 0) && (
            <Alert severity="info" sx={{ mb: 1 }}>
              {[unplaced > 0 && `${unplaced} detector${unplaced === 1 ? ' has' : 's have'} no position on the plan`, unoutlined > 0 && `${unoutlined} zone${unoutlined === 1 ? ' has' : 's have'} no outline`]
                .filter(Boolean)
                .join('; ')}
              . They are listed in the table below.
            </Alert>
          )}
          <FloorMap detail={detail} markers={markers} zoneStates={zoneStates} onOpenChannel={openChannel} />
          <TableContainer component={Paper} sx={{ mt: 2 }}>
            <Table size="small" aria-label="Detectors on this floor">
              <TableHead>
                <TableRow>
                  <TableCell>Detector</TableCell>
                  <TableCell>Zone</TableCell>
                  <TableCell>Reading</TableCell>
                  <TableCell>State</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {list.map((d) => {
                  const mk = markers.get(d.id);
                  return (
                    <TableRow
                      key={d.id}
                      hover={mk?.channelId !== undefined}
                      tabIndex={mk?.channelId === undefined ? -1 : 0}
                      onClick={() => mk?.channelId !== undefined && openChannel(mk.channelId)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && mk?.channelId !== undefined) openChannel(mk.channelId);
                      }}
                      sx={{ cursor: mk?.channelId === undefined ? 'default' : 'pointer' }}
                    >
                      <TableCell sx={{ fontFamily: 'monospace' }}>{d.tag}</TableCell>
                      <TableCell>{zoneCode.get(d.zoneId) ?? '-'}</TableCell>
                      <TableCell>{mk?.text ?? '-'}</TableCell>
                      <TableCell>
                        {mk?.kind === 'alarm' && mk.priority !== undefined ? (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <PriorityIcon priority={mk.priority} />
                            {PRIORITY_STYLE[mk.priority].label} alarm{mk.unacked ? ', not acknowledged' : ''}
                          </Box>
                        ) : mk?.kind === 'fault' ? (
                          'Reading not good'
                        ) : mk?.kind === 'good' ? (
                          'Normal'
                        ) : (
                          'No reading'
                        )}
                        {(d.x === null || d.y === null) && ' (not on the plan)'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}
    </Layout>
  );
}
