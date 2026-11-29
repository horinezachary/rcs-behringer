// What each family of desk has and where it keeps it. X32 and M32 (every size: full, Compact, Producer,
// Rack, Core) share one OSC tree on UDP 10023. X Air (XR12, XR16, XR18) and Midas MR (MR12, MR18) are
// nearly the same protocol on UDP 10024 with fewer strips and different paths for returns, buses and
// the main. Sources: the Companion modules for both desks (bitfocus/companion-module-behringer-x32 and
// -xair) and Patrick-Gilles Maillot's "Unofficial X32/M32 OSC Remote Protocol". Not yet tried on a real
// desk here.

import type { Shape, StripDef } from '../mixer.js';
export type { StripDef } from '../mixer.js';

export const X32_PORT = 10023;
export const XAIR_PORT = 10024;

/** On X32 a strip id is also its OSC path without the leading slash: "ch/01", "main/st", "lr". */
export interface Profile extends Shape {
  family: 'x32' | 'xair';
  port: number;
  /** Scenes (X32) or snapshots (X Air): how many, and the first number. */
  scenes: number;
  firstScene: number;
  sceneName(i: number): string;
  /** Set on X32 only: 1 when the slot holds a scene. X Air snapshots are known by their names. */
  sceneHasData: ((i: number) => string) | null;
  currentScene: string;
  /** The action that loads a scene. Only ever sent on a confirmed operator press. */
  loadScene: string;
  /** Meter banks to subscribe to and how each value maps to a strip id. */
  meters: MeterBank[];
}

export interface MeterBank {
  /** The /meters argument and the address the desk answers on. */
  name: string;
  /** Strip ids in the order the bank sends values; L/R pairs repeat the id and the louder side wins. */
  order: (string | null)[];
  /** X32 banks are 32-bit floats, 0 to 1 (1 = 0 dBFS). X Air bank 1 is 16-bit, dB × 256. */
  format: 'float' | 'int16db';
}

const p2 = (n: number) => String(n).padStart(2, '0');
const p3 = (n: number) => String(n).padStart(3, '0');

function range(n: number, f: (i: number) => StripDef): StripDef[] {
  return Array.from({ length: n }, (_, i) => f(i + 1));
}

export function x32Profile(): Profile {
  const strips: StripDef[] = [
    ...range(32, (n) => ({ id: `ch/${p2(n)}`, kind: 'ch', n, fallback: `Ch ${p2(n)}` })),
    ...range(8, (n) => ({ id: `auxin/${p2(n)}`, kind: 'aux', n, fallback: `Aux ${n}` })),
    ...range(8, (n) => ({ id: `fxrtn/${p2(n)}`, kind: 'fx', n, fallback: `FX ${Math.ceil(n / 2)}${n % 2 ? 'L' : 'R'}` })),
    ...range(16, (n) => ({ id: `bus/${p2(n)}`, kind: 'bus', n, fallback: `Bus ${p2(n)}` })),
    ...range(6, (n) => ({ id: `mtx/${p2(n)}`, kind: 'mtx', n, fallback: `Mtx ${n}` })),
    { id: 'main/st', kind: 'main', n: 1, fallback: 'Main LR' },
    { id: 'main/m', kind: 'main', n: 2, fallback: 'Mono' }
  ];
  const bank0 = [...strips.filter((s) => s.kind === 'ch' || s.kind === 'aux' || s.kind === 'fx' || s.kind === 'bus' || s.kind === 'mtx').map((s) => s.id)];
  // Bank 2: 16 buses, 6 matrices, main L, main R, mono, then gain reductions (ignored).
  const bank2: (string | null)[] = [...Array(22).fill(null), 'main/st', 'main/st', 'main/m'];
  return {
    family: 'x32',
    port: X32_PORT,
    strips,
    muteGroups: 6,
    dcas: 8,
    sceneWord: 'Scene',
    scenes: 100,
    firstScene: 0,
    sceneName: (i) => `/-show/showfile/scene/${p3(i)}/name`,
    sceneHasData: (i) => `/-show/showfile/scene/${p3(i)}/hasdata`,
    currentScene: '/-show/prepos/current',
    loadScene: '/-action/goscene',
    main: 'main/st',
    meters: [
      { name: '/meters/0', order: bank0, format: 'float' },
      { name: '/meters/2', order: bank2, format: 'float' }
    ]
  };
}

/** XR12 and MR12 have 12 channels; the 16 and 18 models 16. */
export function xairProfile(model = 'XR18'): Profile {
  const channels = /12/.test(model) ? 12 : 16;
  const strips: StripDef[] = [
    ...range(channels, (n) => ({ id: `ch/${p2(n)}`, kind: 'ch', n, fallback: `Ch ${p2(n)}` })),
    { id: 'rtn/aux', kind: 'aux', n: 1, fallback: 'Aux / USB' },
    ...range(4, (n) => ({ id: `rtn/${n}`, kind: 'fx', n, fallback: `FX ${n}` })),
    ...range(6, (n) => ({ id: `bus/${n}`, kind: 'bus', n, fallback: `Bus ${n}` })),
    ...range(4, (n) => ({ id: `fxsend/${n}`, kind: 'send', n, fallback: `FX Send ${n}` })),
    { id: 'lr', kind: 'main', n: 1, fallback: 'Main LR' }
  ];
  // Bank 1: 16 channels, aux L/R, FX returns 1-4 L/R, 6 buses, 4 FX sends, main L/R, monitor L/R.
  const bank1: (string | null)[] = [
    ...range(16, (n) => ({ id: `ch/${p2(n)}` }) as StripDef).map((s) => (strips.some((x) => x.id === s.id) ? s.id : null)),
    'rtn/aux',
    'rtn/aux',
    ...[1, 1, 2, 2, 3, 3, 4, 4].map((n) => `rtn/${n}`),
    ...[1, 2, 3, 4, 5, 6].map((n) => `bus/${n}`),
    ...[1, 2, 3, 4].map((n) => `fxsend/${n}`),
    'lr',
    'lr',
    null,
    null
  ];
  return {
    family: 'xair',
    port: XAIR_PORT,
    strips,
    muteGroups: 4,
    dcas: 4,
    sceneWord: 'Snapshot',
    scenes: 64,
    firstScene: 1,
    sceneName: (i) => `/-snap/${p2(i)}/name`,
    sceneHasData: null,
    currentScene: '/-snap/index',
    loadScene: '/-snap/load',
    main: 'lr',
    meters: [{ name: '/meters/1', order: bank1, format: 'int16db' }]
  };
}

/** The family from the model /xinfo reports: "X32", "X32RACK", "M32R", "XR18", "MR12"… */
export function familyOf(model: string): 'x32' | 'xair' {
  return /^(XR|MR)/i.test(model.trim()) ? 'xair' : 'x32';
}

export function profileFor(model: string): Profile {
  return familyOf(model) === 'xair' ? xairProfile(model) : x32Profile();
}

/** "Behringer X32 Rack", "Midas M32R", "Behringer XR18". */
export function makerOf(model: string): string {
  return /^M/i.test(model.trim()) ? 'Midas' : 'Behringer';
}

// ---- values --------------------------------------------------------------------------------------

/** The desk's fader law, 0..1 to dB, in four straight pieces. 0 is -∞ (returned as -Infinity). */
export function faderToDb(f: number): number {
  if (!(f > 0)) return -Infinity;
  if (f >= 0.5) return f * 40 - 30;
  if (f >= 0.25) return f * 80 - 50;
  if (f >= 0.0625) return f * 160 - 70;
  return f * 480 - 90;
}

export function dbToFader(db: number): number {
  if (!Number.isFinite(db) || db <= -90) return 0;
  const d = Math.min(10, db);
  if (d >= -10) return (d + 30) / 40;
  if (d >= -30) return (d + 50) / 80;
  if (d >= -60) return (d + 70) / 160;
  return (d + 90) / 480;
}

/** Faders and the main are set in 1024 steps on X32 and X Air; snapping keeps the read-back equal. */
export function snapFader(f: number): number {
  return Math.round(Math.min(1, Math.max(0, f)) * 1023) / 1023;
}

/** Scribble strip colours 0-15: off, red, green, yellow, blue, magenta, cyan, white; 8-15 inverted. */
export const COLORS = ['#3A3D44', '#E5484D', '#30A46C', '#F5D90A', '#3E7BFA', '#D24BD9', '#20C5D8', '#F2F2F2'];
export const COLOR_NAMES = ['Off', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
export function colorOf(c: number | null | undefined): { hex: string; name: string; inverted: boolean } {
  const n = Number.isInteger(c) ? (c as number) : 0;
  const i = ((n % 8) + 8) % 8;
  return { hex: COLORS[i], name: COLOR_NAMES[i], inverted: n >= 8 };
}

/** A meter blob: a 32-bit little-endian count, then that many little-endian values. */
export function parseMeterBlob(b: Uint8Array, format: MeterBank['format']): number[] {
  if (b.length < 4) return [];
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const n = v.getInt32(0, true);
  const out: number[] = [];
  const size = format === 'float' ? 4 : 2;
  for (let i = 0; i < n && 4 + (i + 1) * size <= b.length; i++) {
    if (format === 'float') {
      const lin = v.getFloat32(4 + i * 4, true);
      out.push(lin > 0 ? 20 * Math.log10(lin) : -Infinity);
    } else out.push(v.getInt16(4 + i * 2, true) / 256);
  }
  return out;
}

export function meterBlob(values: number[], format: MeterBank['format']): Uint8Array {
  const size = format === 'float' ? 4 : 2;
  const b = new Uint8Array(4 + values.length * size);
  const v = new DataView(b.buffer);
  v.setInt32(0, values.length, true);
  values.forEach((db, i) => {
    if (format === 'float') v.setFloat32(4 + i * 4, Number.isFinite(db) ? 10 ** (db / 20) : 0, true);
    else v.setInt16(4 + i * 2, Math.round(Math.max(-128, Math.min(127, Number.isFinite(db) ? db : -128)) * 256), true);
  });
  return b;
}

/** Every address the module reads for a strip: mute, fader, name, colour. */
export function stripPaths(id: string) {
  return { on: `/${id}/mix/on`, fader: `/${id}/mix/fader`, name: `/${id}/config/name`, color: `/${id}/config/color` };
}

export function dcaPaths(n: number) {
  return { on: `/dca/${n}/on`, fader: `/dca/${n}/fader`, name: `/dca/${n}/config/name`, color: `/dca/${n}/config/color` };
}

export const muteGroupPath = (n: number) => `/config/mute/${n}`;
