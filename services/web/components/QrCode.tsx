import { useMemo } from 'react';
import { encodeQr, qrSvgPath } from '../lib/qr';

/** A QR code drawn as SVG, black on white with the standard 4-module quiet zone. */
export function QrCode({ text, size = 220, label }: { text: string; size?: number; label: string }) {
  const qr = useMemo(() => {
    try {
      return encodeQr(text);
    } catch {
      return null;
    }
  }, [text]);
  if (qr === null) return null;
  const n = qr.size + 8;
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges" style={{ display: 'block' }}>
      <rect width={n} height={n} fill="#fff" />
      <path d={qrSvgPath(qr)} fill="#000" />
    </svg>
  );
}
