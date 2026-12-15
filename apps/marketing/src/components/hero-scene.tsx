import { Check, CloudOff, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { SyncVisual } from '@/components/sync-visual';
import { prefersReducedMotion } from '@/lib/motion';
import type { SceneEvent } from '@/three/network-scene';

/**
 * Whether to spend a visitor's data and GPU on the 3D scene. Not when they
 * asked to save data (common on metered mobile connections where this product
 * sells), and not where WebGL is missing (jsdom, very old devices).
 */
function canRender3d(): boolean {
  if (typeof window === 'undefined' || typeof window.WebGLRenderingContext === 'undefined') return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  // If a context still cannot be made, three.js throws and the page falls back.
  return !conn?.saveData;
}

/** The hero's 3D network of outlets, or a still illustration where 3D is not worth it. */
export function HeroScene() {
  const host = useRef<HTMLDivElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<'loading' | '3d' | 'flat'>('loading');
  const [event, setEvent] = useState<SceneEvent>({ kind: 'idle' });

  useEffect(() => {
    if (!canRender3d()) {
      setMode('flat');
      return;
    }
    let disposed = false;
    let handle: { dispose(): void } | null = null;
    import('@/three/network-scene')
      .then(({ mountNetworkScene }) => {
        if (disposed || !host.current) return;
        handle = mountNetworkScene(host.current, { animate: !prefersReducedMotion(), label: label.current, onEvent: setEvent });
        setMode('3d');
      })
      .catch(() => {
        if (!disposed) setMode('flat');
      });
    return () => {
      disposed = true;
      handle?.dispose();
    };
  }, []);

  if (mode === 'flat') {
    return (
      <div className="py-6">
        <SyncVisual />
      </div>
    );
  }

  return (
    <figure aria-label="Outlets keep selling with the network down; their sales reach head office when it returns" className="relative size-full">
      <div
        ref={host}
        className={`absolute inset-0 [mask-image:radial-gradient(ellipse_75%_70%_at_50%_50%,#000_70%,transparent_100%)] transition-opacity duration-500 ease-out-soft ${mode === '3d' ? 'opacity-100' : 'opacity-0'}`}
      />
      <div
        ref={label}
        data-visible="false"
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 z-10 transition-opacity duration-300 data-[visible=false]:opacity-0"
      >
        <SceneLabel event={event} />
      </div>
    </figure>
  );
}

function SceneLabel({ event }: { event: SceneEvent }) {
  if (event.kind === 'idle') return null;
  const tone = event.kind === 'offline' ? '[&_svg]:text-amber' : event.kind === 'syncing' ? '[&_svg]:text-violet' : '[&_svg]:text-mint';
  return (
    <div className={`surface flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium tabular-nums ${tone}`}>
      {event.kind === 'offline' ? (
        <>
          <CloudOff className="size-3.5" />
          {event.queued === 0 ? `${event.outlet} lost the network` : `${event.outlet} offline · ${event.queued} ${event.queued === 1 ? 'sale' : 'sales'} kept`}
        </>
      ) : event.kind === 'syncing' ? (
        <>
          <RefreshCw className="size-3.5 motion-safe:animate-spin" />
          Back online · sending {event.queued}
        </>
      ) : (
        <>
          <Check className="size-3.5" />
          {event.outlet} · {event.count} synced, none lost
        </>
      )}
    </div>
  );
}
