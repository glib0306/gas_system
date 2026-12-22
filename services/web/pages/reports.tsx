import { Alert, Box, Button, Grid, MenuItem, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { PRIORITIES, alarmReportUrl, getAlarmReport, type AlarmReport } from '../lib/admin';
import { useAuth } from '../lib/auth';
import { REPORT_KINDS, cellText, getReport, reportUrl, type TabularReport } from '../lib/system';

const DAY = 86_400_000;
const PRESETS = [
  { key: '1d', label: 'Last 24 hours', ms: DAY },
  { key: '7d', label: 'Last 7 days', ms: 7 * DAY },
  { key: '30d', label: 'Last 30 days', ms: 30 * DAY },
  { key: '90d', label: 'Last 90 days', ms: 90 * DAY },
];

const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
const secs = (v: number | null) => (v === null ? '-' : v < 120 ? `${v} s` : `${Math.round(v / 6) / 10} min`);

/** A figure with what it means, and whether it meets the usual ISA-18.2 target. */
function Figure({ label, value, note, bad }: { label: string; value: string | number; note: string; bad?: boolean }) {
  return (
    <Paper sx={{ p: 2, height: '100%', borderLeft: 4, borderColor: bad ? 'error.main' : 'success.main' }}>
      <Typography variant="overline" color="text.secondary">
        {label}
      </Typography>
      <Typography variant="h4" component="p">
        {value}
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {note}
      </Typography>
    </Paper>
  );
}

/** The report types after the alarm report: a summary, then one table per section. */
function TabularView({ report }: { report: TabularReport }) {
  return (
    <>
      <Grid container spacing={2} sx={{ mb: 3 }}>
        {report.summary.map(([label, value]) => (
          <Grid item xs={12} sm={6} md={3} key={label}>
            <Paper sx={{ p: 2, height: '100%' }}>
              <Typography variant="overline" color="text.secondary" component="p" sx={{ lineHeight: 1.4 }}>
                {label}
              </Typography>
              <Typography variant="h5" component="p">
                {cellText(value)}
              </Typography>
            </Paper>
          </Grid>
        ))}
      </Grid>
      {report.sections.map((sec) => (
        <Box key={sec.title} sx={{ mb: 3 }}>
          <Typography variant="h6" component="h2" gutterBottom>
            {sec.title}
          </Typography>
          {sec.rows.length === 0 ? (
            <Typography>None.</Typography>
          ) : (
            <TableContainer component={Paper} sx={{ maxHeight: 600 }}>
              <Table size="small" stickyHeader aria-label={sec.title}>
                <TableHead>
                  <TableRow>
                    {sec.columns.map((c) => (
                      <TableCell key={c}>{c}</TableCell>
                    ))}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {sec.rows.map((row, i) => (
                    <TableRow key={i}>
                      {row.map((v, j) => (
                        <TableCell key={j} align={typeof v === 'number' ? 'right' : 'left'}>
                          {cellText(v)}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </Box>
      ))}
      {report.notes.map((n) => (
        <Typography key={n} variant="body2" color="text.secondary">
          {n}
        </Typography>
      ))}
    </>
  );
}

/**
 * Reports (SRS FR-015). The alarm system performance report (SRS Module 06). Targets in the notes are
 * the common ISA-18.2 / EEMUA 191 figures for one operator console.
 */
export default function ReportsPage() {
  const { me, can } = useAuth();
  const [preset, setPreset] = useState('7d');
  const [kind, setKind] = useState('alarms');
  const [tabular, setTabular] = useState<TabularReport | null>(null);
  const kinds = REPORT_KINDS.filter((k) => k.extraPerm === undefined || can(k.extraPerm));
  const [report, setReport] = useState<AlarmReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);

  useEffect(() => {
    if (me === null || !can('report.view')) return;
    const to = new Date();
    const ms = PRESETS.find((p) => p.key === preset)?.ms ?? 7 * DAY;
    const r = { from: new Date(to.getTime() - ms).toISOString(), to: to.toISOString() };
    setRange(r);
    setError(null);
    setReport(null);
    setTabular(null);
    (kind === 'alarms' ? getAlarmReport(r.from, r.to).then(setReport) : getReport(kind, r.from, r.to).then(setTabular)).catch((e: Error) => setError(e.message));
  }, [me, can, preset, kind]);

  if (me !== null && !can('report.view')) {
    return (
      <Layout title="Reports">
        <Alert severity="warning">You do not have permission to view reports.</Alert>
      </Layout>
    );
  }

  return (
    <Layout title="Reports">
      <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mb: 2, flexWrap: 'wrap' }}>
        <TextField select size="small" label="Report" value={kind} onChange={(e) => setKind(e.target.value)} sx={{ minWidth: 280 }}>
          {kinds.map((k) => (
            <MenuItem key={k.key} value={k.key}>
              {k.label}
            </MenuItem>
          ))}
        </TextField>
        <TextField select size="small" label="Period" value={preset} onChange={(e) => setPreset(e.target.value)} sx={{ minWidth: 200 }}>
          {PRESETS.map((p) => (
            <MenuItem key={p.key} value={p.key}>
              {p.label}
            </MenuItem>
          ))}
        </TextField>
        {range !== null && (
          <Button component="a" href={kind === 'alarms' ? alarmReportUrl(range.from, range.to, 'csv') : reportUrl(kind, range.from, range.to)} download variant="outlined">
            Download CSV
          </Button>
        )}
        {(report ?? tabular) !== null && (
          <Typography variant="body2" color="text.secondary">
            {new Date((report ?? tabular)!.from).toLocaleString()} to {new Date((report ?? tabular)!.to).toLocaleString()}
          </Typography>
        )}
      </Box>
      {error !== null && <Alert severity="error">{error}</Alert>}
      {tabular !== null && <TabularView report={tabular} />}
      {report !== null && (
        <>
          <Grid container spacing={2} sx={{ mb: 3 }}>
            <Grid item xs={12} sm={6} md={3}>
              <Figure label="Alarms" value={report.total} note={`${report.perHour} per hour`} />
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <Figure label="Average per 10 minutes" value={report.per10Min.average} note="Target: 1 or fewer" bad={report.per10Min.average > 1} />
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <Figure
                label="Busiest 10 minutes"
                value={report.per10Min.peak}
                note={report.per10Min.peakAt === null ? 'No alarms' : `From ${new Date(report.per10Min.peakAt).toLocaleString()}`}
                bad={report.per10Min.peak > 10}
              />
            </Grid>
            <Grid item xs={12} sm={6} md={3}>
              <Figure
                label="Time in flood"
                value={pct(report.per10Min.floodShare)}
                note={`${report.per10Min.floodPeriods} periods with more than 10 alarms. Target: under 1%`}
                bad={report.per10Min.floodShare >= 0.01}
              />
            </Grid>
          </Grid>

          <Typography variant="h6" component="h2" gutterBottom>
            By priority
          </Typography>
          <TableContainer component={Paper} sx={{ mb: 3, maxWidth: 900 }}>
            <Table size="small" aria-label="Alarms by priority">
              <TableHead>
                <TableRow>
                  <TableCell>Priority</TableCell>
                  <TableCell align="right">Alarms</TableCell>
                  <TableCell align="right">Share</TableCell>
                  <TableCell align="right">Median time to acknowledge</TableCell>
                  <TableCell align="right">90% acknowledged within</TableCell>
                  <TableCell align="right">Not acknowledged</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {PRIORITIES.map((p) => {
                  const b = report.byPriority[p];
                  return (
                    <TableRow key={p}>
                      <TableCell>
                        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                          <PriorityIcon priority={p} />
                          {p}
                        </Box>
                      </TableCell>
                      <TableCell align="right">{b.count}</TableCell>
                      <TableCell align="right">{pct(b.share)}</TableCell>
                      <TableCell align="right">{secs(b.ackMedianS)}</TableCell>
                      <TableCell align="right">{secs(b.ackP90S)}</TableCell>
                      <TableCell align="right">{b.unacked}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </TableContainer>

          <Grid container spacing={3}>
            <Grid item xs={12} lg={6}>
              <Typography variant="h6" component="h2" gutterBottom>
                Most frequent alarms
              </Typography>
              <Typography variant="body2" color="text.secondary" gutterBottom>
                The top 10 usually make up most of the load. Review their setpoints and delays first.
              </Typography>
              <TableContainer component={Paper}>
                <Table size="small" aria-label="Most frequent alarms">
                  <TableHead>
                    <TableRow>
                      <TableCell>Channel</TableCell>
                      <TableCell>Alarm</TableCell>
                      <TableCell align="right">Count</TableCell>
                      <TableCell align="right">Share</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {report.topRules.map((t) => (
                      <TableRow key={t.ruleId}>
                        <TableCell sx={{ fontFamily: 'monospace' }}>{t.tag ?? '-'}</TableCell>
                        <TableCell>{t.message}</TableCell>
                        <TableCell align="right">{t.count}</TableCell>
                        <TableCell align="right">{pct(t.share)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            </Grid>
            <Grid item xs={12} lg={6}>
              <Typography variant="h6" component="h2" gutterBottom>
                Chattering alarms
              </Typography>
              <Typography variant="body2" color="text.secondary" gutterBottom>
                Raised 3 or more times within a minute. A deadband or delay change usually fixes these.
              </Typography>
              {report.chattering.length === 0 ? (
                <Typography>None.</Typography>
              ) : (
                <TableContainer component={Paper} sx={{ mb: 3 }}>
                  <Table size="small" aria-label="Chattering alarms">
                    <TableHead>
                      <TableRow>
                        <TableCell>Channel</TableCell>
                        <TableCell>Alarm</TableCell>
                        <TableCell align="right">Bursts</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {report.chattering.map((c) => (
                        <TableRow key={c.ruleId}>
                          <TableCell sx={{ fontFamily: 'monospace' }}>{c.tag ?? '-'}</TableCell>
                          <TableCell>{c.message}</TableCell>
                          <TableCell align="right">{c.bursts}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
              <Typography variant="h6" component="h2" gutterBottom sx={{ mt: 2 }}>
                Stale alarms
              </Typography>
              <Typography variant="body2" color="text.secondary" gutterBottom>
                Open for more than 24 hours at the end of the period. {report.shelved} alarms were shelved in the period.
              </Typography>
              {report.stale.length === 0 ? (
                <Typography>None.</Typography>
              ) : (
                <TableContainer component={Paper}>
                  <Table size="small" aria-label="Stale alarms">
                    <TableHead>
                      <TableRow>
                        <TableCell>Channel</TableCell>
                        <TableCell>Alarm</TableCell>
                        <TableCell>Priority</TableCell>
                        <TableCell align="right">Open (hours)</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {report.stale.map((s) => (
                        <TableRow key={s.id}>
                          <TableCell sx={{ fontFamily: 'monospace' }}>{s.tag ?? '-'}</TableCell>
                          <TableCell>{s.message}</TableCell>
                          <TableCell>{s.priority}</TableCell>
                          <TableCell align="right">{s.openHours}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}
            </Grid>
          </Grid>
        </>
      )}
    </Layout>
  );
}
