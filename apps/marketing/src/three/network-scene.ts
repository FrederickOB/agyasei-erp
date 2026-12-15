/**
 * The hero's 3D scene: a business's outlets on one floating platform, each
 * wired to head office. Sales flow in as small packets. Every few seconds one
 * outlet loses its connection: its wire dims, sales stack up above it — kept
 * on the tablet — and when the network returns they fly to head office, one
 * by one. That is the product's one big idea, told without a word.
 *
 * Loaded as its own chunk (hero-scene.tsx) after the page has painted, so the
 * text never waits on three.js. Renders one still frame for reduced motion,
 * pauses off screen and in background tabs, caps the pixel ratio for low-end
 * tablets, and frees every GPU resource on dispose.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

export type SceneEvent =
  | { kind: 'offline'; outlet: string; queued: number }
  | { kind: 'syncing'; outlet: string; queued: number }
  | { kind: 'synced'; outlet: string; count: number }
  | { kind: 'idle' };

export interface SceneOptions {
  animate: boolean;
  /** An overlay element the scene keeps positioned over the outlet in focus. */
  label?: HTMLElement | null;
  onEvent?: (e: SceneEvent) => void;
}

export interface SceneHandle {
  dispose(): void;
}

const C = {
  white: 0xffffff,
  body: 0xfbfaff,
  violet: 0x6b5ce7,
  violetSoft: 0xb7aef7,
  violetDeep: 0x3a2bb0,
  ember: 0xf07a2a,
  emberSoft: 0xffb27a,
  mint: 0x1fb985,
  amber: 0xf2a01a,
  wire: 0x8b7ff0,
  wireOff: 0xcfcbe3,
  platform: 0xffffff,
  platformEdge: 0xe9e5fb,
};

const OUTLETS = [
  { name: 'Station Road', angle: 0.25, w: 1.15, h: 0.78, d: 0.9 },
  { name: 'Market Square', angle: 1.3, w: 0.95, h: 0.62, d: 0.85 },
  { name: 'Riverside', angle: 2.3, w: 1.0, h: 0.7, d: 0.8 },
  { name: 'Junction', angle: 3.3, w: 1.2, h: 0.85, d: 0.95 },
  { name: 'Hilltop', angle: 4.3, w: 0.9, h: 0.6, d: 0.8 },
  { name: 'Lakeside', angle: 5.3, w: 1.05, h: 0.72, d: 0.85 },
] as const;

const RING = 4.25;
const HQ_TOP = new THREE.Vector3(0, 2.75, 0);

function blobTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  if (g) {
    const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, 'rgba(43,31,134,0.55)');
    grad.addColorStop(0.45, 'rgba(43,31,134,0.18)');
    grad.addColorStop(1, 'rgba(43,31,134,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 128, 128);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function stripeTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 8;
  const g = c.getContext('2d');
  if (g) {
    for (let i = 0; i < 8; i++) {
      g.fillStyle = i % 2 ? '#ffffff' : '#f07a2a';
      g.fillRect(i * 8, 0, 8, 8);
    }
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOutBack = (t: number) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
};

interface Outlet {
  name: string;
  group: THREE.Group;
  top: THREE.Vector3; // world-space start of its wire (in world group space)
  curve: THREE.QuadraticBezierCurve3;
  wireMat: THREE.MeshBasicMaterial;
  lampMat: THREE.MeshStandardMaterial;
  pulse: THREE.Mesh;
  pulseMat: THREE.MeshBasicMaterial;
  stack: THREE.Mesh[];
  nextPacket: number;
}

interface Packet {
  mesh: THREE.Mesh;
  curve: THREE.QuadraticBezierCurve3;
  t: number;
  speed: number;
  active: boolean;
  shrink: boolean;
}

export function mountNetworkScene(container: HTMLElement, opts: SceneOptions): SceneHandle {
  const disposables: { dispose(): void }[] = [];
  const track = <T extends { dispose(): void }>(x: T): T => {
    disposables.push(x);
    return x;
  };

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.className = 'block size-full';
  container.appendChild(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 100);

  scene.add(new THREE.HemisphereLight(0xffffff, 0xcfc8ff, 2.1));
  const sun = new THREE.DirectionalLight(0xffffff, 2.0);
  sun.position.set(6, 12, 8);
  scene.add(sun);
  const rim = new THREE.DirectionalLight(0xffd2b0, 0.9);
  rim.position.set(-8, 4, -6);
  scene.add(rim);

  const world = new THREE.Group();
  scene.add(world);

  // --- Platform: a soft white disc floating over its own shadow ------------
  const blob = track(blobTexture());
  const shadowMat = track(new THREE.MeshBasicMaterial({ map: blob, transparent: true, depthWrite: false, opacity: 0.85 }));
  const shadow = new THREE.Mesh(track(new THREE.PlaneGeometry(13, 13)), shadowMat);
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = -1.6;
  world.add(shadow);

  const platMat = track(new THREE.MeshStandardMaterial({ color: C.platform, roughness: 0.85, metalness: 0 }));
  const plat = new THREE.Mesh(track(new THREE.CylinderGeometry(6, 5.6, 0.5, 96)), platMat);
  plat.position.y = -0.25;
  world.add(plat);
  const edgeMat = track(new THREE.MeshStandardMaterial({ color: C.platformEdge, roughness: 0.9 }));
  const edge = new THREE.Mesh(track(new THREE.CylinderGeometry(5.6, 5.2, 0.35, 96)), edgeMat);
  edge.position.y = -0.67;
  world.add(edge);

  const ringMat = track(new THREE.MeshBasicMaterial({ color: C.violetSoft, transparent: true, opacity: 0.5 }));
  for (const r of [2.2, RING, 5.45]) {
    const ring = new THREE.Mesh(track(new THREE.TorusGeometry(r, 0.012, 6, 160)), ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.005;
    world.add(ring);
  }

  // A dotted "map" across the platform.
  {
    const pts: number[] = [];
    for (let x = -5.4; x <= 5.4; x += 0.42) {
      for (let z = -5.4; z <= 5.4; z += 0.42) {
        const r = Math.hypot(x, z);
        if (r < 5.6 && r > 1.4) pts.push(x, 0.01, z);
      }
    }
    const g = track(new THREE.BufferGeometry());
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const m = track(new THREE.PointsMaterial({ color: C.violetSoft, size: 0.045, transparent: true, opacity: 0.7, sizeAttenuation: true }));
    world.add(new THREE.Points(g, m));
  }

  // --- Head office ----------------------------------------------------------
  const whiteMat = track(new THREE.MeshStandardMaterial({ color: C.body, roughness: 0.55 }));
  const violetMat = track(new THREE.MeshStandardMaterial({ color: C.violet, roughness: 0.35, metalness: 0.1 }));
  const violetGlass = track(new THREE.MeshStandardMaterial({ color: C.violetSoft, roughness: 0.15, metalness: 0.2, emissive: C.violet, emissiveIntensity: 0.25 }));
  const hq = new THREE.Group();
  world.add(hq);
  {
    const base = new THREE.Mesh(track(new RoundedBoxGeometry(2.0, 0.5, 2.0, 4, 0.12)), whiteMat);
    base.position.y = 0.25;
    const tower = new THREE.Mesh(track(new RoundedBoxGeometry(1.25, 1.75, 1.25, 4, 0.14)), violetMat);
    tower.position.y = 1.35;
    const band = new THREE.Mesh(track(new RoundedBoxGeometry(1.32, 0.16, 1.32, 3, 0.06)), violetGlass);
    band.position.y = 1.65;
    const band2 = band.clone();
    band2.position.y = 1.15;
    const cap = new THREE.Mesh(track(new RoundedBoxGeometry(1.45, 0.18, 1.45, 3, 0.08)), whiteMat);
    cap.position.y = 2.3;
    const mast = new THREE.Mesh(track(new THREE.CylinderGeometry(0.03, 0.03, 0.45, 8)), whiteMat);
    mast.position.y = 2.6;
    hq.add(base, tower, band, band2, cap, mast);
  }
  const beaconMat = track(new THREE.MeshStandardMaterial({ color: C.violet, emissive: C.violet, emissiveIntensity: 1.2 }));
  const beacon = new THREE.Mesh(track(new THREE.SphereGeometry(0.11, 20, 20)), beaconMat);
  beacon.position.copy(HQ_TOP);
  hq.add(beacon);
  const hqPulseMat = track(new THREE.MeshBasicMaterial({ color: C.violet, transparent: true, opacity: 0, depthWrite: false }));
  const hqPulse = new THREE.Mesh(track(new THREE.TorusGeometry(1.25, 0.035, 8, 96)), hqPulseMat);
  hqPulse.rotation.x = Math.PI / 2;
  hqPulse.position.y = 0.06;
  hq.add(hqPulse);
  let hqPulseT = 1;

  // --- Outlets ---------------------------------------------------------------
  const stripes = track(stripeTexture());
  const awningMat = track(new THREE.MeshStandardMaterial({ map: stripes, roughness: 0.6 }));
  const roofMat = track(new THREE.MeshStandardMaterial({ color: C.ember, roughness: 0.5 }));
  const doorMat = track(new THREE.MeshStandardMaterial({ color: C.violetDeep, roughness: 0.4 }));
  const windowMat = track(new THREE.MeshStandardMaterial({ color: 0xdcd6ff, roughness: 0.1, metalness: 0.3, emissive: 0xb7aef7, emissiveIntensity: 0.2 }));
  const queuedMat = track(new THREE.MeshStandardMaterial({ color: C.amber, roughness: 0.35, emissive: C.amber, emissiveIntensity: 0.25 }));
  const cubeGeo = track(new RoundedBoxGeometry(0.26, 0.18, 0.26, 3, 0.05));
  const lampGeo = track(new THREE.SphereGeometry(0.075, 16, 16));
  const pulseGeo = track(new THREE.TorusGeometry(0.85, 0.03, 8, 64));

  const outlets: Outlet[] = OUTLETS.map((o) => {
    const group = new THREE.Group();
    const x = Math.cos(o.angle) * RING;
    const z = Math.sin(o.angle) * RING;
    group.position.set(x, 0, z);
    group.rotation.y = -o.angle + Math.PI / 2; // front faces the centre
    world.add(group);

    const body = new THREE.Mesh(track(new RoundedBoxGeometry(o.w, o.h, o.d, 3, 0.08)), whiteMat);
    body.position.y = o.h / 2;
    const roof = new THREE.Mesh(track(new RoundedBoxGeometry(o.w + 0.14, 0.12, o.d + 0.14, 3, 0.05)), roofMat);
    roof.position.y = o.h + 0.06;
    const awning = new THREE.Mesh(track(new THREE.BoxGeometry(o.w * 0.92, 0.04, 0.34)), awningMat);
    awning.position.set(0, o.h * 0.72, -o.d / 2 - 0.15);
    awning.rotation.x = -0.35;
    const door = new THREE.Mesh(track(new THREE.BoxGeometry(0.22, o.h * 0.5, 0.02)), doorMat);
    door.position.set(-o.w * 0.18, o.h * 0.25, -o.d / 2 - 0.005);
    const win = new THREE.Mesh(track(new THREE.BoxGeometry(o.w * 0.3, o.h * 0.26, 0.02)), windowMat);
    win.position.set(o.w * 0.2, o.h * 0.38, -o.d / 2 - 0.005);
    const lampMat = track(new THREE.MeshStandardMaterial({ color: C.mint, emissive: C.mint, emissiveIntensity: 0.9 }));
    const lamp = new THREE.Mesh(lampGeo, lampMat);
    lamp.position.set(o.w / 2 - 0.12, o.h + 0.22, 0);
    const pulseMat = track(new THREE.MeshBasicMaterial({ color: C.amber, transparent: true, opacity: 0, depthWrite: false }));
    const pulse = new THREE.Mesh(pulseGeo, pulseMat);
    pulse.rotation.x = Math.PI / 2;
    pulse.position.y = 0.03;
    group.add(body, roof, awning, door, win, lamp, pulse);

    const top = new THREE.Vector3(x, o.h + 0.2, z);
    const mid = top.clone().add(HQ_TOP).multiplyScalar(0.5);
    mid.y += 1.7;
    const curve = new THREE.QuadraticBezierCurve3(top, mid, HQ_TOP.clone());
    const wireMat = track(new THREE.MeshBasicMaterial({ color: C.wire, transparent: true, opacity: 0.45, depthWrite: false }));
    const wire = new THREE.Mesh(track(new THREE.TubeGeometry(curve, 64, 0.018, 6, false)), wireMat);
    world.add(wire);

    return { name: o.name, group, top, curve, wireMat, lampMat, pulse, pulseMat, stack: [], nextPacket: 0.4 + Math.random() * 2.2 };
  });

  // --- Packets: sales travelling to head office --------------------------------
  const packetGeo = track(new THREE.SphereGeometry(0.085, 14, 14));
  const packetMat = track(new THREE.MeshStandardMaterial({ color: C.violet, emissive: C.violet, emissiveIntensity: 0.8 }));
  const syncMat = track(new THREE.MeshStandardMaterial({ color: C.mint, emissive: C.mint, emissiveIntensity: 0.6 }));
  const packets: Packet[] = [];
  function launch(curve: THREE.QuadraticBezierCurve3, mesh?: THREE.Mesh): void {
    if (mesh) {
      // A queued sale flies home itself, then leaves the scene.
      packets.push({ mesh, curve, t: 0, speed: 0.9, active: true, shrink: true });
      return;
    }
    let p = packets.find((q) => !q.active && !q.shrink);
    if (!p) {
      p = { mesh: new THREE.Mesh(packetGeo, packetMat), curve, t: 0, speed: 0.6, active: true, shrink: false };
      world.add(p.mesh);
      packets.push(p);
    }
    p.curve = curve;
    p.t = 0;
    p.speed = 0.5 + Math.random() * 0.25;
    p.active = true;
    p.mesh.visible = true;
  }

  // --- The offline cycle -------------------------------------------------------
  type Phase = { kind: 'online'; until: number } | { kind: 'offline'; o: Outlet; until: number; nextCube: number } | { kind: 'sync'; o: Outlet; next: number; sent: number; total: number };
  let phase: Phase = { kind: 'online', until: 1.8 };
  let focus = 0;
  // The outlet the label points at, which lingers a moment after it syncs.
  let labelOutlet: Outlet | null = null;
  let labelUntil = 0;

  function emit(e: SceneEvent): void {
    opts.onEvent?.(e);
  }

  function setOffline(o: Outlet, off: boolean): void {
    o.wireMat.color.setHex(off ? C.wireOff : C.wire);
    o.wireMat.opacity = off ? 0.22 : 0.45;
    o.lampMat.color.setHex(off ? C.amber : C.mint);
    o.lampMat.emissive.setHex(off ? C.amber : C.mint);
  }

  function addCube(o: Outlet): void {
    const cube = new THREE.Mesh(cubeGeo, queuedMat);
    const i = o.stack.length;
    cube.position.set(o.top.x, o.top.y + 0.3 + i * 0.22, o.top.z);
    cube.scale.setScalar(0.001);
    cube.userData['born'] = clock;
    cube.rotation.y = Math.random() * 0.6;
    world.add(cube);
    o.stack.push(cube);
  }

  function step(dt: number): void {
    if (phase.kind === 'online') {
      if (clock > phase.until) {
        const o = outlets[focus % outlets.length]!;
        focus++;
        setOffline(o, true);
        phase = { kind: 'offline', o, until: clock + 4.6, nextCube: clock + 0.6 };
        emit({ kind: 'offline', outlet: o.name, queued: 0 });
      }
    } else if (phase.kind === 'offline') {
      const ph = phase;
      if (clock > ph.nextCube && ph.o.stack.length < 4) {
        addCube(ph.o);
        ph.nextCube = clock + 0.95;
        emit({ kind: 'offline', outlet: ph.o.name, queued: ph.o.stack.length });
      }
      if (clock > ph.until) {
        setOffline(ph.o, false);
        ph.o.wireMat.color.setHex(C.mint);
        ph.o.wireMat.opacity = 0.8;
        phase = { kind: 'sync', o: ph.o, next: clock + 0.35, sent: 0, total: ph.o.stack.length };
        emit({ kind: 'syncing', outlet: ph.o.name, queued: ph.o.stack.length });
      }
    } else {
      const ph = phase;
      if (ph.sent < ph.total && clock > ph.next) {
        const cube = ph.o.stack.shift();
        if (cube) {
          cube.material = syncMat;
          launch(ph.o.curve, cube);
        }
        ph.sent++;
        ph.next = clock + 0.28;
      }
      if (ph.sent >= ph.total && !packets.some((p) => p.active && p.shrink)) {
        ph.o.wireMat.color.setHex(C.wire);
        ph.o.wireMat.opacity = 0.45;
        labelOutlet = ph.o;
        labelUntil = clock + 2.2;
        emit({ kind: 'synced', outlet: ph.o.name, count: ph.total });
        phase = { kind: 'online', until: clock + 3.2 };
      }
    }

    // Online outlets keep selling.
    for (const o of outlets) {
      const off = phase.kind === 'offline' && phase.o === o;
      if (off) continue;
      o.nextPacket -= dt;
      if (o.nextPacket <= 0) {
        launch(o.curve);
        o.nextPacket = 1.4 + Math.random() * 2.6;
      }
    }

    // Packets.
    for (const p of packets) {
      if (!p.active) continue;
      p.t += dt * p.speed;
      if (p.t >= 1) {
        p.active = false;
        p.mesh.visible = false;
        hqPulseT = 0;
        if (p.shrink) {
          world.remove(p.mesh);
          const i = packets.indexOf(p);
          if (i >= 0) packets.splice(i, 1);
        }
        continue;
      }
      const k = p.shrink ? easeInOut(p.t) : p.t;
      p.curve.getPoint(k, p.mesh.position);
      if (p.shrink) p.mesh.scale.setScalar(1 - k * 0.55);
    }

    // Queued cubes pop in and bob.
    for (const o of outlets) {
      o.stack.forEach((cube, i) => {
        const born = (cube.userData['born'] as number) ?? 0;
        const a = Math.min(1, (clock - born) / 0.45);
        cube.scale.setScalar(Math.max(0.001, easeOutBack(a)));
        cube.position.y = o.top.y + 0.32 + i * 0.22 + Math.sin(clock * 2.4 + i) * 0.03;
      });
      const off = phase.kind === 'offline' && phase.o === o;
      if (off) {
        const t = (clock * 0.8) % 1;
        o.pulse.scale.setScalar(0.6 + t * 0.9);
        o.pulseMat.opacity = 0.65 * (1 - t);
        o.lampMat.emissiveIntensity = 0.6 + Math.sin(clock * 6) * 0.4;
      } else {
        o.pulseMat.opacity = 0;
        o.lampMat.emissiveIntensity = 0.9;
      }
    }

    // Head office breathes when a sale lands.
    hqPulseT = Math.min(1, hqPulseT + dt * 1.6);
    hqPulse.scale.setScalar(1 + hqPulseT * 0.9);
    hqPulseMat.opacity = 0.55 * (1 - hqPulseT);
    beaconMat.emissiveIntensity = 1 + (1 - hqPulseT) * 1.5;
  }

  // --- Camera, pointer, label -----------------------------------------------------
  let width = 1;
  let height = 1;
  function resize(): void {
    const r = container.getBoundingClientRect();
    width = Math.max(1, r.width);
    height = Math.max(1, r.height);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    // Far enough back that the whole platform fits, whatever the shape of the box.
    const span = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const dist = Math.max(13.2 / (span * camera.aspect), 10.4 / span);
    camera.position.set(0, dist * 0.56, dist * 0.83);
    camera.lookAt(0, 0.7, 0);
    camera.updateProjectionMatrix();
  }
  resize();

  const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  const onPointer = (e: PointerEvent) => {
    const r = container.getBoundingClientRect();
    pointer.tx = ((e.clientX - r.left) / r.width - 0.5) * 2;
    pointer.ty = ((e.clientY - r.top) / r.height - 0.5) * 2;
  };
  window.addEventListener('pointermove', onPointer, { passive: true });

  const v = new THREE.Vector3();
  function placeLabel(): void {
    const el = opts.label;
    if (!el) return;
    const o = phase.kind === 'online' ? (clock < labelUntil ? labelOutlet : null) : phase.o;
    if (!o) {
      el.dataset['visible'] = 'false';
      return;
    }
    v.copy(o.top);
    v.y += 1.35;
    world.localToWorld(v);
    v.project(camera);
    const x = (v.x * 0.5 + 0.5) * width;
    const y = (-v.y * 0.5 + 0.5) * height;
    el.dataset['visible'] = 'true';
    el.style.setProperty('transform', `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) translate(-50%, -100%)`);
  }

  // --- Loop -------------------------------------------------------------------------
  let clock = 0;
  let last = performance.now();
  let raf = 0;
  let visible = true;
  let onScreen = true;

  function frame(now: number): void {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    clock += dt;
    step(dt);
    pointer.x += (pointer.tx - pointer.x) * 0.04;
    pointer.y += (pointer.ty - pointer.y) * 0.04;
    world.rotation.y += dt * 0.07;
    world.rotation.x = pointer.y * 0.06;
    world.rotation.z = -pointer.x * 0.035;
    world.position.y = Math.sin(clock * 0.8) * 0.08;
    renderer.render(scene, camera);
    placeLabel();
    raf = requestAnimationFrame(frame);
  }
  function play(): void {
    if (raf || !opts.animate || !visible || !onScreen) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function pause(): void {
    cancelAnimationFrame(raf);
    raf = 0;
  }

  if (opts.animate) {
    play();
  } else {
    // A still picture that still tells the story: one outlet offline, three sales kept.
    world.rotation.y = 0.5;
    const o = outlets[0]!;
    setOffline(o, true);
    phase = { kind: 'offline', o, until: Infinity, nextCube: Infinity };
    for (let i = 0; i < 3; i++) addCube(o);
    clock = 10;
    step(0);
    renderer.render(scene, camera);
    placeLabel();
    emit({ kind: 'offline', outlet: o.name, queued: 3 });
  }

  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    resize();
    if (!raf) {
      renderer.render(scene, camera);
      placeLabel();
    }
  });
  ro?.observe(container);
  const io = typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(([e]) => {
        onScreen = Boolean(e?.isIntersecting);
        if (onScreen) play();
        else pause();
      });
  io?.observe(container);
  const onVis = () => {
    visible = document.visibilityState === 'visible';
    if (visible) play();
    else pause();
  };
  document.addEventListener('visibilitychange', onVis);

  return {
    dispose() {
      pause();
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('pointermove', onPointer);
      for (const d of disposables) d.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
