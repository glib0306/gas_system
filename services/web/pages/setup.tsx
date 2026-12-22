import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { useCallback, useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { useAuth } from '../lib/auth';
import {
  BAND_NAMES,
  NAMUR_BANDS,
  RESOURCES,
  formToBody,
  getFaultBands,
  listResource,
  requestFaultBands,
  rowToForm,
  saveResource,
  type FaultBand,
  type RefName,
  type ResourceDef,
  type SiteRow,
} from '../lib/sites';

const refLabel = (r: SiteRow) => String(r.tag ?? r.code ?? r.id) + (r.name !== undefined ? ` ${String(r.name)}` : '');
const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v));

/** Site setup (SDD 7.2, SRS Module 15): the site tree and the instruments. Every save is kept in the configuration history. */
export default function SetupPage() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState(0);
  const [rows, setRows] = useState<Record<string, SiteRow[]>>({});
  const [editing, setEditing] = useState<SiteRow | null | undefined>(undefined);
  const [form, setForm] = useState<Record<string, string>>({});
  const [bandsFor, setBandsFor] = useState<SiteRow | null>(null);
  const [bands, setBands] = useState<FaultBand[]>([]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const allowed = can('facility.manage', 'device.manage');
  const def = RESOURCES[tab] as ResourceDef;

  const load = useCallback(() => {
    for (const d of RESOURCES) {
      listResource(d)
        .then((list) => setRows((cur) => ({ ...cur, [d.name]: list })))
        .catch((e: Error) => setError(`${d.title}: ${e.message}`));
    }
  }, []);
  useEffect(() => {
    if (me !== null && allowed) load();
  }, [me, allowed, load]);

  const open = (row: SiteRow | null) => {
    setError(null);
    setReason('');
    setForm(rowToForm(def, row));
    setEditing(row);
  };
  const save = () => {
    const { body, problem } = formToBody(def, form, editing ?? null);
    if (problem !== null) return setError(problem);
    saveResource(def, editing?.id ?? null, reason.trim() === '' ? body : { ...body, reason: reason.trim() })
      .then(() => {
        setEditing(undefined);
        load();
      })
      .catch((e: Error) => setError(e.message));
  };
  const openBands = (row: SiteRow) => {
    setError(null);
    setReason('');
    setBandsFor(row);
    getFaultBands(row.id)
      .then((b) => setBands(b.bands.length === 0 ? NAMUR_BANDS : b.bands))
      .catch((e: Error) => setError(e.message));
  };
  const sendBands = () => {
    if (bandsFor === null) return;
    requestFaultBands(bandsFor.id, bands, reason)
      .then((cr) => {
        setBandsFor(null);
        setNotice(`Change request ${cr.id} is waiting for approval on the Approvals screen.`);
      })
      .catch((e: Error) => setError(e.message));
  };

  if (me === null) return null;
  if (!allowed) {
    return (
      <Layout title="Site setup">
        <Alert severity="info">Site setup needs facility.manage or device.manage.</Alert>
      </Layout>
    );
  }
  const list = rows[def.name] ?? [];
  const writable = can(def.writePerm);
  return (
    <Layout title="Site setup">
      {notice !== null && (
        <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}
      {error !== null && editing === undefined && bandsFor === null && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      <Tabs value={tab} onChange={(_e, v: number) => setTab(v)} variant="scrollable" sx={{ mb: 2 }}>
        {RESOURCES.map((d) => (
          <Tab key={d.name} label={d.title} />
        ))}
      </Tabs>
      <Paper sx={{ p: 2 }}>
        <Stack direction="row" justifyContent="space-between" sx={{ mb: 1 }}>
          <Typography variant="h6" component="h2">
            {def.title} ({list.length})
          </Typography>
          {writable && (
            <Button variant="contained" onClick={() => open(null)}>
              Add
            </Button>
          )}
        </Stack>
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small" aria-label={def.title}>
            <TableHead>
              <TableRow>
                {def.columns.map((c) => (
                  <TableCell key={c}>{def.fields.find((f) => f.key === c)?.label.replace(/,.*$/, '') ?? c.replace(/([A-Z])/g, ' $1').toLowerCase()}</TableCell>
                ))}
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {list.map((row) => (
                <TableRow key={row.id}>
                  {def.columns.map((c) => (
                    <TableCell key={c}>{cell(row[c])}</TableCell>
                  ))}
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {writable && (
                      <Button size="small" onClick={() => open(row)}>
                        Edit
                      </Button>
                    )}
                    {def.name === 'channels' && (
                      <Button size="small" onClick={() => openBands(row)}>
                        Fault bands
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      </Paper>

      <Dialog open={editing !== undefined} onClose={() => setEditing(undefined)} fullWidth maxWidth="sm">
        <DialogTitle>{editing === null ? `Add to ${def.title.toLowerCase()}` : `Change ${cell(editing?.tag ?? editing?.code)}`}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {error !== null && <Alert severity="error">{error}</Alert>}
            {def.fields.map((f) => {
              const disabled = editing !== null && f.createOnly === true;
              const common = { key: f.key, label: f.label, required: f.required, disabled, value: form[f.key] ?? '', onChange: (e: { target: { value: string } }) => setForm({ ...form, [f.key]: e.target.value }) };
              if (f.kind === 'enum' || f.kind === 'bool' || f.kind === 'ref') {
                const options: [string, string][] =
                  f.kind === 'bool'
                    ? [
                        ['true', 'Yes'],
                        ['false', 'No'],
                      ]
                    : f.kind === 'enum'
                      ? (f.options ?? []).map((o) => [o, o])
                      : (rows[f.ref as RefName] ?? []).map((r) => [String(r.id), refLabel(r)]);
                return (
                  <TextField select {...common}>
                    {!f.required && f.kind !== 'bool' && <MenuItem value="">None</MenuItem>}
                    {options.map(([v, l]) => (
                      <MenuItem key={v} value={v}>
                        {l}
                      </MenuItem>
                    ))}
                  </TextField>
                );
              }
              return <TextField {...common} type={f.kind === 'date' ? 'date' : 'text'} InputLabelProps={f.kind === 'date' ? { shrink: true } : undefined} />;
            })}
            <TextField label="Reason (kept in the configuration history)" value={reason} onChange={(e) => setReason(e.target.value)} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditing(undefined)}>Cancel</Button>
          <Button variant="contained" onClick={save}>
            Save
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={bandsFor !== null} onClose={() => setBandsFor(null)} fullWidth maxWidth="md">
        <DialogTitle>Fault bands for {cell(bandsFor?.tag)}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Typography color="text.secondary">
              The gateway sends a reading inside a fault band as no value with BAD quality. A change needs a second person to approve it. Starts from NAMUR NE 43 when the channel has no bands.
            </Typography>
            {error !== null && <Alert severity="error">{error}</Alert>}
            {bands.map((b, i) => (
              <Stack key={i} direction="row" spacing={1} alignItems="center">
                <TextField select label="Band" value={b.band} onChange={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, band: e.target.value } : x)))} sx={{ minWidth: 160 }}>
                  {BAND_NAMES.map((n) => (
                    <MenuItem key={n} value={n}>
                      {n.replace(/_/g, ' ')}
                    </MenuItem>
                  ))}
                </TextField>
                {(['maLow', 'maHigh'] as const).map((k) => (
                  <TextField
                    key={k}
                    label={k === 'maLow' ? 'From mA' : 'To mA'}
                    value={String(b[k])}
                    onChange={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, [k]: Number(e.target.value) } : x)))}
                    sx={{ width: 110 }}
                  />
                ))}
                <TextField select label="Source" value={b.source} onChange={(e) => setBands(bands.map((x, j) => (j === i ? { ...x, source: e.target.value } : x)))}>
                  <MenuItem value="namur_ne43">NAMUR NE 43</MenuItem>
                  <MenuItem value="datasheet">Datasheet</MenuItem>
                </TextField>
                <IconButton aria-label="Remove band" onClick={() => setBands(bands.filter((_x, j) => j !== i))}>
                  x
                </IconButton>
              </Stack>
            ))}
            <Box>
              <Button onClick={() => setBands([...bands, { band: 'fault', maLow: 0, maHigh: 1, source: 'datasheet' }])}>Add a band</Button>
            </Box>
            <TextField label="Reason" required value={reason} onChange={(e) => setReason(e.target.value)} />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setBandsFor(null)}>Cancel</Button>
          {can('device.manage') && (
            <Button variant="contained" onClick={sendBands}>
              Send for approval
            </Button>
          )}
        </DialogActions>
      </Dialog>
    </Layout>
  );
}
