import { Box, Typography } from '@mui/material';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatNumber, PRIORITY_STYLE, QUALITY_LABEL, type Priority } from '../lib/display';
import { badSpans, nearestIndex, niceTicks, segments, timeTicks, yDomain, type TrendSample } from '../lib/trend';

/** Chart colors (dataviz reference palette: series slot 1, status warning, text and grid inks). */
const C = {
  series: '#257de0',
  grid: '#e7e7e7',
  axis: '#666666',
  ink: '#191919',
  shade: '#fbb315',
};

export interface Setpoint {
  value: number;
  label: string;
  priority: Priority;
}

interface Props {
  samples: TrendSample[];
  from: number;
  to: number;
  unit: string;
  rangeMin: number;
  rangeMax: number;
  setpoints: Setpoint[];
  /** Longest time between samples that is still drawn as one line. */
  maxGapMs: number;
  /** How long one sample stands for: the bucket size, or the stale timeout for raw rows. */
  stepMs: number;
  aggregated: boolean;
  /** Shown at reduced opacity while new data loads, so the frame does not jump. */
  loading?: boolean;
  label: string;
}

const HEIGHT = 300;
const M = { top: 26, right: 120, bottom: 28, left: 52 };

const timeLabel = (t: number, span: number) =>
  new Date(t).toLocaleString(undefined, span > 2 * 86_400_000 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });

/**
 * One channel over time. The value is a 2px line, bucket minimum and maximum a
 * 10% band, setpoints labelled rules, and spans where readings were not GOOD a
 * shaded wash. Pointer and arrow keys move a crosshair with a readout.
 */
export function TrendChart(p: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [cursor, setCursor] = useState<number | null>(null);

  useEffect(() => {
    const el = wrap.current;
    if (el === null) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(320, Math.floor(e?.contentRect.width ?? 800))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const plotW = width - M.left - M.right;
  const plotH = HEIGHT - M.top - M.bottom;
  const [y0, y1] = useMemo(() => yDomain(p.samples, p.setpoints.map((s) => s.value), p.rangeMin, p.rangeMax), [p.samples, p.setpoints, p.rangeMin, p.rangeMax]);
  const x = (t: number) => M.left + ((t - p.from) / (p.to - p.from)) * plotW;
  const y = (v: number) => M.top + plotH - ((Math.min(Math.max(v, y0), y1) - y0) / (y1 - y0)) * plotH;
  const runs = useMemo(() => segments(p.samples, p.maxGapMs), [p.samples, p.maxGapMs]);
  const spans = useMemo(() => badSpans(p.samples, p.stepMs), [p.samples, p.stepMs]);
  const yTicks = niceTicks(y0, y1, 5);
  const xTicks = timeTicks(p.from, p.to, Math.max(2, Math.floor(plotW / 110)));
  const span = p.to - p.from;

  const line = (run: TrendSample[]) => run.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(s.t).toFixed(1)},${y(s.v as number).toFixed(1)}`).join('');
  const band = (run: TrendSample[]) =>
    run.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(s.t).toFixed(1)},${y(s.hi ?? (s.v as number)).toFixed(1)}`).join('') +
    [...run].reverse().map((s) => `L${x(s.t).toFixed(1)},${y(s.lo ?? (s.v as number)).toFixed(1)}`).join('') +
    'Z';

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const t = p.from + ((e.clientX - r.left - M.left) / plotW) * (p.to - p.from);
    const i = nearestIndex(p.samples, t);
    setCursor(i < 0 ? null : i);
  };
  const key = (e: KeyboardEvent) => {
    if (p.samples.length === 0) return;
    const step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') setCursor((c) => Math.max(0, (c ?? p.samples.length) - step));
    else if (e.key === 'ArrowRight') setCursor((c) => Math.min(p.samples.length - 1, (c ?? -1) + step));
    else if (e.key === 'Home') setCursor(0);
    else if (e.key === 'End') setCursor(p.samples.length - 1);
    else if (e.key === 'Escape') setCursor(null);
    else return;
    e.preventDefault();
  };

  const cur = cursor === null ? undefined : p.samples[cursor];
  const tipLeft = cur === undefined ? 0 : x(cur.t);

  return (
    <Box ref={wrap} sx={{ position: 'relative', opacity: p.loading === true ? 0.5 : 1, transition: 'opacity 150ms' }}>
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`${p.label}. Use the left and right arrow keys to read values.`}
        tabIndex={0}
        onPointerMove={move}
        onPointerLeave={() => setCursor(null)}
        onKeyDown={key}
        onBlur={() => setCursor(null)}
        style={{ display: 'block', outlineOffset: 2, touchAction: 'pan-y' }}
      >
        {/* Grid and value axis */}
        {yTicks.map((v) => (
          <g key={`y${v}`}>
            <line x1={M.left} x2={M.left + plotW} y1={y(v)} y2={y(v)} stroke={C.grid} strokeWidth={1} />
            <text x={M.left - 8} y={y(v)} dy="0.32em" textAnchor="end" fontSize={11} fill={C.axis} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {formatNumber(v)}
            </text>
          </g>
        ))}
        <text x={M.left} y={12} textAnchor="start" fontSize={11} fill={C.axis}>
          {p.unit}
        </text>
        {/* Setpoints above the axis are named, not drawn, so they do not flatten the data. */}
        {p.setpoints.some((s) => s.value > y1) && (
          <text x={M.left + plotW} y={12} textAnchor="end" fontSize={11} fill={C.axis}>
            {'Above this chart: ' +
              p.setpoints
                .filter((s) => s.value > y1)
                .sort((a, b) => a.value - b.value)
                .map((s) => `${s.label} ${formatNumber(s.value)}`)
                .join(', ')}
          </text>
        )}
        {xTicks.map((t) => (
          <text key={`x${t}`} x={x(t)} y={HEIGHT - 8} textAnchor="middle" fontSize={11} fill={C.axis} style={{ fontVariantNumeric: 'tabular-nums' }}>
            {timeLabel(t, span)}
          </text>
        ))}

        {/* Readings that were not GOOD */}
        {spans.map((s) => (
          <rect
            key={`q${s.start}`}
            x={Math.max(M.left, x(s.start))}
            width={Math.max(1, Math.min(M.left + plotW, x(s.end)) - Math.max(M.left, x(s.start)))}
            y={M.top}
            height={plotH}
            fill={C.shade}
            fillOpacity={0.22}
          />
        ))}

        {/* Setpoints, labelled at the right so the priority is never color alone */}
        {p.setpoints
          .filter((s) => s.value >= y0 && s.value <= y1)
          .map((s, i) => (
            <g key={`sp${i}`}>
              <line x1={M.left} x2={M.left + plotW} y1={y(s.value)} y2={y(s.value)} stroke={PRIORITY_STYLE[s.priority].color} strokeWidth={1} strokeDasharray="6 4" />
              <text x={M.left + plotW + 6} y={y(s.value)} dy="0.32em" fontSize={11} fill={C.ink}>
                {s.label} {formatNumber(s.value)}
              </text>
            </g>
          ))}

        {/* Value */}
        {p.aggregated && runs.map((r, i) => <path key={`b${i}`} d={band(r)} fill={C.series} fillOpacity={0.1} stroke="none" />)}
        {runs.map((r, i) =>
          r.length === 1 ? (
            <circle key={`p${i}`} cx={x((r[0] as TrendSample).t)} cy={y((r[0] as TrendSample).v as number)} r={2} fill={C.series} />
          ) : (
            <path key={`l${i}`} d={line(r)} fill="none" stroke={C.series} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ),
        )}

        {/* Crosshair */}
        {cur !== undefined && (
          <g pointerEvents="none">
            <line x1={tipLeft} x2={tipLeft} y1={M.top} y2={M.top + plotH} stroke={C.axis} strokeWidth={1} />
            {cur.v !== null && <circle cx={tipLeft} cy={y(cur.v)} r={4} fill={C.series} stroke="#ffffff" strokeWidth={2} />}
          </g>
        )}
      </svg>
      {cur !== undefined && (
        <Box
          role="status"
          sx={{
            position: 'absolute',
            top: M.top,
            left: tipLeft > width / 2 ? undefined : tipLeft + 12,
            right: tipLeft > width / 2 ? width - tipLeft + 12 : undefined,
            bgcolor: 'background.paper',
            border: 1,
            borderColor: 'divider',
            borderRadius: 1,
            boxShadow: 2,
            px: 1.25,
            py: 0.75,
            pointerEvents: 'none',
            minWidth: 150,
          }}
        >
          <Typography variant="subtitle2" component="p" sx={{ fontWeight: 700 }}>
            {cur.v === null ? 'No usable value' : `${formatNumber(cur.v)} ${p.unit}`}
          </Typography>
          {p.aggregated && cur.lo !== null && cur.hi !== null && (
            <Typography variant="caption" component="p" color="text.secondary">
              Average; range {formatNumber(cur.lo)} to {formatNumber(cur.hi)}
            </Typography>
          )}
          <Typography variant="caption" component="p" color="text.secondary">
            {new Date(cur.t).toLocaleString()}
          </Typography>
          <Typography variant="caption" component="p" color={cur.quality === 'GOOD' ? 'text.secondary' : 'warning.dark'}>
            {p.aggregated
              ? cur.quality === 'GOOD'
                ? `All ${cur.samples ?? 0} readings good`
                : `${cur.good ?? 0} of ${cur.samples ?? 0} readings good; worst: ${QUALITY_LABEL[cur.quality]}`
              : `Quality: ${QUALITY_LABEL[cur.quality]}`}
          </Typography>
        </Box>
      )}
      <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mt: 0.5, ml: `${M.left}px`, flexWrap: 'wrap' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 14, height: 10, bgcolor: C.shade, opacity: 0.45 }} />
          <Typography variant="caption" color="text.secondary">
            Not all readings good
          </Typography>
        </Box>
        {p.aggregated && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Box sx={{ width: 14, height: 10, bgcolor: C.series, opacity: 0.2 }} />
            <Typography variant="caption" color="text.secondary">
              Lowest to highest in each interval
            </Typography>
          </Box>
        )}
        <Typography variant="caption" color="text.secondary">
          Gaps mean no usable reading.
        </Typography>
      </Box>
    </Box>
  );
}
