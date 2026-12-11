/**
 * A QR code drawn on this device from a string — no network call, no image
 * service, nothing leaves the tablet (onboarding proposal §3.4). The encoder
 * (`uqr`, MIT, no dependencies) returns a boolean matrix; this draws it as one
 * SVG path of dark squares, so no markup string is ever injected.
 *
 * Black on white with the standard four-module quiet zone, whatever the
 * theme: a phone camera reads that combination reliably and little else.
 */
import { useMemo, type ReactNode } from 'react';
import { encode } from 'uqr';

export interface QrCodeProps {
  readonly value: string;
  /** Rendered width and height in CSS pixels. */
  readonly size?: number;
  /** What the code is, for a screen reader. */
  readonly label: string;
}

/** The dark modules of `value` as an SVG path, in module units, quiet zone included. */
export function qrPath(value: string): { path: string; modules: number } {
  const { data, size } = encode(value, { ecc: 'M', border: 4 });
  let d = '';
  for (let y = 0; y < size; y++) {
    const row = data[y]!;
    for (let x = 0; x < size; x++) {
      if (row[x]) d += `M${x} ${y}h1v1h-1z`;
    }
  }
  return { path: d, modules: size };
}

export function QrCode({ value, size = 220, label }: QrCodeProps): ReactNode {
  const { path, modules } = useMemo(() => qrPath(value), [value]);
  return (
    <svg
      className="qr-code"
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${modules} ${modules}`}
      shapeRendering="crispEdges"
    >
      <rect width={modules} height={modules} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
