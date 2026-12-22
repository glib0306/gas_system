import { Alert, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, MenuItem, Paper, Stack, Tab, Table, TableBody, TableCell, TableHead, TableRow, Tabs, TextField, Typography } from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { reloadOnEvents } from '../lib/live';
import { useAuth } from '../lib/auth';
import {
  TASK_TYPES,
  createTask,
  getBumpTests,
  getCalibrations,
  getDeviceDue,
  getTasks,
  recordBumpTest,
  recordCalibration,
  updateTask,
  type BumpTest,
  type Calibration,
  type DeviceDue,
  type Task,
} from '../lib/maintenance';

type Kind = 'task' | 'calibration' | 'bump' | null;
const when = (iso: string | null) => (iso === null ? 'Never' : new Date(iso).toLocaleString());
const numOrNull = (s: string | undefined) => (s === undefined || s.trim() === '' ? undefined : Number(s));

/** Maintenance, calibration and bump tests (SRS Module 12). Records are added, never edited. */
export default function MaintenancePage() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState(0);
  const [showDone, setShowDone] = useState(false);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [devices, setDevices] = useState<DeviceDue[]>([]);
  const [cals, setCals] = useState<Calibration[]>([]);
  const [bumps, setBumps] = useState<BumpTest[]>([]);
  const [dialog, setDialog] = useState<Kind>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const allowed = can('maintenance.manage', 'device.manage', 'report.view');
  const manage = can('maintenance.manage');

  const load = useCallback(() => {
    const fail = (e: Error) => setError(e.message);
    getTasks(showDone ? 'all' : 'open').then((r) => setTasks(r.tasks)).catch(fail);
    getDeviceDue().then((r) => setDevices(r.devices)).catch(fail);
    getCalibrations().then((r) => setCals(r.calibrations)).catch(fail);
    getBumpTests().then((r) => setBumps(r.bumpTests)).catch(fail);
  }, [showDone]);
  useEffect(() => {
    if (me === null || !allowed) return undefined;
    // A task falling due or overdue arrives as maintenance.due.
    return reloadOnEvents(['maintenance'], ['maintenance.'], load);
  }, [me, allowed, load]);

  const open = (kind: Kind, initial: Record<string, string>) => {
    setDialogError(null);
    setForm(initial);
    setDialog(kind);
  };
  const f = (key: string, label: string, opts: { select?: [string, string][]; type?: string; required?: boolean } = {}) => (
    <TextField
      key={key}
      label={label}
      required={opts.required}
      type={opts.type}
      InputLabelProps={opts.type === 'date' || opts.type === 'datetime-local' ? { shrink: true } : undefined}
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
  const deviceOptions: [string, string][] = devices.map((d) => [String(d.deviceId), d.deviceTag]);
  const openTasks = (type: string, deviceId: string): [string, string][] => [
    ['', 'None'],
    ...tasks.filter((t) => t.taskType === type && String(t.deviceId) === deviceId && (t.status === 'planned' || t.status === 'in_progress')).map((t): [string, string] => [String(t.id), `${t.title}, due ${t.dueDate}`]),
  ];
  const save = () => {
    setDialogError(null);
    const done = () => {
      setDialog(null);
      load();
    };
    const fail = (e: Error) => setDialogError(e.message);
    const performedAt = form.performedAt ? new Date(form.performedAt).toISOString() : undefined;
    const taskId = form.taskId ? { taskId: Number(form.taskId) } : {};
    if (dialog === 'task') {
      createTask({ ...(form.deviceId ? { deviceId: Number(form.deviceId) } : {}), taskType: form.taskType, title: form.title ?? '', dueDate: form.dueDate, ...(form.mine === 'yes' && me !== null ? { assignedTo: me.user.id } : {}) })
        .then(done)
        .catch(fail);
    } else if (dialog === 'calibration') {
      const opt: Record<string, unknown> = {};
      for (const k of ['zeroBefore', 'zeroAfter', 'spanBefore', 'spanAfter']) if (numOrNull(form[k]) !== undefined) opt[k] = numOrNull(form[k]);
      for (const k of ['calGasLot', 'calGasExpiry', 'nextDue']) if (form[k]) opt[k] = form[k];
      recordCalibration({ deviceId: Number(form.deviceId), performedAt, calGas: form.calGas, calGasConc: Number(form.calGasConc), calGasUnit: form.calGasUnit, result: form.result, ...opt, ...taskId })
        .then(done)
        .catch(fail);
    } else if (dialog === 'bump') {
      recordBumpTest({ deviceId: Number(form.deviceId), performedAt, gas: form.gas, conc: Number(form.conc), unit: form.unit, result: form.result, ...taskId })
        .then(done)
        .catch(fail);
    }
  };
  const nowLocal = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

  if (me === null) return null;
  if (!allowed) {
    return (
      <Layout title="Maintenance">
        <Alert severity="info">Your role does not include maintenance records.</Alert>
      </Layout>
    );
  }
  return (
    <Layout title="Maintenance">
      {error !== null && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Tabs value={tab} onChange={(_e, v: number) => setTab(v)} sx={{ mb: 2 }}>
        <Tab label={`Tasks (${tasks.filter((t) => t.overdue).length} overdue)`} />
        <Tab label={`Instruments (${devices.filter((d) => d.calibrationOverdue).length} calibration overdue)`} />
        <Tab label="Calibrations" />
        <Tab label="Bump tests" />
      </Tabs>
      <Paper sx={{ p: 2 }}>
        {tab === 0 && (
          <>
            <Stack direction="row" spacing={1} sx={{ mb: 1 }}>
              {manage && (
                <Button variant="contained" onClick={() => open('task', { taskType: 'inspection', dueDate: new Date().toISOString().slice(0, 10), mine: 'no' })}>
                  Plan a task
                </Button>
              )}
              <Button onClick={() => setShowDone(!showDone)}>{showDone ? 'Show open tasks only' : 'Show finished tasks too'}</Button>
            </Stack>
            <Table size="small" aria-label="Maintenance tasks">
              <TableHead>
                <TableRow>
                  <TableCell>Due</TableCell>
                  <TableCell>Task</TableCell>
                  <TableCell>Instrument</TableCell>
                  <TableCell>Status</TableCell>
                  <TableCell>Assigned</TableCell>
                  <TableCell />
                </TableRow>
              </TableHead>
              <TableBody>
                {tasks.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell>
                      {t.dueDate} {t.overdue && <Chip size="small" color="error" label="Overdue" />}
                    </TableCell>
                    <TableCell>
                      {t.title} ({t.taskType.replace('_', ' ')})
                    </TableCell>
                    <TableCell>{t.deviceTag ?? ''}</TableCell>
                    <TableCell>{t.status.replace('_', ' ')}</TableCell>
                    <TableCell>{t.assignedTo?.displayName ?? ''}</TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {manage && t.status === 'planned' && (
                        <Button size="small" onClick={() => updateTask(t.id, { status: 'in_progress' }).then(load).catch((e: Error) => setError(e.message))}>
                          Start
                        </Button>
                      )}
                      {manage && (t.status === 'planned' || t.status === 'in_progress') && (
                        <>
                          <Button size="small" onClick={() => updateTask(t.id, { status: 'done' }).then(load).catch((e: Error) => setError(e.message))}>
                            Done
                          </Button>
                          <Button size="small" color="inherit" onClick={() => updateTask(t.id, { status: 'cancelled' }).then(load).catch((e: Error) => setError(e.message))}>
                            Cancel
                          </Button>
                        </>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}
        {tab === 1 && (
          <Table size="small" aria-label="Instruments">
            <TableHead>
              <TableRow>
                <TableCell>Instrument</TableCell>
                <TableCell>Calibration due</TableCell>
                <TableCell>Last calibration</TableCell>
                <TableCell>Last bump test</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {devices.map((d) => (
                <TableRow key={d.deviceId}>
                  <TableCell>{d.deviceTag}</TableCell>
                  <TableCell>
                    {d.calibrationDue ?? 'Not set'} {d.calibrationOverdue && <Chip size="small" color="error" label="Overdue: readings are UNCERTAIN" />}
                  </TableCell>
                  <TableCell>{when(d.lastCalibration)}</TableCell>
                  <TableCell>
                    {when(d.lastBumpTest)}
                    {d.lastBumpResult !== null && `, ${d.lastBumpResult}`}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {tab === 2 && (
          <>
            {manage && (
              <Button variant="contained" sx={{ mb: 1 }} onClick={() => open('calibration', { performedAt: nowLocal(), result: 'pass', calGasUnit: 'ppm' })}>
                Record a calibration
              </Button>
            )}
            <Table size="small" aria-label="Calibrations">
              <TableHead>
                <TableRow>
                  <TableCell>When</TableCell>
                  <TableCell>Instrument</TableCell>
                  <TableCell>Gas</TableCell>
                  <TableCell>Zero, span before and after</TableCell>
                  <TableCell>Result</TableCell>
                  <TableCell>Next due</TableCell>
                  <TableCell>By</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {cals.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>{when(c.performedAt)}</TableCell>
                    <TableCell>{c.deviceTag}</TableCell>
                    <TableCell>
                      {c.calGas} {c.calGasConc} {c.calGasUnit}
                      {c.calGasLot !== null && `, lot ${c.calGasLot}`}
                    </TableCell>
                    <TableCell>
                      {[c.zeroBefore, c.zeroAfter, c.spanBefore, c.spanAfter].map((v) => (v === null ? '-' : String(v))).join(' / ')}
                    </TableCell>
                    <TableCell>{c.result}</TableCell>
                    <TableCell>{c.nextDue ?? ''}</TableCell>
                    <TableCell>
                      {c.performedBy}
                      {c.source === 'dock_import' && ' (dock)'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}
        {tab === 3 && (
          <>
            {manage && (
              <Button variant="contained" sx={{ mb: 1 }} onClick={() => open('bump', { performedAt: nowLocal(), result: 'pass', unit: 'ppm' })}>
                Record a bump test
              </Button>
            )}
            <Table size="small" aria-label="Bump tests">
              <TableHead>
                <TableRow>
                  <TableCell>When</TableCell>
                  <TableCell>Instrument</TableCell>
                  <TableCell>Gas</TableCell>
                  <TableCell>Result</TableCell>
                  <TableCell>Source</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {bumps.map((b) => (
                  <TableRow key={b.id}>
                    <TableCell>{when(b.performedAt)}</TableCell>
                    <TableCell>{b.deviceTag}</TableCell>
                    <TableCell>
                      {b.gas} {b.conc} {b.unit}
                    </TableCell>
                    <TableCell>{b.result}</TableCell>
                    <TableCell>{b.source === 'dock_import' ? 'Dock' : 'Entered'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}
      </Paper>
      <Typography color="text.secondary" sx={{ mt: 1 }}>
        Calibration and bump test records cannot be changed. Correct a mistake with a new record.
      </Typography>

      <Dialog open={dialog !== null} onClose={() => setDialog(null)} fullWidth maxWidth="sm">
        <DialogTitle>{dialog === 'task' ? 'Plan a task' : dialog === 'calibration' ? 'Record a calibration' : 'Record a bump test'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {dialogError !== null && <Alert severity="error">{dialogError}</Alert>}
            {dialog === 'task' && [
              f('title', 'Task', { required: true }),
              f('taskType', 'Kind', { select: TASK_TYPES.map((t) => [t, t.replace('_', ' ')]) }),
              f('deviceId', 'Instrument', { select: [['', 'None'], ...deviceOptions] }),
              f('dueDate', 'Due', { type: 'date', required: true }),
              f('mine', 'Assign to me', {
                select: [
                  ['no', 'No'],
                  ['yes', 'Yes'],
                ],
              }),
            ]}
            {dialog === 'calibration' && [
              f('deviceId', 'Instrument', { select: deviceOptions, required: true }),
              f('performedAt', 'Done at', { type: 'datetime-local', required: true }),
              f('calGas', 'Calibration gas, such as H2S', { required: true }),
              f('calGasConc', 'Gas concentration', { required: true }),
              f('calGasUnit', 'Unit', { required: true }),
              f('calGasLot', 'Cylinder lot'),
              f('calGasExpiry', 'Cylinder expiry', { type: 'date' }),
              f('zeroBefore', 'Zero before'),
              f('zeroAfter', 'Zero after'),
              f('spanBefore', 'Span before'),
              f('spanAfter', 'Span after'),
              f('result', 'Result', {
                select: [
                  ['pass', 'Pass'],
                  ['adjusted', 'Adjusted'],
                  ['fail', 'Fail'],
                ],
              }),
              f('nextDue', 'Next calibration due', { type: 'date' }),
              f('taskId', 'Finishes task', { select: openTasks('calibration', form.deviceId ?? '') }),
            ]}
            {dialog === 'bump' && [
              f('deviceId', 'Instrument', { select: deviceOptions, required: true }),
              f('performedAt', 'Done at', { type: 'datetime-local', required: true }),
              f('gas', 'Test gas', { required: true }),
              f('conc', 'Concentration', { required: true }),
              f('unit', 'Unit', { required: true }),
              f('result', 'Result', {
                select: [
                  ['pass', 'Pass'],
                  ['fail', 'Fail'],
                ],
              }),
              f('taskId', 'Finishes task', { select: openTasks('bump_test', form.deviceId ?? '') }),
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
