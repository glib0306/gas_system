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
  Grid,
  List,
  ListItemButton,
  ListItemText,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Layout } from '../components/Layout';
import { approveChange, rejectChange } from '../lib/admin';
import { getZones, type Zone } from '../lib/api';
import { useAuth } from '../lib/auth';
import { STATE_LABEL } from '../lib/display';
import {
  ACCOUNT_LABEL,
  LEAK_METHOD_LABEL,
  NEXT_STATUS,
  SEVERITIES,
  SEVERITY_STYLE,
  STATUS_LABEL,
  VERIFICATION_LABEL,
  accountabilityText,
  ackIncident,
  addIncidentEvent,
  createContact,
  createIncident,
  decideLeak,
  eventLabel,
  getContacts,
  getIncident,
  getIncidents,
  getProcedureRequests,
  getProcedures,
  incidentChanges,
  proposeProcedure,
  proposeProcedureChange,
  reportLeak,
  setAccountability,
  sortIncidents,
  startRollCall,
  updateContact,
  updateIncident,
  type Contact,
  type Incident,
  type IncidentDetail,
  type Leak,
  type Procedure,
  type ProcedureChangeRequest,
  type Severity,
} from '../lib/incidents';
import { LiveConnection } from '../lib/live';

const time = (iso: string | null) => (iso === null ? '' : new Date(iso).toLocaleString());

function SeverityChip({ severity }: { severity: Severity }) {
  const s = SEVERITY_STYLE[severity];
  return <Chip size="small" label={s.label} color={s.color} variant={severity === 'emergency' ? 'filled' : 'outlined'} sx={{ fontWeight: 700 }} />;
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Paper sx={{ p: 2, mb: 2 }} component="section" aria-label={title}>
      <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 1 }}>
        <Typography variant="h6" component="h2">
          {title}
        </Typography>
        {action}
      </Stack>
      {children}
    </Paper>
  );
}

/** One dialog shape for every small form on this page. */
function FormDialog({ open, title, onClose, onSave, saveLabel, error, children }: { open: boolean; title: string; onClose: () => void; onSave: () => void; saveLabel: string; error: string | null; children: ReactNode }) {
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          {error !== null && <Alert severity="error">{error}</Alert>}
          {children}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={onSave}>
          {saveLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function ZonePicker({ zones, value, onChange }: { zones: Zone[]; value: number[]; onChange: (ids: number[]) => void }) {
  return (
    <TextField
      select
      label="Affected zones"
      SelectProps={{ multiple: true, renderValue: (v) => zones.filter((z) => (v as number[]).includes(z.id)).map((z) => z.code).join(', ') }}
      value={value}
      onChange={(e) => onChange(e.target.value as unknown as number[])}
    >
      {zones.map((z) => (
        <MenuItem key={z.id} value={z.id}>
          <Checkbox checked={value.includes(z.id)} size="small" />
          {z.facilityCode} {z.code} {z.name}
        </MenuItem>
      ))}
    </TextField>
  );
}

type DialogKind = 'new' | 'update' | 'event' | 'leak' | 'decide' | 'contact' | 'procedure' | null;

/** Emergency dashboard (SRS 6.3, FR-010). Supervisory: it records and informs, and controls nothing. */
export default function EmergencyPage() {
  const { me, can } = useAuth();
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [showClosed, setShowClosed] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [procedures, setProcedures] = useState<Procedure[]>([]);
  const [requests, setRequests] = useState<ProcedureChangeRequest[]>([]);
  const [zones, setZones] = useState<Zone[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [formZones, setFormZones] = useState<number[]>([]);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [editProcedure, setEditProcedure] = useState<Procedure | null>(null);
  const [decideFor, setDecideFor] = useState<Leak | null>(null);
  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selected;

  const readable = can('incident.manage', 'leak.confirm', 'alarm.view', 'monitor.view');
  const manage = can('incident.manage');
  const seesRequests = can('change.request', 'change.approve', 'alarm.configure');
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));

  const loadList = useCallback(() => {
    getIncidents(showClosed ? 'all' : 'active')
      .then((r) => {
        const rows = sortIncidents(r.incidents);
        setIncidents(rows);
        setSelected((cur) => (cur !== null && rows.some((i) => i.id === cur) ? cur : (rows[0]?.id ?? null)));
      })
      .catch(fail);
  }, [showClosed]);

  const loadDetail = useCallback((id: number | null) => {
    if (id === null) {
      setDetail(null);
      return;
    }
    getIncident(id)
      .then((d) => {
        if (selectedRef.current === id) setDetail(d);
      })
      .catch(fail);
  }, []);

  const loadReference = useCallback(() => {
    getContacts().then((r) => setContacts(r.contacts)).catch(fail);
    getProcedures().then((r) => setProcedures(r.procedures)).catch(fail);
    if (seesRequests) getProcedureRequests().then((r) => setRequests(r.changeRequests)).catch(fail);
  }, [seesRequests]);

  useEffect(() => {
    if (me === null || !readable) return;
    loadList();
  }, [me, readable, loadList]);

  useEffect(() => {
    if (me === null || !readable) return;
    loadReference();
    getZones().then((z) => setZones(z.zones)).catch(() => {});
  }, [me, readable, loadReference]);

  useEffect(() => loadDetail(selected), [selected, loadDetail]);

  // Incidents and alarms change on other consoles; reload what is on screen.
  useEffect(() => {
    if (me === null || !readable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        loadList();
        loadDetail(selectedRef.current);
      }, 300);
    };
    const live = new LiveConnection(['incidents', 'alarms'], { onMessage: (m) => (m.type.startsWith('incident.') || m.type.startsWith('alarm.') ? soon() : undefined), onOpen: soon });
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      live.close();
    };
  }, [me, readable, loadList, loadDetail]);

  const refresh = () => {
    loadList();
    loadDetail(selected);
  };

  const openDialog = (kind: DialogKind, initial: Record<string, string> = {}, zoneIds: number[] = []) => {
    setDialogError(null);
    setForm(initial);
    setFormZones(zoneIds);
    setDialog(kind);
  };
  const field = (key: string, label: string, opts: { multiline?: boolean; select?: [string, string][]; required?: boolean } = {}) => (
    <TextField
      key={key}
      label={label}
      required={opts.required}
      value={form[key] ?? ''}
      onChange={(e) => setForm({ ...form, [key]: e.target.value })}
      multiline={opts.multiline}
      minRows={opts.multiline ? 3 : undefined}
      select={opts.select !== undefined}
    >
      {opts.select?.map(([v, l]) => (
        <MenuItem key={v} value={v}>
          {l}
        </MenuItem>
      ))}
    </TextField>
  );
  const run = (p: Promise<unknown>, after: () => void = refresh) => {
    p.then(() => {
      setDialog(null);
      after();
    }).catch((e: Error) => setDialogError(e.message));
  };

  const inc = detail?.incident;
  const zonesById = useMemo(() => new Map(zones.map((z) => [z.id, z])), [zones]);

  const save = () => {
    setDialogError(null);
    if (dialog === 'new') {
      run(
        createIncident({ title: form.title ?? '', severity: (form.severity ?? 'serious') as Severity, zoneIds: formZones, ...(form.summary ? { summary: form.summary } : {}) }).then((i) => setSelected(i.id)),
      );
    } else if (dialog === 'update' && inc !== undefined) {
      const { changes, problem } = incidentChanges(inc, {
        title: form.title ?? '',
        severity: (form.severity ?? inc.severity) as Severity,
        status: (form.status ?? inc.status) as Incident['status'],
        summary: form.summary ?? '',
        zoneIds: formZones,
        reason: form.reason ?? '',
      });
      if (problem !== null) setDialogError(problem);
      else run(updateIncident(inc.id, changes));
    } else if (dialog === 'event' && inc !== undefined) {
      const type = form.type ?? 'note';
      run(type === 'alarm_linked' ? addIncidentEvent(inc.id, type, form.detail ?? '', Number(form.alarmId)) : addIncidentEvent(inc.id, type, form.detail ?? ''));
    } else if (dialog === 'leak' && inc !== undefined) {
      run(reportLeak(inc.id, { zoneId: Number(form.zoneId), detectionMethod: form.method ?? 'manual', ...(form.note ? { evidence: { note: form.note } } : {}) }));
    } else if (dialog === 'decide' && inc !== undefined && decideFor !== null) {
      run(decideLeak(inc.id, { leakId: decideFor.id, result: (form.result ?? 'confirmed') as 'confirmed' | 'rejected', verificationMethod: form.method ?? 'portable_reading', note: form.note ?? '' }));
    } else if (dialog === 'contact') {
      const body = { name: form.name ?? '', roleTitle: form.roleTitle ?? '', phone: form.phone ?? '', altPhone: form.altPhone ?? '', email: form.email ?? '', sortOrder: Number(form.sortOrder ?? '100') };
      run(editContact === null ? createContact(body) : updateContact(editContact.id, { ...body, active: form.active !== 'no' }), loadReference);
    } else if (dialog === 'procedure') {
      const zoneId = form.zoneId === undefined || form.zoneId === '' ? null : Number(form.zoneId);
      run(
        editProcedure === null
          ? proposeProcedure({ code: (form.code ?? '').toUpperCase(), title: form.title ?? '', body: form.body ?? '', zoneId, reason: form.reason ?? '' })
          : proposeProcedureChange(editProcedure.code, editProcedure.version, { title: form.title, body: form.body, zoneId, active: form.active !== 'no' }, form.reason ?? ''),
        loadReference,
      );
    }
  };

  if (me === null) return null;
  if (!readable) {
    return (
      <Layout title="Emergency">
        <Alert severity="info">Your role does not include the Emergency screen.</Alert>
      </Layout>
    );
  }

  return (
    <Layout title="Emergency">
      <Alert severity="info" sx={{ mb: 2 }}>
        This screen records and shares what is happening. It does not sound alarms, start ventilation or shut anything down. Follow the site emergency plan and the safety system.
      </Alert>
      {error !== null && (
        <Alert severity="error" onClose={() => setError(null)} sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      <Grid container spacing={2}>
        <Grid item xs={12} md={4}>
          <Section
            title="Incidents"
            action={
              manage && (
                <Button variant="contained" color="error" onClick={() => openDialog('new', { severity: 'serious' })}>
                  Open an incident
                </Button>
              )
            }
          >
            <FormControlLabel control={<Checkbox checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />} label="Show closed incidents" />
            {incidents.length === 0 ? (
              <Typography color="text.secondary">No {showClosed ? '' : 'open '}incidents.</Typography>
            ) : (
              <List dense aria-label="Incidents">
                {incidents.map((i) => (
                  <ListItemButton key={i.id} selected={i.id === selected} onClick={() => setSelected(i.id)} data-testid={`incident-${i.code}`}>
                    <ListItemText
                      primary={
                        <Stack direction="row" spacing={1} alignItems="center">
                          <SeverityChip severity={i.severity} />
                          <span>
                            {i.code} {i.title}
                          </span>
                        </Stack>
                      }
                      secondary={`${STATUS_LABEL[i.status]}. ${i.zones.map((z) => z.code).join(', ') || i.facility.name}. Opened ${time(i.openedAt)}. ${i.acks} acknowledged.`}
                    />
                  </ListItemButton>
                ))}
              </List>
            )}
          </Section>

          <Section
            title="Emergency contacts"
            action={
              manage && (
                <Button
                  size="small"
                  onClick={() => {
                    setEditContact(null);
                    openDialog('contact', { sortOrder: '100' });
                  }}
                >
                  Add
                </Button>
              )
            }
          >
            {contacts.length === 0 && <Typography color="text.secondary">No contacts recorded.</Typography>}
            {contacts.map((c) => (
              <Box key={c.id} sx={{ mb: 1 }}>
                <Typography fontWeight={700}>
                  {c.name}, {c.roleTitle}
                </Typography>
                <Typography>
                  {c.phone}
                  {c.altPhone !== null && ` or ${c.altPhone}`}
                  {c.email !== null && `, ${c.email}`}
                  {manage && (
                    <Button
                      size="small"
                      onClick={() => {
                        setEditContact(c);
                        openDialog('contact', { name: c.name, roleTitle: c.roleTitle, phone: c.phone, altPhone: c.altPhone ?? '', email: c.email ?? '', sortOrder: String(c.sortOrder), active: 'yes' });
                      }}
                    >
                      Edit
                    </Button>
                  )}
                </Typography>
              </Box>
            ))}
          </Section>
        </Grid>

        <Grid item xs={12} md={8}>
          {inc === undefined || detail === null ? (
            <Section title="Incident">
              <Typography color="text.secondary">Select an incident.</Typography>
            </Section>
          ) : (
            <>
              <Paper sx={{ p: 2, mb: 2, borderLeft: 6, borderColor: inc.severity === 'minor' ? 'info.main' : inc.severity === 'serious' ? 'warning.main' : 'error.main' }} data-testid="incident-detail">
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap">
                  <SeverityChip severity={inc.severity} />
                  <Chip size="small" label={STATUS_LABEL[inc.status]} />
                  <Typography variant="h5" component="h2">
                    {inc.code} {inc.title}
                  </Typography>
                </Stack>
                <Typography sx={{ mt: 1 }}>
                  {inc.facility.name}. Zones: {inc.zones.map((z) => `${z.code} ${z.name}`).join(', ') || 'none named'}. Opened {time(inc.openedAt)} by {inc.openedBy.displayName}.
                  {inc.closedAt !== null && ` Closed ${time(inc.closedAt)} by ${inc.closedBy?.displayName ?? ''}.`}
                </Typography>
                {inc.summary !== null && <Typography sx={{ mt: 1, whiteSpace: 'pre-wrap' }}>{inc.summary}</Typography>}
                <Stack direction="row" spacing={1} sx={{ mt: 2 }} flexWrap="wrap" className="no-print">
                  {inc.status !== 'closed' && !detail.ackedByMe && (
                    <Button variant="contained" onClick={() => ackIncident(inc.id).then(refresh).catch(fail)}>
                      Acknowledge
                    </Button>
                  )}
                  {detail.ackedByMe && <Chip label="You have acknowledged" color="success" variant="outlined" />}
                  {manage && inc.status !== 'closed' && (
                    <Button
                      variant="outlined"
                      onClick={() =>
                        openDialog('update', { title: inc.title, severity: inc.severity, status: inc.status, summary: inc.summary ?? '', reason: '' }, inc.zones.map((z) => z.id))
                      }
                    >
                      Change severity, status or zones
                    </Button>
                  )}
                  {manage && (
                    <Button variant="outlined" onClick={() => openDialog('event', { type: inc.status === 'closed' ? 'investigation' : 'note' })}>
                      Add to the timeline
                    </Button>
                  )}
                  <Button variant="outlined" onClick={() => window.print()}>
                    Print the incident report
                  </Button>
                </Stack>
              </Paper>

              <Section title="Approved procedures">
                {detail.procedures.length === 0 && <Typography color="text.secondary">No approved procedure covers these zones. Follow the site emergency plan.</Typography>}
                {detail.procedures.map((p) => (
                  <Box key={p.id} sx={{ mb: 2 }}>
                    <Typography fontWeight={700}>
                      {p.code} {p.title} {p.zoneCode === null ? '(all zones)' : `(zone ${p.zoneCode})`}, version {p.version}
                    </Typography>
                    <Typography sx={{ whiteSpace: 'pre-wrap' }}>{p.body}</Typography>
                  </Box>
                ))}
              </Section>

              <Section title="Alarm status in the affected zones">
                {detail.alarms.length === 0 ? (
                  <Typography color="text.secondary">No open or linked alarms.</Typography>
                ) : (
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Priority</TableCell>
                        <TableCell>Alarm</TableCell>
                        <TableCell>State</TableCell>
                        <TableCell>Raised</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {detail.alarms.map((a) => (
                        <TableRow key={a.id}>
                          <TableCell>{a.priority}</TableCell>
                          <TableCell>
                            {a.message} {a.tag ?? ''} {a.zoneId !== null && zonesById.get(a.zoneId)?.code}
                            {a.linked && <Chip size="small" label="Linked" sx={{ ml: 1 }} />}
                          </TableCell>
                          <TableCell>{a.closedAt !== null ? 'Closed' : (STATE_LABEL[a.state] ?? a.state)}</TableCell>
                          <TableCell>{time(a.raisedAt)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </Section>

              <Section
                title="Evacuation and accountability"
                action={
                  manage &&
                  inc.status !== 'closed' && (
                    <Button size="small" onClick={() => startRollCall(inc.id).then(refresh).catch(fail)}>
                      {detail.accountability.length === 0 ? 'Start roll call' : 'Add people missing from the roll call'}
                    </Button>
                  )
                }
              >
                <Typography fontWeight={700} data-testid="accountability-text">
                  {accountabilityText(detail.accountability)}
                </Typography>
                {detail.accountability.length > 0 && (
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Person</TableCell>
                        <TableCell>Status</TableCell>
                        <TableCell>Recorded</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {detail.accountability.map((p) => (
                        <TableRow key={p.workerId}>
                          <TableCell>
                            {p.name} ({p.employeeNo})
                          </TableCell>
                          <TableCell>
                            {manage && inc.status !== 'closed' ? (
                              <TextField
                                select
                                size="small"
                                value={p.status}
                                inputProps={{ 'aria-label': `Status of ${p.name}` }}
                                onChange={(e) => setAccountability(inc.id, p.workerId, e.target.value).then(refresh).catch(fail)}
                              >
                                {Object.entries(ACCOUNT_LABEL).map(([v, l]) => (
                                  <MenuItem key={v} value={v}>
                                    {l}
                                  </MenuItem>
                                ))}
                              </TextField>
                            ) : (
                              (ACCOUNT_LABEL[p.status] ?? p.status)
                            )}
                          </TableCell>
                          <TableCell>
                            {time(p.ts)} by {p.by}
                            {p.note !== null && `, ${p.note}`}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </Section>

              <Section
                title="Leaks"
                action={
                  manage &&
                  inc.status !== 'closed' &&
                  inc.zones.length > 0 && (
                    <Button size="small" onClick={() => openDialog('leak', { zoneId: String(inc.zones[0]?.id ?? ''), method: 'manual' })}>
                      Record a suspected leak
                    </Button>
                  )
                }
              >
                {detail.leaks.length === 0 && <Typography color="text.secondary">No leaks recorded.</Typography>}
                {detail.leaks.map((l) => (
                  <Box key={l.id} sx={{ mb: 1 }}>
                    <Typography>
                      <strong>{l.status === 'suspected' ? 'Suspected' : l.status === 'confirmed' ? 'Confirmed' : 'Rejected'}</strong> in {l.zoneCode}, {LEAK_METHOD_LABEL[l.detectionMethod] ?? l.detectionMethod}, {time(l.detectedAt)}
                      {l.evidence?.note !== undefined && `. ${l.evidence.note}`}
                    </Typography>
                    {l.confirmedBy !== null && (
                      <Typography color="text.secondary">
                        Checked by {l.confirmedBy.displayName} at {time(l.confirmedAt)}: {VERIFICATION_LABEL[l.verificationMethod ?? ''] ?? l.verificationMethod}. {l.verificationNote}
                      </Typography>
                    )}
                    {l.status === 'suspected' && can('leak.confirm') && (
                      <Button
                        size="small"
                        onClick={() => {
                          setDecideFor(l);
                          openDialog('decide', { result: 'confirmed', method: 'portable_reading' });
                        }}
                      >
                        Record the field check
                      </Button>
                    )}
                  </Box>
                ))}
              </Section>

              <Section title="Timeline">
                <Table size="small" aria-label="Incident timeline">
                  <TableBody>
                    {detail.events.map((e) => (
                      <TableRow key={e.id}>
                        <TableCell sx={{ whiteSpace: 'nowrap' }}>{time(e.ts)}</TableCell>
                        <TableCell>{eventLabel(e.type)}</TableCell>
                        <TableCell>
                          {e.detail}
                          {e.alarmId !== null && ` Alarm ${e.alarmId}.`}
                        </TableCell>
                        <TableCell>{e.user?.displayName ?? 'System'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Section>

              <Section title="Notifications sent">
                {detail.notifications.length === 0 ? (
                  <Typography color="text.secondary">No notifications for this incident. Routes are set on the Notifications screen.</Typography>
                ) : (
                  <Table size="small">
                    <TableBody>
                      {detail.notifications.map((n) => (
                        <TableRow key={n.id}>
                          <TableCell>{time(n.ts)}</TableCell>
                          <TableCell>
                            {n.user ?? n.recipient} by {n.channel}
                          </TableCell>
                          <TableCell>
                            {n.status}
                            {n.lastError !== null && `: ${n.lastError}`}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
              </Section>
            </>
          )}

          <Section
            title="All approved procedures"
            action={
              can('incident.manage', 'change.request') && (
                <Button
                  size="small"
                  onClick={() => {
                    setEditProcedure(null);
                    openDialog('procedure', { zoneId: '' });
                  }}
                >
                  Propose a procedure
                </Button>
              )
            }
          >
            {procedures.length === 0 && <Typography color="text.secondary">No approved procedures yet.</Typography>}
            {procedures.map((p) => (
              <Typography key={p.id}>
                {p.code} {p.title}, {p.zoneCode === null ? 'all zones' : `zone ${p.zoneCode}`}, version {p.version} approved {time(p.approvedAt)}
                {can('incident.manage', 'change.request') && (
                  <Button
                    size="small"
                    onClick={() => {
                      setEditProcedure(p);
                      openDialog('procedure', { title: p.title, body: p.body, zoneId: p.zoneId === null ? '' : String(p.zoneId), active: 'yes', reason: '' });
                    }}
                  >
                    Propose a change
                  </Button>
                )}
              </Typography>
            ))}
            {requests.length > 0 && (
              <Box sx={{ mt: 2 }}>
                <Typography fontWeight={700}>Waiting for approval</Typography>
                {requests.map((r) => (
                  <Box key={r.id} sx={{ mb: 1 }} data-testid={`procedure-request-${r.id}`}>
                    <Typography>
                      {r.payload.spec.code} {r.payload.spec.title} ({r.action === 'create' ? 'new' : `change to version ${r.payload.baseVersion ?? ''}`}), asked by {r.requestedBy.displayName}: {r.reason}
                    </Typography>
                    {can('change.approve') && r.requestedBy.id !== me.user.id && (
                      <>
                        <Button size="small" onClick={() => approveChange(r.id).then(loadReference).catch(fail)}>
                          Approve
                        </Button>
                        <Button
                          size="small"
                          color="error"
                          onClick={() => {
                            const note = window.prompt('Why is this change rejected?');
                            if (note !== null) rejectChange(r.id, note).then(loadReference).catch(fail);
                          }}
                        >
                          Reject
                        </Button>
                      </>
                    )}
                  </Box>
                ))}
              </Box>
            )}
          </Section>
        </Grid>
      </Grid>

      <FormDialog
        open={dialog !== null}
        onClose={() => setDialog(null)}
        onSave={save}
        error={dialogError}
        title={
          {
            new: 'Open an incident',
            update: 'Change the incident',
            event: 'Add to the timeline',
            leak: 'Record a suspected leak',
            decide: 'Record the field check',
            contact: editContact === null ? 'Add a contact' : 'Change a contact',
            procedure: editProcedure === null ? 'Propose a procedure' : `Propose a change to ${editProcedure.code}`,
          }[dialog ?? 'new']
        }
        saveLabel={dialog === 'procedure' ? 'Send for approval' : dialog === 'new' ? 'Open the incident' : 'Save'}
      >
        {dialog === 'new' && [
          field('title', 'What is happening', { required: true }),
          field('severity', 'Severity', { select: SEVERITIES.map((s) => [s, SEVERITY_STYLE[s].label]) }),
          <ZonePicker key="z" zones={zones} value={formZones} onChange={setFormZones} />,
          field('summary', 'Details (optional)', { multiline: true }),
        ]}
        {dialog === 'update' &&
          inc !== undefined && [
            field('title', 'Title'),
            field('severity', 'Severity', { select: SEVERITIES.map((s) => [s, SEVERITY_STYLE[s].label]) }),
            field('status', 'Status', { select: [inc.status, ...NEXT_STATUS[inc.status]].map((s) => [s, STATUS_LABEL[s]]) }),
            <ZonePicker key="z" zones={zones.filter((z) => z.facilityCode === inc.facility.code)} value={formZones} onChange={setFormZones} />,
            field('summary', 'Summary (needed to close)', { multiline: true }),
            field('reason', 'Reason for the change (optional)'),
          ]}
        {dialog === 'event' && [
          field('type', 'Kind', {
            select:
              inc?.status === 'closed'
                ? [
                    ['investigation', 'Investigation finding'],
                    ['note', 'Note'],
                  ]
                : [
                    ['note', 'Note'],
                    ['evacuation', 'Evacuation'],
                    ['investigation', 'Investigation finding'],
                    ['alarm_linked', 'Link an alarm'],
                  ],
          }),
          ...(form.type === 'alarm_linked' ? [field('alarmId', 'Alarm number', { required: true })] : []),
          field('detail', form.type === 'alarm_linked' ? 'Comment (optional)' : 'What happened', { multiline: true }),
        ]}
        {dialog === 'leak' &&
          inc !== undefined && [
            field('zoneId', 'Zone', { select: inc.zones.map((z) => [String(z.id), `${z.code} ${z.name}`]) }),
            field('method', 'How it was found', { select: Object.entries(LEAK_METHOD_LABEL) }),
            field('note', 'What points to a leak', { multiline: true }),
          ]}
        {dialog === 'decide' && [
          field('result', 'Result', {
            select: [
              ['confirmed', 'Leak confirmed'],
              ['rejected', 'No leak found'],
            ],
          }),
          field('method', 'How it was checked', { select: Object.entries(VERIFICATION_LABEL) }),
          field('note', 'What was found', { multiline: true, required: true }),
        ]}
        {dialog === 'contact' && [
          field('name', 'Name', { required: true }),
          field('roleTitle', 'Role, such as Fire service', { required: true }),
          field('phone', 'Phone', { required: true }),
          field('altPhone', 'Other phone'),
          field('email', 'Mail address'),
          field('sortOrder', 'Order in the list'),
          ...(editContact === null
            ? []
            : [
                field('active', 'Shown', {
                  select: [
                    ['yes', 'Shown'],
                    ['no', 'Hidden'],
                  ],
                }),
              ]),
        ]}
        {dialog === 'procedure' && [
          ...(editProcedure === null ? [field('code', 'Code, such as EVAC-A01', { required: true })] : []),
          field('title', 'Title', { required: true }),
          field('zoneId', 'Zone', { select: [['', 'All zones'], ...zones.map((z): [string, string] => [String(z.id), `${z.facilityCode} ${z.code} ${z.name}`])] }),
          field('body', 'Instructions', { multiline: true, required: true }),
          ...(editProcedure === null
            ? []
            : [
                field('active', 'In use', {
                  select: [
                    ['yes', 'In use'],
                    ['no', 'Withdrawn'],
                  ],
                }),
              ]),
          field('reason', 'Reason for the change', { required: true }),
          <Typography key="n" color="text.secondary">
            A second person with change approval must approve it before it is shown.
          </Typography>,
        ]}
      </FormDialog>
    </Layout>
  );
}
