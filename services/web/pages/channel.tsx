import { Alert, Box, Button, Card, CardContent, Chip, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import { AppLink } from '../components/AppLink';
import { useRouter } from 'next/router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layout } from '../components/Layout';
import { PriorityIcon } from '../components/PriorityIcon';
import { TrendChart, type Setpoint } from '../components/TrendChart';
import { getChannel, getHistory, getLatest, type ChannelDetail, type ChannelLatest } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatNumber, formatReading, PRIORITY_STYLE, QUALITY_LABEL } from '../lib/display';
import { RANGES, TIER_STEP_MS, toSamples, type TrendSample } from '../lib/trend';

const RULE_LABEL: Record<string, string> = {
  HIGH: 'High',
  HIGH_HIGH: 'High high',
  LOW: 'Low',
  LOW_LOW: 'Low low',
  RATE: 'Rate of rise',
  QUALITY: 'Signal quality',
  DISCRETE: 'State',
  SYSTEM: 'System',
};

const DAY = 86_400_000;

/** Channel detail (SDD 12.1): current value, trend with quality shading, alarm rules, calibration. */
export default function ChannelPage() {
  const router = useRouter();
  const { me } = useAuth();
  const id = router.isReady ? Number(router.query.id) : NaN;
  const [detail, setDetail] = useState<ChannelDetail | null>(null);
  const [latest, setLatest] = useState<ChannelLatest | null>(null);
  const [rangeKey, setRangeKey] = useState<(typeof RANGES)[number]['key']>('8h');
  const [hist, setHist] = useState<{ samples: TrendSample[]; tier: 'raw' | '1m' | '15m'; truncated: boolean; from: number; to: number } | null>(null);
  const [loading, setLoading] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (me === null || !Number.isSafeInteger(id)) return;
    getChannel(id)
      .then(setDetail)
      .catch((e: Error) => setError(e.message));
  }, [me, id]);

  const loadHistory = useCallback(async () => {
    const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[1];
    const to = Date.now();
    const from = to - range.ms;
    setLoading(true);
    try {
      const h = await getHistory(id, new Date(from).toISOString(), new Date(to).toISOString());
      setHist({ samples: toSamples(h), tier: h.tier, truncated: h.truncated, from, to });
      setError(null);
    } finally {
      setLoading(false);
    }
  }, [id, rangeKey]);

  const loadLatest = useCallback(async () => {
    if (detail === null) return;
    const r = await getLatest(detail.channel.zone.id);
    setLatest(r.channels.find((c) => c.channelId === id) ?? null);
    setNow(Date.now());
  }, [detail, id]);

  // Short ranges follow the present; long ones are loaded once.
  useEffect(() => {
    if (detail === null) return;
    const run = () => {
      void loadHistory().catch((e: Error) => setError(e.message));
      void loadLatest().catch((e: Error) => setError(e.message));
    };
    run();
    const range = RANGES.find((r) => r.key === rangeKey);
    const every = range !== undefined && range.ms <= DAY ? 15_000 : 300_000;
    const t = setInterval(run, every);
    return () => clearInterval(t);
  }, [detail, rangeKey, loadHistory, loadLatest]);

  const setpoints = useMemo<Setpoint[]>(
    () =>
      (detail?.rules ?? [])
        .filter((r) => r.enabled && r.setpoint !== null && ['HIGH', 'HIGH_HIGH', 'LOW', 'LOW_LOW'].includes(r.ruleType))
        .map((r) => ({ value: r.setpoint as number, label: RULE_LABEL[r.ruleType] ?? r.ruleType, priority: r.priority })),
    [detail],
  );

  if (!Number.isSafeInteger(id) && router.isReady) {
    return (
      <Layout title="Channel">
        <Alert severity="warning">No channel chosen. Open a channel from live values or a floor plan.</Alert>
      </Layout>
    );
  }

  const ch = detail?.channel;
  const reading = latest === null ? null : formatReading(latest, now);
  const calDays = ch?.calibrationDue == null ? null : Math.floor((Date.parse(`${ch.calibrationDue}T00:00:00`) - now) / DAY);
  const stepMs = hist === null ? 1000 : hist.tier === 'raw' ? (ch?.staleTimeoutMs ?? 5000) : TIER_STEP_MS[hist.tier];
  const tableRows = hist === null ? [] : hist.samples.slice(-500).reverse();

  return (
    <Layout title={ch === undefined ? 'Channel' : ch.tag}>
      {error !== null && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
      {ch !== undefined && (
        <>
          <Box sx={{ display: 'grid', gap: 2, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', mb: 2 }}>
            <Card>
              <CardContent>
                <Typography variant="overline" color="text.secondary">
                  Current value
                </Typography>
                <Typography variant="h4" component="p" sx={{ fontWeight: reading?.good === true ? 600 : 400 }}>
                  {reading?.text ?? 'No reading'}
                </Typography>
                {reading?.detail !== undefined && <Typography color="text.secondary">{reading.detail}</Typography>}
                {latest !== null && (
                  <Chip size="small" sx={{ mt: 1 }} label={QUALITY_LABEL[latest.quality]} color={latest.quality === 'GOOD' ? 'success' : 'warning'} variant={latest.quality === 'GOOD' ? 'outlined' : 'filled'} />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Typography variant="overline" color="text.secondary">
                  Channel
                </Typography>
                <Typography>
                  {ch.gas ?? ch.measurementType} in {ch.unit}, range {formatNumber(ch.rangeMin)} to {formatNumber(ch.rangeMax)}
                </Typography>
                {ch.lelBasis !== null && (
                  <Typography variant="body2" color="text.secondary">
                    LEL basis: {ch.lelBasis}
                  </Typography>
                )}
                <Typography variant="body2" color="text.secondary">
                  Zone {ch.zone.code} {ch.zone.name}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  Source: {ch.source === 'safety_system' ? 'safety controller (read only)' : 'gateway'}, every {ch.scanMs / 1000} s
                </Typography>
              </CardContent>
            </Card>
            <Card>
              <CardContent>
                <Typography variant="overline" color="text.secondary">
                  Device
                </Typography>
                <Typography sx={{ fontFamily: 'monospace' }}>{ch.device.tag}</Typography>
                <Typography variant="body2" color="text.secondary">
                  {[ch.device.manufacturer, ch.device.model, ch.device.technology].filter((v) => v !== null).join(', ') || 'No details recorded'}
                </Typography>
                {ch.device.safetyFunction && (
                  <Typography variant="body2" color="text.secondary">
                    Wired to the safety controller. IGPMS alarms on it are advisory.
                  </Typography>
                )}
                <Typography variant="body2" sx={{ mt: 1 }} color={calDays !== null && calDays < 0 ? 'error' : calDays !== null && calDays <= 14 ? 'warning.dark' : 'text.secondary'}>
                  {ch.calibrationDue === null
                    ? 'No calibration date recorded'
                    : calDays !== null && calDays < 0
                      ? `Calibration overdue since ${ch.calibrationDue}`
                      : `Calibration due ${ch.calibrationDue}${calDays !== null && calDays <= 14 ? ` (${calDays} days)` : ''}`}
                </Typography>
              </CardContent>
            </Card>
          </Box>

          <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mb: 1, flexWrap: 'wrap' }}>
            <ToggleButtonGroup size="small" exclusive value={rangeKey} onChange={(_e, v: typeof rangeKey | null) => v !== null && setRangeKey(v)} aria-label="Time range">
              {RANGES.map((r) => (
                <ToggleButton key={r.key} value={r.key}>
                  {r.label}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            {hist !== null && (
              <Typography variant="body2" color="text.secondary">
                {hist.tier === 'raw' ? 'Every reading' : hist.tier === '1m' ? '1-minute averages' : '15-minute averages'}
                {hist.truncated && '; too many points, the newest are cut off'}
              </Typography>
            )}
            <Box sx={{ flex: 1 }} />
            <Button size="small" onClick={() => setShowTable((v) => !v)}>
              {showTable ? 'Hide table' : 'Show as table'}
            </Button>
            <Button size="small" component={AppLink} href={`/history/?channelId=${ch.id}`}>
              Alarm history
            </Button>
          </Box>
          <Paper sx={{ p: 1.5, mb: 2 }}>
            {hist === null ? (
              <Typography color="text.secondary">Loading trend...</Typography>
            ) : hist.samples.length === 0 ? (
              <Typography color="text.secondary">No readings in this period.</Typography>
            ) : (
              <TrendChart
                samples={hist.samples}
                from={hist.from}
                to={hist.to}
                unit={ch.unit}
                rangeMin={ch.rangeMin}
                rangeMax={ch.rangeMax}
                setpoints={setpoints}
                maxGapMs={hist.tier === 'raw' ? ch.staleTimeoutMs : stepMs * 1.5}
                stepMs={stepMs}
                aggregated={hist.tier !== 'raw'}
                loading={loading}
                label={`${ch.tag} trend over ${RANGES.find((r) => r.key === rangeKey)?.label ?? ''}`}
              />
            )}
          </Paper>

          {showTable && hist !== null && (
            <TableContainer component={Paper} sx={{ mb: 2, maxHeight: 400 }}>
              <Table size="small" stickyHeader aria-label="Trend values">
                <TableHead>
                  <TableRow>
                    <TableCell>Time</TableCell>
                    <TableCell align="right">{hist.tier === 'raw' ? 'Value' : 'Average'}</TableCell>
                    {hist.tier !== 'raw' && <TableCell align="right">Lowest</TableCell>}
                    {hist.tier !== 'raw' && <TableCell align="right">Highest</TableCell>}
                    <TableCell>Quality</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {tableRows.map((s) => (
                    <TableRow key={s.t}>
                      <TableCell>{new Date(s.t).toLocaleString()}</TableCell>
                      <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>{s.v === null ? '-' : formatNumber(s.v)}</TableCell>
                      {hist.tier !== 'raw' && <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>{s.lo === null ? '-' : formatNumber(s.lo)}</TableCell>}
                      {hist.tier !== 'raw' && <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>{s.hi === null ? '-' : formatNumber(s.hi)}</TableCell>}
                      <TableCell>
                        {hist.tier === 'raw' ? QUALITY_LABEL[s.quality] : s.quality === 'GOOD' ? 'All good' : `${s.good ?? 0} of ${s.samples ?? 0} good; worst ${QUALITY_LABEL[s.quality]}`}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {hist.samples.length > 500 && (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', p: 1 }}>
                  The newest 500 of {hist.samples.length} rows.
                </Typography>
              )}
            </TableContainer>
          )}

          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>
            Alarm rules
          </Typography>
          <TableContainer component={Paper}>
            <Table size="small" aria-label="Alarm rules">
              <TableHead>
                <TableRow>
                  <TableCell>Priority</TableCell>
                  <TableCell>Type</TableCell>
                  <TableCell align="right">Setpoint</TableCell>
                  <TableCell>Message</TableCell>
                  <TableCell>Operator action</TableCell>
                  <TableCell>Notes</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {detail?.rules.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6}>No alarm rules on this channel.</TableCell>
                  </TableRow>
                )}
                {detail?.rules.map((r) => (
                  <TableRow key={r.id} sx={{ opacity: r.enabled ? 1 : 0.6 }}>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <PriorityIcon priority={r.priority} />
                        {PRIORITY_STYLE[r.priority].label}
                      </Box>
                    </TableCell>
                    <TableCell>{RULE_LABEL[r.ruleType] ?? r.ruleType}</TableCell>
                    <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                      {r.setpoint !== null
                        ? `${formatNumber(r.setpoint)} ${ch.unit}`
                        : r.ratePerMin !== null
                          ? `${formatNumber(r.ratePerMin)} ${ch.unit}/min over ${r.rateWindowS ?? 0} s`
                          : '-'}
                      {r.deadband !== null && r.deadband > 0 && (
                        <Typography variant="caption" component="span" color="text.secondary" sx={{ display: 'block' }}>
                          clears {formatNumber(r.deadband)} back
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>{r.message}</TableCell>
                    <TableCell>{r.operatorAction}</TableCell>
                    <TableCell>
                      {[
                        !r.enabled && 'disabled',
                        r.latching && 'latching',
                        r.advisory && 'advisory',
                        r.onDelayMs > 0 && `on delay ${r.onDelayMs / 1000} s`,
                        r.source === 'safety_system' && 'from the safety controller',
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}
    </Layout>
  );
}
