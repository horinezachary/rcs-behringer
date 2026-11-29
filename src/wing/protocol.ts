// What the module reads from a WING, and how WING's OSC replies are read. Addresses and formats come from
// Behringer's "WING Remote Protocols" (P-G. Maillot, V3.0.5) and the Companion WING module; see docs/modules/wing.md
// in the main repo for what has and has not been tried on a real desk.
//
// WING answers a request with no arguments (a "get") with the value as text, the 0..1 raw value and the real
// value: ',sff' for floats such as faders (dB, "-oo" for off), ',sfi' for integers such as mutes and colours, and
// ',s' for names and lists.

import type { OscArg } from '../osc.js';

export const DEFAULT_PORT = 2223;

/** The strip kinds the module shows, with how many a WING has (WING, WING Compact and WING Rack are the same). */
export const KINDS = {
  ch: { count: 40, label: 'CH', name: 'Channel' },
  aux: { count: 8, label: 'AUX', name: 'Aux' },
  bus: { count: 16, label: 'BUS', name: 'Bus' },
  mtx: { count: 8, label: 'MTX', name: 'Matrix' },
  main: { count: 4, label: 'MAIN', name: 'Main' },
  dca: { count: 16, label: 'DCA', name: 'DCA' },
  mgrp: { count: 8, label: 'MGRP', name: 'Mute group' }
} as const;
export type Kind = keyof typeof KINDS;
export const KIND_LIST = Object.keys(KINDS) as Kind[];
/** Kinds with a fader and a colour (mute groups have only a name and a mute). */
export const FADER_KINDS: Kind[] = ['ch', 'aux', 'bus', 'mtx', 'main', 'dca'];

export const path = (kind: Kind, n: number, leaf: 'mute' | 'fdr' | 'name' | 'col') => `/${kind}/${n}/${leaf}`;

/** The show library: the open show, its scenes and which one is loaded. */
export const LIB = {
  node: '/$ctl/lib',
  index: '/$ctl/lib/$actidx',
  active: '/$ctl/lib/$active',
  show: '/$ctl/lib/$actshow',
  action: '/$ctl/lib/$action',
  actionIndex: '/$ctl/lib/$actionidx'
} as const;

/** The desk's own "OSC read only" switch: when on, the desk ignores every set. */
export const OSC_READ_ONLY = '/$ctl/OSC/ronly';

/** Read often: what the keys show. */
export function fastPaths(): string[] {
  const out: string[] = [];
  for (let n = 1; n <= KINDS.mgrp.count; n++) out.push(path('mgrp', n, 'mute'));
  for (let n = 1; n <= KINDS.dca.count; n++) out.push(path('dca', n, 'mute'), path('dca', n, 'fdr'));
  for (let n = 1; n <= KINDS.main.count; n++) out.push(path('main', n, 'mute'), path('main', n, 'fdr'));
  out.push(LIB.index, LIB.active, LIB.show);
  return out;
}

/** Read every couple of seconds: channel, aux, bus and matrix mutes and faders. */
export function stripPaths(): string[] {
  const out: string[] = [];
  for (const kind of ['ch', 'aux', 'bus', 'mtx'] as const) for (let n = 1; n <= KINDS[kind].count; n++) out.push(path(kind, n, 'mute'), path(kind, n, 'fdr'));
  return out;
}

/** Read now and then: names, colours and the desk's OSC read-only switch. The scene list is asked separately. */
export function namePaths(): string[] {
  const out: string[] = [];
  for (const kind of KIND_LIST) {
    for (let n = 1; n <= KINDS[kind].count; n++) {
      out.push(path(kind, n, 'name'));
      if (kind !== 'mgrp') out.push(path(kind, n, 'col'));
    }
  }
  out.push(OSC_READ_ONLY);
  return out;
}

/** One value as the desk reported it. */
export interface Value {
  text: string;
  /** The real value: dB for faders, 0/1 for switches, 1..18 for colours. */
  num?: number;
}

/** A reply's arguments as a value, or null when the reply carries none. */
export function valueOf(args: OscArg[]): Value | null {
  if (!args.length) return null;
  const [a, , c] = args;
  if (a!.type === 's') {
    const text = a!.value;
    if (c && (c.type === 'f' || c.type === 'i')) return { text, num: c.value };
    const n = text === '-oo' ? -144 : Number(text);
    return text !== '' && Number.isFinite(n) ? { text, num: n } : { text };
  }
  if (a!.type === 'f' || a!.type === 'i') return { text: String(a!.value), num: a!.value };
  if (a!.type === 'T' || a!.type === 'F') return { text: a!.type === 'T' ? '1' : '0', num: a!.type === 'T' ? 1 : 0 };
  return null;
}

/** WING's answer to "/?": WING,<ip>,<name>,<model>,<serial>,<firmware>. */
export interface DeskInfo {
  ip: string;
  name: string;
  model: string;
  serial: string;
  firmware: string;
}

export function parseInfo(args: OscArg[]): DeskInfo | null {
  const a = args[0];
  if (!a || a.type !== 's' || !a.value.startsWith('WING,')) return null;
  const [, ip = '', name = '', model = '', serial = '', firmware = ''] = a.value.split(',');
  return { ip, name, model, serial, firmware };
}

/** "ngc-full" and friends as a product name. */
export function modelName(model: string): string {
  if (/compact/i.test(model)) return 'WING Compact';
  if (/rack/i.test(model)) return 'WING Rack';
  if (/full/i.test(model)) return 'WING';
  return model ? `WING (${model})` : 'WING';
}

/**
 * The scene names in the open show, from the library node's description ("/$ctl/lib ,s ?"). A plain get of
 * $scenes returns only the first name, so the list comes from the line "$scenes ... list [a, b, c]".
 */
export function parseSceneList(text: string): string[] | null {
  const m = /\$scenes\s+(?:\S+\s+)*?list\s+\[([^\]]*)\]/.exec(text);
  if (!m) return null;
  return m[1]!.split(',').map((s) => s.trim()).filter(Boolean);
}

/** "I:SHOW2/scene_1.snap" as "scene_1"; "I:SHOW2" as "SHOW2". */
export const sceneName = (p: string) => /([^/\\:]+?)(\.[^./\\]*)?$/.exec(p)?.[1] ?? p;

/**
 * WING's colour list as screen colours. The desk only reports the number; these are close to how the desk's
 * screen draws them (1 to 12 on older firmware, 18 on newer).
 */
export const COLOURS: Record<number, { name: string; hex: string }> = {
  1: { name: 'Gray blue', hex: '#6B7F99' },
  2: { name: 'Medium blue', hex: '#3A6FD8' },
  3: { name: 'Dark blue', hex: '#2E44B0' },
  4: { name: 'Turquoise', hex: '#1FB5B0' },
  5: { name: 'Green', hex: '#2DB84C' },
  6: { name: 'Olive green', hex: '#8A9A2B' },
  7: { name: 'Yellow', hex: '#E8C81E' },
  8: { name: 'Brown', hex: '#9A6A3A' },
  9: { name: 'Red', hex: '#E0383B' },
  10: { name: 'Coral', hex: '#F07A6A' },
  11: { name: 'Magenta', hex: '#D23FA8' },
  12: { name: 'Purple', hex: '#7E4BC9' },
  13: { name: 'Orange', hex: '#F08A24' },
  14: { name: 'Light blue', hex: '#6FC3F0' },
  15: { name: 'Salmon', hex: '#F4A28C' },
  16: { name: 'Teal', hex: '#178C8C' },
  17: { name: 'Dark gray', hex: '#555B63' },
  18: { name: 'Light gray', hex: '#B9BEC5' }
};

/** A fader level as WING writes it: "-oo" below -140 dB, one decimal otherwise. */
export function dbText(db: number | null | undefined): string {
  if (db === null || db === undefined || !Number.isFinite(db)) return '–';
  if (db <= -140) return '-∞';
  return `${db > 0 ? '+' : ''}${db.toFixed(1)}`;
}

/**
 * A WING fader's 0..1 travel for a level in dB, for drawing a fader bar. WING's own taper is not published as a
 * formula; this follows the points the protocol document shows (0 dB at 0.75, -1 at 0.725, +10 at 1, -oo at 0)
 * closely enough to draw a bar, never to set a level.
 */
export function travel(db: number | null | undefined): number {
  if (db === null || db === undefined || !Number.isFinite(db) || db <= -140) return 0;
  if (db >= 10) return 1;
  if (db >= -10) return 0.5 + (db + 10) * 0.025; // -10..10 dB: 0.5..1, 0.025 per dB
  if (db >= -30) return 0.25 + (db + 30) * 0.0125; // -30..-10 dB: 0.25..0.5
  if (db >= -60) return 0.0625 + (db + 60) * 0.00625; // -60..-30 dB
  return Math.max(0, (db + 144) / 84) * 0.0625;
}
