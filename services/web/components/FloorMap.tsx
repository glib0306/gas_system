import { Box, GlobalStyles } from '@mui/material';
import type * as Leaflet from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import { floorPlanUrl, type FloorDetail } from '../lib/api';
import { PRIORITY_STYLE } from '../lib/display';
import { labelPoint, planExtent, toLatLng, type DeviceMarker } from '../lib/plan';

export type ZoneState = 'clear' | 'alarm' | 'degraded' | 'empty';

/** Status colors (dataviz reference status palette); every one also has a text label. */
const ZONE_STYLE: Record<ZoneState, { color: string; label: string; fill: number }> = {
  alarm: { color: '#dc3c3d', label: 'Alarm', fill: 0.18 },
  degraded: { color: '#fbb315', label: 'Not all readings good', fill: 0.14 },
  clear: { color: '#0aac23', label: 'Clear', fill: 0.06 },
  empty: { color: '#9c9c9c', label: 'No channels', fill: 0.04 },
};
const MARKER_BORDER = { alarm: '', fault: '#fbb315', good: '#9c9c9c', none: '#cfcfcf' } as const;

interface Props {
  detail: FloorDetail;
  markers: ReadonlyMap<number, DeviceMarker>;
  zoneStates: ReadonlyMap<number, ZoneState>;
  onOpenChannel: (channelId: number) => void;
  height?: number;
}

/** Text-only element: names and tags come from the database, so never through innerHTML. */
function el(cls: string, lines: string[]): HTMLElement {
  const div = document.createElement('div');
  div.className = cls;
  lines.forEach((t, i) => {
    const s = document.createElement(i === 0 ? 'strong' : 'span');
    s.textContent = t;
    div.appendChild(s);
  });
  return div;
}

/**
 * Floor plan map (SDD 12.3): the plan image as the map layer, zone outlines
 * colored and labelled by state, and a marker per positioned device with its
 * reading. Leaflet's flat CRS, no tiles, no requests off site.
 */
export function FloorMap({ detail, markers, zoneStates, onOpenChannel, height = 560 }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<Leaflet.Map | null>(null);
  const layer = useRef<Leaflet.LayerGroup | null>(null);
  const lib = useRef<typeof Leaflet | null>(null);
  const [ready, setReady] = useState(0);
  const open = useRef(onOpenChannel);
  open.current = onOpenChannel;

  const extent = planExtent(detail.floor.plan, detail.zones, detail.devices);
  const floorId = detail.floor.id;
  const hasPlan = detail.floor.plan !== null;
  const w = extent?.width ?? 0;
  const h = extent?.height ?? 0;

  // One map per floor.
  useEffect(() => {
    if (box.current === null || extent === null) return;
    let cancelled = false;
    void import('leaflet').then((mod) => {
      if (cancelled || box.current === null) return;
      const L = ((mod as unknown as { default?: typeof Leaflet }).default ?? mod) as typeof Leaflet;
      lib.current = L;
      const bounds = L.latLngBounds([0, 0], [h, w]);
      const m = L.map(box.current, { crs: L.CRS.Simple, minZoom: -5, maxZoom: 3, zoomSnap: 0.25, attributionControl: false, maxBounds: bounds.pad(0.25) });
      if (hasPlan) L.imageOverlay(floorPlanUrl(floorId), bounds, { alt: `Floor plan of ${detail.floor.name}` }).addTo(m);
      else L.rectangle(bounds, { color: '#cfcfcf', weight: 1, fill: false, interactive: false }).addTo(m);
      m.fitBounds(bounds);
      // Zone labels sit below the detector markers (marker pane is 600), so they never hide one.
      const pane = m.createPane('igpms-zone-labels');
      pane.style.zIndex = '550';
      pane.style.pointerEvents = 'none';
      layer.current = L.layerGroup().addTo(m);
      map.current = m;
      setReady((n) => n + 1);
    });
    return () => {
      cancelled = true;
      map.current?.remove();
      map.current = null;
      layer.current = null;
    };
    // The extent comes from the floor; a new floor id or size rebuilds the map.
  }, [floorId, hasPlan, w, h]);

  // Overlays follow the live data.
  useEffect(() => {
    const L = lib.current;
    const g = layer.current;
    if (L === null || g === null) return;
    g.clearLayers();
    for (const z of detail.zones) {
      if (z.points === null) continue;
      const st = ZONE_STYLE[zoneStates.get(z.id) ?? 'empty'];
      const poly = L.polygon(
        z.points.map(([x, y]) => toLatLng(x, y, h)),
        { color: st.color, weight: 2, fillColor: st.color, fillOpacity: st.fill, interactive: false },
      );
      g.addLayer(poly);
      const [lx, ly] = labelPoint(z.points);
      g.addLayer(
        L.tooltip({ permanent: true, direction: 'right', offset: [4, 22], className: 'igpms-zone-label', interactive: false, pane: 'igpms-zone-labels' })
          .setLatLng(toLatLng(lx, ly, h))
          .setContent(el('', [`${z.code} ${z.name}`, st.label])),
      );
    }
    for (const d of detail.devices) {
      if (d.x === null || d.y === null) continue;
      const mk = markers.get(d.id);
      if (mk === undefined) continue;
      const lines = mk.kind === 'alarm' && mk.priority !== undefined ? [`${PRIORITY_STYLE[mk.priority].label} alarm`, mk.text, d.tag] : [mk.text, d.tag];
      const node = el(`igpms-marker igpms-marker-${mk.kind}${mk.unacked ? ' igpms-marker-unacked' : ''}`, lines);
      node.style.borderColor = mk.kind === 'alarm' && mk.priority !== undefined ? PRIORITY_STYLE[mk.priority].color : MARKER_BORDER[mk.kind];
      const marker = L.marker(toLatLng(d.x, d.y, h), {
        icon: L.divIcon({ html: node, className: 'igpms-marker-host', iconSize: undefined, iconAnchor: [0, 0] }),
        keyboard: mk.channelId !== undefined,
        interactive: mk.channelId !== undefined,
        title: lines.join(', '),
        riseOnHover: true,
        zIndexOffset: mk.kind === 'alarm' ? 1000 : mk.kind === 'fault' ? 500 : 0,
      });
      if (mk.channelId !== undefined) {
        const id = mk.channelId;
        marker.on('click', () => open.current(id));
      }
      g.addLayer(marker);
    }
  }, [ready, detail, markers, zoneStates, h]);

  if (extent === null) return null;
  return (
    <>
      <GlobalStyles
        styles={{
          '.igpms-marker-host': { background: 'none', border: 'none' },
          '.igpms-marker': {
            transform: 'translate(-50%, -50%)',
            display: 'inline-flex',
            flexDirection: 'column',
            alignItems: 'center',
            whiteSpace: 'nowrap',
            background: '#ffffff',
            color: '#191919',
            border: '2px solid',
            borderRadius: 6,
            padding: '2px 6px',
            font: '12px/1.3 system-ui, "Segoe UI", Roboto, Arial, sans-serif',
            boxShadow: '0 1px 3px rgba(0,0,0,0.3)',
            cursor: 'pointer',
          },
          '.igpms-marker span': { color: '#666666', fontSize: 10, fontFamily: 'monospace' },
          '.igpms-marker strong': { fontWeight: 700 },
          '.igpms-marker-alarm': { borderWidth: 3 },
          '@keyframes igpms-flash': { '0%, 49%': { background: '#ffe0e0' }, '50%, 100%': { background: '#ffffff' } },
          '.igpms-marker-unacked': { animation: 'igpms-flash 1s step-end infinite' },
          '@media (prefers-reduced-motion: reduce)': { '.igpms-marker-unacked': { animation: 'none', background: '#ffe0e0' } },
          '.igpms-zone-label': {
            background: 'rgba(255,255,255,0.85)',
            border: 'none',
            boxShadow: 'none',
            color: '#191919',
            textAlign: 'center',
            padding: '1px 4px',
          },
          '.igpms-zone-label::before': { display: 'none' },
          '.igpms-zone-label span': { display: 'block', color: '#666666', fontSize: 11 },
          '.leaflet-marker-icon:focus-visible .igpms-marker, .leaflet-marker-icon:focus .igpms-marker': { outline: '3px solid #257de0', outlineOffset: 2 },
        }}
      />
      <Box ref={box} sx={{ height, borderRadius: 1, border: 1, borderColor: 'divider', bgcolor: '#fafafa' }} />
    </>
  );
}
