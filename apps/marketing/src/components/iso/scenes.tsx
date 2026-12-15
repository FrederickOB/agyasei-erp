import { Clock3, CloudOff, FileSpreadsheet, LockKeyhole, type LucideIcon } from 'lucide-react';
import { Billboard, Box, Flat, iso, Part, Scene, SHADES, WallLeft, WallRight, type Pt } from './iso';

/**
 * The site's isometric illustrations. Each one shows something the product
 * really does, in the hero's materials: white bodies, ember roofs, violet for
 * the product, amber only for "kept on the tablet".
 */

const DOOR = '#2b2942';
const GLASS = '#dcd6ff';
const SCREEN = '#f4f4f8';
const LINE = '#d6d5e2';

/* --- shared pieces --------------------------------------------------------- */

/** A shop: white walls, a door and windows, an ember roof slab. */
function Outlet({ x, y, z = 0, w, d, h }: { x: number; y: number; z?: number; w: number; d: number; h: number }) {
  return (
    <g>
      <Box x={x} y={y} z={z} w={w} d={d} h={h} shade={SHADES.white} />
      <WallLeft x={x + w * 0.22} y={y + d} z={z} w={w * 0.24} h={h * 0.62} fill={DOOR} />
      <WallLeft x={x + w * 0.58} y={y + d} z={z + h * 0.34} w={w * 0.28} h={h * 0.32} fill={GLASS} />
      <WallRight x={x + w} y={y + d * 0.2} z={z + h * 0.34} d={d * 0.6} h={h * 0.32} fill={GLASS} />
      <Box x={x - 3} y={y - 3} z={z + h} w={w + 6} d={d + 6} h={5} shade={SHADES.ember} />
    </g>
  );
}

/** The same shop as a dashed outline: an outlet you have not added yet. */
function GhostOutlet({ x, y, z = 0, w, d, h }: { x: number; y: number; z?: number; w: number; d: number; h: number }) {
  const faces: Pt[][] = [
    [iso(x, y + d, z + h + 5), iso(x + w, y + d, z + h + 5), iso(x + w, y + d, z), iso(x, y + d, z)],
    [iso(x + w, y, z + h + 5), iso(x + w, y + d, z + h + 5), iso(x + w, y + d, z), iso(x + w, y, z)],
    [iso(x, y, z + h + 5), iso(x + w, y, z + h + 5), iso(x + w, y + d, z + h + 5), iso(x, y + d, z + h + 5)],
  ];
  return (
    <g fill="rgb(255 255 255 / 0.45)" stroke="#a99ff2" strokeWidth={1} strokeDasharray="3 3" strokeLinejoin="round">
      {faces.map((f, i) => (
        <polygon key={i} points={f.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join(' ')} />
      ))}
    </g>
  );
}

/** A tablet lying flat: an ink body, a light screen, product tiles and an order pane. */
function Tablet({ x, y, z, w, d, accent = 1 }: { x: number; y: number; z: number; w: number; d: number; accent?: number }) {
  const sx = x + 3;
  const sy = y + 3;
  const sw = w - 6;
  const sd = d - 6;
  const tilesW = sw * 0.62;
  const cols = 3;
  const rows = 2;
  const gap = 2.5;
  const tw = (tilesW - gap * (cols + 1)) / cols;
  const td = (sd - gap * (rows + 1)) / rows;
  return (
    <g>
      <Box x={x} y={y} z={z} w={w} d={d} h={3} shade={SHADES.ink} />
      <Flat x={sx} y={sy} z={z + 3} w={sw} d={sd} fill={SCREEN} />
      {Array.from({ length: cols * rows }, (_, i) => {
        const c = i % cols;
        const r = Math.floor(i / cols);
        return (
          <Flat
            key={i}
            x={sx + gap + c * (tw + gap)}
            y={sy + gap + r * (td + gap)}
            z={z + 3}
            w={tw}
            d={td}
            fill={i === accent ? '#8576f0' : '#ffffff'}
          />
        );
      })}
      <Flat x={sx + tilesW + gap} y={sy + gap} z={z + 3} w={sw - tilesW - gap * 2} d={sd - gap * 2} fill="#ffffff" />
      <Flat x={sx + tilesW + gap * 2} y={sy + sd - gap - 7} z={z + 3} w={sw - tilesW - gap * 4} d={5} fill="#6b5ce7" />
    </g>
  );
}

/** A round badge drawn face-on, floating at a point in the scene. */
function Badge({ x, y, z, icon: Icon, tone }: { x: number; y: number; z: number; icon: LucideIcon; tone: string }) {
  return (
    <Billboard x={x} y={y} z={z}>
      <circle cy={3} r={14} fill="rgb(23 22 43 / 0.08)" />
      <circle r={14} fill="#ffffff" stroke="rgb(23 22 43 / 0.10)" />
      <Icon x={-8} y={-8} width={16} height={16} strokeWidth={2} className={tone} />
    </Billboard>
  );
}

/* --- why it exists: an outlet trading with no network ---------------------- */

export function OfflineOutletScene({ className }: { className?: string }) {
  return (
    <Scene W={220} D={170} H={112} pad={18} className={className} label="An outlet with no network, its sales kept on the tablet">
      <Part kind="drop" order={0}>
        <Box x={0} y={0} w={220} d={170} h={8} shade={SHADES.platform} />
      </Part>
      <Part kind="drop" order={1}>
        <Outlet x={36} y={20} z={8} w={104} d={66} h={50} />
      </Part>
      <Part kind="fade" order={2}>
        <Box x={176} y={26} z={8} w={4} d={4} h={78} shade={SHADES.steel} />
        <Box x={168} y={18} z={86} w={20} d={4} h={2} shade={SHADES.steel} />
      </Part>
      <Part kind="drop" order={2}>
        <Box x={52} y={110} z={8} w={104} d={34} h={24} shade={SHADES.white} />
      </Part>
      <Part kind="drop" order={3}>
        <Tablet x={60} y={115} z={32} w={56} d={24} />
      </Part>
      {[0, 1, 2].map((n) => (
        <Part key={n} kind="drop" order={4 + n}>
          <Box x={128} y={119} z={32 + n * 7} w={18} d={18} h={6} shade={SHADES.amber} />
        </Part>
      ))}
      <Part kind="pop" order={7}>
        <Badge x={137} y={128} z={86} icon={Clock3} tone="text-amber" />
      </Part>
      <Part kind="pop" order={5}>
        <Badge x={178} y={20} z={110} icon={CloudOff} tone="text-muted-foreground" />
      </Part>
    </Scene>
  );
}

/* --- the everyday details: a counter's kit ---------------------------------- */

export function CounterKitScene({ className }: { className?: string }) {
  return (
    <Scene W={210} D={150} H={74} pad={10} className={className} label="A counter with a tablet, a receipt printer, cash and a phone for mobile money">
      <Part kind="drop" order={0}>
        <Box x={0} y={0} w={210} d={150} h={12} shade={SHADES.platform} />
      </Part>
      <Part kind="drop" order={1}>
        <Tablet x={16} y={16} z={12} w={86} d={58} accent={4} />
      </Part>
      <Part kind="drop" order={2}>
        <Box x={128} y={18} z={12} w={46} d={42} h={22} shade={SHADES.ink} />
        <Flat x={134} y={24} z={34} w={34} d={8} fill="#3a3854" />
      </Part>
      {/* the receipt feeds out of the printer */}
      <Part kind="rise" order={4}>
        <Box x={137} y={27} z={34} w={28} d={1.5} h={36} shade={SHADES.paper} edge="rgb(23 22 43 / 0.08)" />
        {[60, 55, 50, 45].map((z, i) => (
          <WallLeft key={z} x={141} y={28.5} z={z} w={i === 3 ? 20 : 14 + (i % 2) * 4} h={1.6} fill={i === 3 ? '#9a98b0' : LINE} />
        ))}
      </Part>
      <Part kind="drop" order={3}>
        <Box x={26} y={96} z={12} w={56} d={30} h={4} shade={SHADES.paper} />
        <Box x={28} y={98} z={16} w={56} d={30} h={4} shade={SHADES.paper} />
        <Flat x={46} y={98} z={20} w={10} d={30} fill="#8576f0" />
      </Part>
      <Part kind="drop" order={5}>
        <Box x={128} y={84} z={12} w={30} d={50} h={3} shade={SHADES.ink} />
        <Flat x={131} y={87} z={15} w={24} d={44} fill={SCREEN} />
        <Flat x={135} y={92} z={15} w={16} d={10} fill="#ffffff" />
        <Flat x={135} y={118} z={15} w={16} d={7} fill="#6b5ce7" />
      </Part>
    </Scene>
  );
}

/* --- trust: each business on its own ground --------------------------------- */

export function KeptApartScene({ className }: { className?: string }) {
  const lots = [0, 82, 164];
  return (
    <Scene W={232} D={120} H={70} pad={16} className={className} label="Three businesses, each with its records on its own ground">
      {lots.map((x, i) => (
        <Part key={x} kind="drop" order={i}>
          <Box x={x} y={28} w={66} d={66} h={8} shade={SHADES.platform} />
        </Part>
      ))}
      {lots.map((x, i) => {
        const mine = i === 2;
        return (
          <Part key={`s${x}`} kind="rise" order={3 + i}>
            {[0, 1, 2].map((n) => (
              <Box key={n} x={x + 15} y={43} z={8 + n * 7} w={36} d={36} h={6} shade={mine ? SHADES.violet : SHADES.white} />
            ))}
          </Part>
        );
      })}
      <Part kind="pop" order={7}>
        <Badge x={197} y={61} z={54} icon={LockKeyhole} tone="text-violet-ink" />
      </Part>
    </Scene>
  );
}

/* --- how it starts: one small scene per step --------------------------------- */

export function StartFormScene({ className }: { className?: string }) {
  return (
    <Scene W={150} D={96} H={30} pad={10} className={className}>
      <Part kind="drop" order={0}>
        <Box x={8} y={6} w={134} d={84} h={4} shade={SHADES.white} />
      </Part>
      {[0, 1, 2].map((r) => (
        <Part key={r} kind="fade" order={1 + r}>
          <Flat x={18} y={16 + r * 20} z={4} w={30} d={4} fill={LINE} />
          <Flat x={58} y={14 + r * 20} z={4} w={74} d={10} fill={SCREEN} />
        </Part>
      ))}
      <Part kind="pop" order={4}>
        <Flat x={92} y={76} z={4} w={40} d={8} fill="#6b5ce7" />
      </Part>
    </Scene>
  );
}

export function StartTabletScene({ className }: { className?: string }) {
  return (
    <Scene W={150} D={96} H={44} pad={10} className={className}>
      <Part kind="drop" order={0}>
        <Tablet x={10} y={8} z={0} w={130} d={80} accent={2} />
      </Part>
      <Part kind="pop" order={2}>
        <Badge x={128} y={14} z={26} icon={CloudOff} tone="text-amber" />
      </Part>
      <Part kind="pop" order={3}>
        <Badge x={22} y={74} z={26} icon={FileSpreadsheet} tone="text-muted-foreground" />
      </Part>
    </Scene>
  );
}

export function StartOutletsScene({ className }: { className?: string }) {
  return (
    <Scene W={150} D={100} H={44} pad={8} className={className}>
      <Part kind="drop" order={0}>
        <Box x={0} y={0} w={150} d={100} h={6} shade={SHADES.platform} />
      </Part>
      <Part kind="drop" order={1}>
        <Outlet x={14} y={50} z={6} w={42} d={34} h={26} />
      </Part>
      <Part kind="fade" order={2}>
        <GhostOutlet x={72} y={10} z={6} w={42} d={30} h={24} />
      </Part>
      <Part kind="fade" order={3}>
        <GhostOutlet x={98} y={56} z={6} w={38} d={30} h={22} />
      </Part>
    </Scene>
  );
}
