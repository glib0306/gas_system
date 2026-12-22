import { Alert, Chip, Paper, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { reloadOnEvents } from '../lib/live';
import { useAuth } from '../lib/auth';
import { formatNumber } from '../lib/display';
import { SAFETY_STATUS, VENT_STATUS, getSafetySystems, getVentilation, type SafetySystem, type Ventilation, type VentPoint } from '../lib/plant';

const point = (p: VentPoint | null) => {
  if (p === null) return 'Not connected';
  if (p.value === null) return p.quality;
  return `${formatNumber(p.value)}${p.unit === null || p.unit === 'state' ? '' : ` ${p.unit}`}${p.quality === 'GOOD' ? '' : ` (${p.quality})`}`;
};

/** Fan run and fault inputs are on/off signals: show Yes or No, not 1.00 or 0.00. */
const onOff = (p: VentPoint | null) => {
  if (p === null) return 'Not connected';
  if (p.value === null) return p.quality;
  return `${p.value !== 0 ? 'Yes' : 'No'}${p.quality === 'GOOD' ? '' : ` (${p.quality})`}`;
};

/** Safety systems and ventilation (SRS Modules 07 and 08). Read only: IGPMS shows these and controls neither. */
export default function PlantPage() {
  const { me, can } = useAuth();
  const [safety, setSafety] = useState<SafetySystem[]>([]);
  const [vent, setVent] = useState<Ventilation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const allowed = can('monitor.view');

  useEffect(() => {
    if (me === null || !allowed) return;
    const load = () => {
      getSafetySystems()
        .then((r) => setSafety(r.safetySystems))
        .catch((e: Error) => setError(e.message));
      getVentilation()
        .then((r) => setVent(r.ventilation))
        .catch((e: Error) => setError(e.message));
    };
    // Status changes arrive on the plant channel; the slow poll keeps value ages current.
    const stop = reloadOnEvents(['plant'], ['ventilation.', 'safety_system.'], load);
    const t = setInterval(load, 30_000);
    return () => {
      stop();
      clearInterval(t);
    };
  }, [me, allowed]);

  if (me === null) return null;
  return (
    <Layout title="Safety and ventilation">
      {!allowed ? (
        <Alert severity="info">Your role does not include this screen.</Alert>
      ) : (
        <>
          <Alert severity="info" sx={{ mb: 2 }}>
            Read only. IGPMS does not write to the safety controller or start and stop fans. Updates when a status changes.
          </Alert>
          {error !== null && (
            <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
              {error}
            </Alert>
          )}
          <Paper sx={{ p: 2, mb: 2 }}>
            <Typography variant="h6" component="h2" gutterBottom>
              Safety systems
            </Typography>
            <Table size="small" aria-label="Safety systems">
              <TableHead>
                <TableRow>
                  <TableCell>Tag</TableCell>
                  <TableCell>Name</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Last report</TableCell>
                  <TableCell>Devices, channels</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {safety.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>{s.tag}</TableCell>
                    <TableCell>
                      {s.name} {s.vendor ?? ''} {s.model ?? ''} ({s.protocol === 'opcua' ? 'OPC UA' : 'Modbus TCP'})
                    </TableCell>
                    <TableCell>
                      <Chip size="small" label={SAFETY_STATUS[s.status] ?? s.status} color={s.status === 'healthy' && !s.stale ? 'success' : 'error'} variant="outlined" />
                      {s.stale && <Chip size="small" label="No recent report from the poller" color="error" sx={{ ml: 1 }} />}
                    </TableCell>
                    <TableCell>{s.lastSeenAt === null ? 'Never' : new Date(s.lastSeenAt).toLocaleString()}</TableCell>
                    <TableCell>
                      {s.devices}, {s.channels}
                    </TableCell>
                  </TableRow>
                ))}
                {safety.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5}>No safety systems are configured.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Paper>
          <Paper sx={{ p: 2 }}>
            <Typography variant="h6" component="h2" gutterBottom>
              Ventilation
            </Typography>
            <Table size="small" aria-label="Ventilation">
              <TableHead>
                <TableRow>
                  <TableCell>Tag</TableCell>
                  <TableCell>Zone</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Fan running</TableCell>
                  <TableCell>Fan fault</TableCell>
                  <TableCell>Airflow (design)</TableCell>
                  <TableCell>Pressure difference</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {vent.map((v) => (
                  <TableRow key={v.id}>
                    <TableCell>
                      {v.tag} {v.name}
                    </TableCell>
                    <TableCell>
                      {v.zone.code} {v.zone.name}
                    </TableCell>
                    <TableCell>
                      <Chip size="small" label={VENT_STATUS[v.status].label} color={VENT_STATUS[v.status].color} variant="outlined" />
                    </TableCell>
                    <TableCell>{onOff(v.run)}</TableCell>
                    <TableCell>{onOff(v.fault)}</TableCell>
                    <TableCell>
                      {point(v.airflow)}
                      {v.designAirflow !== null && ` (${formatNumber(v.designAirflow)} ${v.designAirflowUnit ?? ''})`}
                    </TableCell>
                    <TableCell>{point(v.dp)}</TableCell>
                  </TableRow>
                ))}
                {vent.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7}>No ventilation systems are configured.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Paper>
        </>
      )}
    </Layout>
  );
}
