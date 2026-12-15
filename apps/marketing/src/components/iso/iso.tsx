import type { CSSProperties, ReactNode } from 'react';

/**
 * Isometric drawing in plain SVG: the site's 3D illustrations, at a fraction
 * of the weight of a WebGL scene and with nothing for the CSP to refuse.
 *
 * World axes: x runs to the lower right, y to the lower left, z straight up.
 * Units are SVG units. Draw back to front (smaller x + y first).
 */
const COS = Math.cos(Math.PI / 6);

export type Pt = readonly [number, number];

export function iso(x: number, y: number, z: number): Pt {
  return [(x - y) * COS, (x + y) * 0.5 - z];
}

function pts(...ps: Pt[]): string {
  return ps.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' ');
}

/** Three tones for a solid: top catches the light, the left face is lit, the right in shade. */
export interface Shade {
  top: string;
  left: string;
  right: string;
}

export const SHADES = {
  white: { top: '#ffffff', left: '#eeedf6', right: '#dedcec' },
  platform: { top: '#ffffff', left: '#e9e7f4', right: '#d9d6ea' },
  ink: { top: '#2b2942', left: '#1f1d33', right: '#17162b' },
  violet: { top: '#8576f0', left: '#6b5ce7', right: '#5547cf' },
  ember: { top: '#f58a3d', left: '#e0712a', right: '#c85f1d' },
  kraft: { top: '#e6d6b8', left: '#d4bf98', right: '#bfa77e' },
  paper: { top: '#fbfaf6', left: '#efece4', right: '#e2ded2' },
  mint: { top: '#2fbf86', left: '#16935f', right: '#107a4e' },
  amber: { top: '#f3a43a', left: '#d97f06', right: '#b96b04' },
  steel: { top: '#c9cbd6', left: '#b1b4c2', right: '#9a9dad' },
} satisfies Record<string, Shade>;

const EDGE = 'rgb(23 22 43 / 0.10)';

/** A solid block: x, y, z is its back-bottom corner; w along x, d along y, h up. */
export function Box({ x, y, z = 0, w, d, h, shade, edge = EDGE }: { x: number; y: number; z?: number; w: number; d: number; h: number; shade: Shade; edge?: string }) {
  const t0 = iso(x, y, z + h);
  const t1 = iso(x + w, y, z + h);
  const t2 = iso(x + w, y + d, z + h);
  const t3 = iso(x, y + d, z + h);
  const b1 = iso(x + w, y, z);
  const b2 = iso(x + w, y + d, z);
  const b3 = iso(x, y + d, z);
  return (
    <g stroke={edge} strokeWidth={0.6} strokeLinejoin="round">
      <polygon points={pts(t3, t2, b2, b3)} fill={shade.left} />
      <polygon points={pts(t1, t2, b2, b1)} fill={shade.right} />
      <polygon points={pts(t0, t1, t2, t3)} fill={shade.top} />
    </g>
  );
}

/** A flat rectangle lying on a horizontal plane at height z (a screen, a label, a line of text). */
export function Flat({ x, y, z, w, d, fill, opacity }: { x: number; y: number; z: number; w: number; d: number; fill: string; opacity?: number }) {
  return <polygon points={pts(iso(x, y, z), iso(x + w, y, z), iso(x + w, y + d, z), iso(x, y + d, z))} fill={fill} opacity={opacity} />;
}

/** A rectangle on the left-facing wall of a box (the plane y = const): a door, a window. */
export function WallLeft({ x, y, z, w, h, fill }: { x: number; y: number; z: number; w: number; h: number; fill: string }) {
  return <polygon points={pts(iso(x, y, z + h), iso(x + w, y, z + h), iso(x + w, y, z), iso(x, y, z))} fill={fill} />;
}

/** A rectangle on the right-facing wall of a box (the plane x = const). */
export function WallRight({ x, y, z, d, h, fill }: { x: number; y: number; z: number; d: number; h: number; fill: string }) {
  return <polygon points={pts(iso(x, y, z + h), iso(x, y + d, z + h), iso(x, y + d, z), iso(x, y, z))} fill={fill} />;
}

/** Something drawn face-on (an icon badge), anchored at a point in the world. */
export function Billboard({ x, y, z, children }: { x: number; y: number; z: number; children: ReactNode }) {
  const [px, py] = iso(x, y, z);
  return <g transform={`translate(${px.toFixed(1)} ${py.toFixed(1)})`}>{children}</g>;
}

/** A soft ground shadow under an object. */
export function Shadow({ x, y, w, d, spread = 6 }: { x: number; y: number; w: number; d: number; spread?: number }) {
  return <Flat x={x - spread / 2} y={y - spread / 2 + 4} z={0} w={w + spread} d={d + spread} fill="rgb(23 22 43 / 0.07)" />;
}

/**
 * One animated part of a scene. `kind` picks the entrance (see index.css,
 * "Isometric scenes"); it plays once, when the nearest [data-reveal]
 * ancestor scrolls into view. Order is the stagger index.
 */
export function Part({ kind = 'drop', order = 0, children }: { kind?: 'drop' | 'rise' | 'pop' | 'fade'; order?: number; children: ReactNode }) {
  return (
    <g className={`iso-${kind}`} style={{ '--i': order } as CSSProperties}>
      {children}
    </g>
  );
}

/**
 * The SVG for a scene whose world spans 0..W along x, 0..D along y and 0..H up,
 * with a margin for badges that stick out.
 */
export function Scene({ W, D, H, pad = 12, label, className, children }: { W: number; D: number; H: number; pad?: number; label?: string | undefined; className?: string | undefined; children: ReactNode }) {
  const minX = -D * COS - pad;
  const maxX = W * COS + pad;
  const minY = -H - pad;
  const maxY = (W + D) * 0.5 + pad;
  return (
    <svg
      viewBox={`${minX.toFixed(1)} ${minY.toFixed(1)} ${(maxX - minX).toFixed(1)} ${(maxY - minY).toFixed(1)}`}
      className={className}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      overflow="visible"
    >
      {children}
    </svg>
  );
}
