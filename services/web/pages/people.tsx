import { Alert, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Paper, Stack, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, TextField, Typography } from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { useAuth } from '../lib/auth';
import {
  addLimit,
  addTraining,
  calculateExposure,
  coverageText,
  getExposure,
  getLimits,
  getWorker,
  getWorkers,
  saveWorker,
  type ExposureLimit,
  type ExposureResult,
  type Training,
  type Worker,
} from '../lib/personnel';
import { listResource, RESOURCES, type SiteRow } from '../lib/sites';

type Kind = 'worker' | 'training' | 'limit' | null;

/** Workers, training and exposure (SRS FR-013). Badge numbers and account links are shown only to personnel managers. */
export default function PeoplePage() {
  const { me, can } = useAuth();
  const manage = can('personnel.manage');
  const seeWorkers = can('personnel.manage', 'exposure.view', 'incident.manage');
  const seeExposure = can('exposure.view', 'exposure.view_own');
  const [tab, setTab] = useState(0);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [selected, setSelected] = useState<(Worker & { training: Training[] }) | null>(null);
  const [results, setResults] = useState<ExposureResult[]>([]);
  const [limits, setLimits] = useState<ExposureLimit[]>([]);
  const [facilities, setFacilities] = useState<SiteRow[]>([]);
  const [dialog, setDialog] = useState<Kind>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [calc, setCalc] = useState({ date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), limitSource: '' });
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    const fail = (e: Error) => setError(e.message);
    if (seeWorkers) getWorkers('all').then((r) => setWorkers(r.workers)).catch(fail);
    if (seeExposure) {
      getExposure().then((r) => setResults(r.results)).catch(fail);
      getLimits()
        .then((r) => {
          setLimits(r.exposureLimits);
          setCalc((c) => (c.limitSource === '' && r.exposureLimits[0] !== undefined ? { ...c, limitSource: r.exposureLimits[0].source } : c));
        })
        .catch(() => {});
    }
  }, [seeWorkers, seeExposure]);
  useEffect(() => {
    if (me === null) return;
    load();
    if (manage) listResource(RESOURCES[0] as (typeof RESOURCES)[number]).then(setFacilities).catch(() => {});
  }, [me, manage, load]);

  const open = (kind: Kind, initial: Record<string, string>) => {
    setDialogError(null);
    setForm(initial);
    setDialog(kind);
  };
  const f = (key: string, label: string, opts: { select?: [string, string][]; type?: string } = {}) => (
    <TextField
      key={key}
      label={label}
      type={opts.type}
      InputLabelProps={opts.type === 'date' ? { shrink: true } : undefined}
      value={form[key] ?? ''}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      select={opts.select !== undefined}
    >
      {opts.select?.map(([v, l]) => (
        <MenuItem key={v} value={v}>
          {l}
        </MenuItem>
      ))}
    </TextField>
  );
  const save = () => {
    const done = () => {
      setDialog(null);
      load();
      if (selected !== null) getWorker(selected.id).then(setSelected).catch(() => {});
    };
    const fail = (e: Error) => setDialogError(e.message);
    if (dialog === 'worker') {
      const body: Record<string, unknown> = { employeeNo: form.employeeNo, fullName: form.fullName, facilityId: Number(form.facilityId), status: form.status, badgeId: form.badgeId ?? '' };
      if (form.userId) body.userId = Number(form.userId);
      const id = form.id ? Number(form.id) : null;
      if (id !== null) delete body.employeeNo;
      saveWorker(id, body).then(done).catch(fail);
    } else if (dialog === 'training' && selected !== null) {
      addTraining(selected.id, { course: form.course, completedOn: form.completedOn, ...(form.expiresOn ? { expiresOn: form.expiresOn } : {}) })
        .then(done)
        .catch(fail);
    } else if (dialog === 'limit') {
      addLimit({ gasCode: form.gasCode, limitType: form.limitType, value: Number(form.value), unit: form.unit, source: form.source, sourceVersion: form.sourceVersion, jurisdiction: form.jurisdiction })
        .then(done)
        .catch(fail);
    }
  };

  if (me === null) return null;
  if (!seeWorkers && !seeExposure) {
    return (
      <Layout title="People and exposure">
        <Alert severity="info">Your role does not include personnel records.</Alert>
      </Layout>
    );
  }
  const tabs = [...(seeWorkers ? ['Workers'] : []), ...(seeExposure ? [can('exposure.view') ? 'Exposure' : 'My exposure'] : [])];
  const current = tabs[tab] ?? tabs[0];
  return (
    <Layout title="People and exposure">
      {notice !== null && (
        <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {error !== null && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Tabs value={Math.min(tab, tabs.length - 1)} onChange={(_e, v: number) => setTab(v)} sx={{ mb: 2 }}>
        {tabs.map((t) => (
          <Tab key={t} label={t} />
        ))}
      </Tabs>
      {current === 'Workers' && (
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <Paper sx={{ p: 2, flex: 2 }}>
            {manage && (
              <Button variant="contained" sx={{ mb: 1 }} onClick={() => open('worker', { status: 'active', facilityId: String(facilities[0]?.id ?? '') })}>
                Add a worker
              </Button>
            )}
            <Table size="small" aria-label="Workers">
              <TableHead>
                <TableRow>
                  <TableCell>Name</TableCell>
                  <TableCell>Employee number</TableCell>
                  <TableCell>Facility</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Training</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {workers.map((w) => (
                  <TableRow key={w.id} hover selected={selected?.id === w.id} onClick={() => getWorker(w.id).then(setSelected).catch((e: Error) => setError(e.message))} sx={{ cursor: 'pointer' }}>
                    <TableCell>{w.fullName}</TableCell>
                    <TableCell>{w.employeeNo}</TableCell>
                    <TableCell>{w.facilityCode}</TableCell>
                    <TableCell>{w.status}</TableCell>
                    <TableCell>
                      {w.trainingExpired > 0 && <Chip size="small" color="error" label={`${w.trainingExpired} expired`} />}
                      {w.nextTrainingExpiry !== null && ` next expires ${w.nextTrainingExpiry}`}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Paper>
          {selected !== null && (
            <Paper sx={{ p: 2, flex: 1 }}>
              <Typography variant="h6" component="h2">
                {selected.fullName}
              </Typography>
              <Typography color="text.secondary">
                {selected.employeeNo}, {selected.facilityCode}
                {selected.badgeId !== undefined && `, badge ${selected.badgeId ?? 'none'}`}
              </Typography>
              {manage && (
                <Stack direction="row" spacing={1} sx={{ my: 1 }}>
                  <Button
                    size="small"
                    onClick={() =>
                      open('worker', {
                        id: String(selected.id),
                        employeeNo: selected.employeeNo,
                        fullName: selected.fullName,
                        facilityId: String(selected.facilityId),
                        status: selected.status,
                        badgeId: selected.badgeId ?? '',
                        userId: selected.userId === null || selected.userId === undefined ? '' : String(selected.userId),
                      })
                    }
                  >
                    Edit
                  </Button>
                  <Button size="small" onClick={() => open('training', { completedOn: new Date().toISOString().slice(0, 10) })}>
                    Add training
                  </Button>
                </Stack>
              )}
              {selected.training.map((t) => (
                <Typography key={t.id}>
                  {t.course}, {t.completedOn}
                  {t.expiresOn !== null && `, expires ${t.expiresOn}`} {t.expired && <Chip size="small" color="error" label="Expired" />}
                </Typography>
              ))}
              {selected.training.length === 0 && <Typography color="text.secondary">No training recorded.</Typography>}
            </Paper>
          )}
        </Stack>
      )}
      {current !== 'Workers' && (
        <>
          {can('exposure.view') && (
            <Paper sx={{ p: 2, mb: 2 }}>
              <Typography variant="h6" component="h2" gutterBottom>
                Calculate a day
              </Typography>
              <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                <TextField label="Day (UTC)" type="date" InputLabelProps={{ shrink: true }} value={calc.date} onChange={(e) => setCalc({ ...calc, date: e.target.value })} />
                <TextField select label="Limits" value={calc.limitSource} onChange={(e) => setCalc({ ...calc, limitSource: e.target.value })} sx={{ minWidth: 200 }}>
                  {[...new Set(limits.map((l) => l.source))].map((s) => (
                    <MenuItem key={s} value={s}>
                      {s}
                    </MenuItem>
                  ))}
                </TextField>
                <Button
                  variant="contained"
                  onClick={() =>
                    calculateExposure(calc)
                      .then((r) => {
                        setNotice(`${r.results.length} results calculated.`);
                        load();
                      })
                      .catch((e: Error) => setError(e.message))
                  }
                >
                  Calculate
                </Button>
              </Stack>
              <Typography color="text.secondary" sx={{ mt: 1 }}>
                Zone estimate from badge presence and fixed detectors (method zone_estimate_v1). It is not a personal sample. Minutes outside monitored zones count as zero.
              </Typography>
            </Paper>
          )}
          <Paper sx={{ p: 2, mb: 2 }}>
            <Table size="small" aria-label="Exposure results">
              <TableHead>
                <TableRow>
                  <TableCell>Day</TableCell>
                  <TableCell>Worker</TableCell>
                  <TableCell>Gas</TableCell>
                  <TableCell>8-hour TWA</TableCell>
                  <TableCell>15-minute STEL</TableCell>
                  <TableCell>Limit</TableCell>
                  <TableCell>Data</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {results.map((r) => {
                  const cov = coverageText(r.detail);
                  return (
                    <TableRow key={r.id}>
                      <TableCell>{r.periodStart.slice(0, 10)}</TableCell>
                      <TableCell>{r.workerName}</TableCell>
                      <TableCell>{r.gasCode}</TableCell>
                      <TableCell>
                        {r.twa8 ?? ''} {r.unit}
                      </TableCell>
                      <TableCell>
                        {r.stel15Max ?? ''} {r.unit}
                      </TableCell>
                      <TableCell>
                        {r.exceeded ? <Chip size="small" color="error" label={`Exceeded: ${r.detail?.exceededLimits.join(', ') ?? ''}`} /> : 'Within'} ({r.limit.source} {r.limit.version})
                      </TableCell>
                      <TableCell>
                        {cov.text}
                        {!cov.complete && <Chip size="small" color="warning" label="Incomplete" sx={{ ml: 1 }} />}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {results.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7}>No exposure results.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </Paper>
          <Paper sx={{ p: 2 }}>
            <Stack direction="row" justifyContent="space-between">
              <Typography variant="h6" component="h2">
                Exposure limits
              </Typography>
              {manage && (
                <Button onClick={() => open('limit', { limitType: 'TWA8', unit: 'ppm' })} size="small">
                  Add a limit
                </Button>
              )}
            </Stack>
            {limits.map((l) => (
              <Typography key={l.id}>
                {l.gasCode} {l.limitType} {l.value} {l.unit}, {l.source} {l.sourceVersion} ({l.jurisdiction})
              </Typography>
            ))}
          </Paper>
        </>
      )}
      <Dialog open={dialog !== null} onClose={() => setDialog(null)} fullWidth maxWidth="sm">
        <DialogTitle>{dialog === 'worker' ? (form.id ? 'Change a worker' : 'Add a worker') : dialog === 'training' ? 'Add training' : 'Add an exposure limit'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {dialogError !== null && <Alert severity="error">{dialogError}</Alert>}
            {dialog === 'worker' && [
              ...(form.id ? [] : [f('employeeNo', 'Employee number')]),
              f('fullName', 'Full name'),
              f('facilityId', 'Facility', { select: facilities.map((x) => [String(x.id), `${String(x.code)} ${String(x.name)}`]) }),
              f('badgeId', 'Badge number'),
              f('userId', 'User account number (for own exposure)'),
              f('status', 'Status', {
                select: [
                  ['active', 'Active'],
                  ['inactive', 'Inactive'],
                ],
              }),
            ]}
            {dialog === 'training' && [f('course', 'Course'), f('completedOn', 'Completed', { type: 'date' }), f('expiresOn', 'Expires', { type: 'date' })]}
            {dialog === 'limit' && [
              f('gasCode', 'Gas, such as H2S'),
              f('limitType', 'Kind', {
                select: [
                  ['TWA8', '8-hour TWA'],
                  ['STEL15', '15-minute STEL'],
                  ['CEILING', 'Ceiling'],
                ],
              }),
              f('value', 'Value'),
              f('unit', 'Unit'),
              f('source', 'Source, such as ACGIH TLV'),
              f('sourceVersion', 'Source version, such as 2024'),
              f('jurisdiction', 'Jurisdiction'),
            ]}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDialog(null)}>Cancel</Button>
          <Button variant="contained" onClick={save}>
            Save
          </Button>
        </DialogActions>
      </Dialog>
    </Layout>
  );
}
