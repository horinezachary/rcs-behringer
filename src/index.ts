// Behringer Mixer: Behringer X32 and Midas M32 (every size), Behringer X Air and Midas MR, and
// Behringer WING. Mute groups and DCAs on the Stream Deck, every channel with its fader (and meter on
// X32 and X Air) on screen, and the desk's scenes (snapshots on X Air and WING).
//
// The desk is the source of truth, and it belongs to the audio engineer. Names, colours, mutes,
// faders, meters and scenes are read from it and kept only in memory. Config holds the desk's
// address, which mute groups and DCAs go on keys, and the Allow controls switch (off by default).
// State holds only the DCA key page. Starting, restoring, resuming and reconnecting only read: /xinfo,
// /xremote and /meters (X32, X Air) and plain reads (WING) ask the desk to report and change nothing on
// it. A change goes out only when someone presses a key or taps a screen with Allow controls on.
//
// WING has a single subscriber feed (/*s), which Companion or another app usually holds. The WING
// driver never takes it: it polls instead (src/wing/client.ts), so it never cuts another app off.
//
// Stream Deck (5 × 3):
//   keys 1-6    mute groups 1-6 (X Air: 1-4). Red when on. One press toggles (Allow controls on)
//   keys 7-10   DCA mutes, four at a time. Red when muted. One press toggles
//   key 11      more DCAs (the next four)
//   key 12      MAIN mute. Arms on the first press, toggles on a second within 3 seconds
//   key 13      the current scene. Press for the Scenes page
//   key 14 / 15 previous / next scene with data. Arm, then load on a second press
//
// On a larger deck (controller 0.21.0+) mute groups and every DCA fit without paging; the bottom row
// ends with MAIN, the scene, previous and next. Mute groups and DCAs act on one press because they are
// toggles that show the desk's state (Zac's decision). Faders move only from the web view, never the
// panel, where a touch is easy to make by accident.

import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import type { Mixer, SceneRow, Shape } from './mixer.js';
import { createMixer, findAll, probe, type DeskType, type FoundDesk } from './drivers.js';
import { dbToFader, faderToDb, makerOf } from './x32/model.js';

export interface State {
  dcaPage: number;
}

export interface Config {
  address: string;
  /** Which kind of desk: X32 / M32 and X Air / MR, or WING. "auto" asks. */
  desk: DeskType;
  /** 0: the desk's usual port (10023 X32, 10024 X Air, 2223 WING). */
  port: number;
  allowControls: boolean;
  /** Which mute groups and DCAs go on keys, in key order. Numbers past the desk's own count are skipped. */
  keyMuteGroups: number[];
  keyDcas: number[];
}

type C = Ctx<State, Config>;
export type View = 'mutes' | 'channels' | 'scenes' | 'setup';
const VIEWS: View[] = ['mutes', 'channels', 'scenes', 'setup'];

export const CONFIRM_MS = 3000;
const METER_MS = 125; // 8 a second to the screens; the desk sends about 20

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  muteGroups: number[];
  dcas: number[];
  /** -1 when every DCA fits. */
  page: number;
  main: number;
  scene: number;
  prev: number;
  next: number;
}

/** Where everything goes, for this deck and this many mute group and DCA keys. */
export function layout(g: Grid, nMg: number, nDca: number): Layout {
  const keys = g.columns * g.rows;
  const free = Array.from({ length: Math.max(0, keys - 4) }, (_, i) => i);
  const muteGroups = free.slice(0, Math.min(nMg, free.length));
  let rest = free.slice(muteGroups.length);
  let page = -1;
  if (nDca > rest.length) {
    page = rest.at(-1) ?? -1;
    rest = rest.slice(0, -1);
  }
  return { keys, muteGroups, dcas: rest.slice(0, nDca), page, main: keys - 4, scene: keys - 3, prev: keys - 2, next: keys - 1 };
}

/** On 5 × 3, as in the header comment. */
export const KEY = { DCA_PAGE: 10, MAIN: 11, SCENE: 12, PREV: 13, NEXT: 14 } as const;

// Keys have no CSS: colours here. Red for muted, as on the desk's mute buttons.
const MUTED_BG = '#B3261E';
const DIM_BG = '#24272D';
const ARMED_BG = '#3A2A0E';
const ARMED_FG = '#FFE2B0';
const LIVE_BG = '#1F3A2A';
const DANGER = '#3A1E1C';

type Armed = { key: number; what: 'main' | 'scene'; target: number; label: string; timer: NodeJS.Timeout };

interface Runtime {
  desk: Mixer | null;
  /** What was last connected to ("type address port"), and a counter that ends older attempts. */
  key: string;
  gen: number;
  /** While "auto" is still asking which kind of desk it is. */
  probe: { connection: 'connecting' | 'disconnected'; text: string } | null;
  view: View;
  armed: Armed | null;
  meterClients: Set<string>;
  meterTimer: NodeJS.Timeout | null;
  scanning: boolean;
  found: FoundDesk[];
}
let rt: Runtime | null = null;

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export function validAddress(a: unknown): a is string {
  return typeof a === 'string' && (a === '' || ADDRESS_RE.test(a));
}

const ALL = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

function cfg(ctx: C): Config {
  const c = ctx.config ?? ({} as Config);
  return {
    address: c.address ?? '',
    desk: c.desk === 'x32' || c.desk === 'wing' ? c.desk : 'auto',
    port: Number.isInteger(c.port) ? c.port : 0,
    allowControls: c.allowControls ?? false,
    keyMuteGroups: Array.isArray(c.keyMuteGroups) ? c.keyMuteGroups : ALL(6),
    keyDcas: Array.isArray(c.keyDcas) ? c.keyDcas : ALL(8)
  };
}

const quiet = (p: Promise<unknown>) => void p.catch(() => {});

function desk(): Mixer | null {
  return rt?.desk ?? null;
}

function live(): Mixer | null {
  const d = desk();
  return d?.ready && d.shape ? d : null;
}

function short(s: string | undefined, n: number): string {
  const chars = [...(s ?? '')];
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
}

/** The mute groups and DCAs on keys: configured, in order, only those the desk has. */
function keyItems(ctx: C, p: Shape | null) {
  const c = cfg(ctx);
  const mg = p ? p.muteGroups : 6;
  const dc = p ? p.dcas : 8;
  const uniq = (xs: number[], max: number) => [...new Set(xs.filter((n) => Number.isInteger(n) && n >= 1 && n <= max))];
  return { muteGroups: uniq(c.keyMuteGroups, mg), dcas: uniq(c.keyDcas, dc) };
}

function currentLayout(ctx: C): { L: Layout; mgs: number[]; dcas: number[]; pages: number } {
  const items = keyItems(ctx, desk()?.shape ?? null);
  // Lay out for every DCA first; when they don't fit, the DCA keys page.
  const L = layout(grid(ctx), items.muteGroups.length, items.dcas.length);
  const per = Math.max(1, L.dcas.length);
  const pages = Math.max(1, Math.ceil(items.dcas.length / per));
  const page = Math.min(ctx.state.value.dcaPage, pages - 1);
  return { L, mgs: items.muteGroups, dcas: items.dcas.slice(page * per, (page + 1) * per), pages };
}

// ---- reading the desk into a snapshot ------------------------------------------------------------

/** "-4.5", "+2", "-∞": a fader level in dB as the desk shows it. */
export function dbText(db: number | null): string {
  if (db === null) return '—';
  if (!Number.isFinite(db) || db <= -89.5) return '-∞';
  const r = Math.round(db * 10) / 10;
  return `${r > 0 ? '+' : ''}${r.toFixed(Math.abs(r) >= 10 ? 0 : 1)}`;
}

function current(d: Mixer): number | null {
  return d.currentScene();
}

function sceneLabel(d: Mixer, i: number | null): string {
  if (i === null) return '—';
  return d.scenes().find((s) => s.index === i)?.name || `${d.shape!.sceneWord} ${i}`;
}

/** The scene before or after the current one that holds data. */
function neighbour(d: Mixer, dir: -1 | 1): SceneRow | null {
  const list = d.scenes();
  const cur = current(d);
  if (cur === null) return dir === 1 ? (list[0] ?? null) : null;
  return (dir === 1 ? list.find((s) => s.index > cur) : [...list].reverse().find((s) => s.index < cur)) ?? null;
}

/** 0..1 on the X32 fader scale, which the screens draw every desk's faders and meters on. */
const pos = (db: number | null) => (db === null ? null : Math.round(dbToFader(db) * 1000) / 1000);

export function snapshot(ctx: C) {
  const d = desk();
  const c = cfg(ctx);
  const p = live()?.shape ?? null;
  const info = d?.info ?? null;
  const cur = p ? current(d!) : null;
  const fader = (f: ReturnType<Mixer['strip']>) => ({ name: f.name, color: f.color, colorName: f.colorName, on: f.on === true, fader: pos(f.db), db: dbText(f.db) });
  return {
    type: 'snapshot',
    connection: d?.connection ?? rt?.probe?.connection ?? 'disconnected',
    statusText: d?.statusText ?? rt?.probe?.text ?? (c.address ? '' : 'Set the desk address in Setup'),
    readOnly: !!d?.readOnly,
    ready: !!p,
    info: info ? { ...info, maker: makerOf(info.model) } : null,
    port: d?.port ?? 0,
    family: p?.family ?? null,
    sceneWord: p?.sceneWord ?? 'Scene',
    main: p?.main ?? null,
    strips: p ? p.strips.map((s) => ({ id: s.id, kind: s.kind, n: s.n, fallback: s.fallback, ...fader(d!.strip(s.id)) })) : [],
    muteGroups: p ? ALL(p.muteGroups).map((n) => ({ n, name: d!.muteGroupName?.(n) ?? '', muted: d!.muteGroup(n) === true })) : [],
    dcas: p ? ALL(p.dcas).map((n) => ({ n, ...fader(d!.dca(n)) })) : [],
    scenes: p ? d!.scenes() : [],
    currentScene: p && cur !== null ? { index: cur, name: sceneLabel(d!, cur) } : null,
    keys: (() => {
      const k = keyItems(ctx, p);
      return { muteGroups: k.muteGroups, dcas: k.dcas };
    })(),
    config: c,
    view: rt?.view ?? 'mutes',
    dcaPage: ctx.state.value.dcaPage,
    armed: rt?.armed ? { what: rt.armed.what, target: rt.armed.target, label: rt.armed.label } : null,
    scanning: !!rt?.scanning,
    found: rt?.found ?? []
  };
}

/** The controller refuses a whole keys.setMany over these limits, so every face is cut to fit. */
export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;

function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

/** A scribble-strip colour, dark enough for white key text. */
function keyTint(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const mix = (v: number) => Math.round(v * 0.38 + 0x18 * 0.62);
  return '#' + [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => mix(v).toString(16).padStart(2, '0')).join('');
}

export function keyFaces(ctx: C): KeySetParams[] {
  const { L, mgs, dcas, pages } = currentLayout(ctx);
  const d = live();
  const c = cfg(ctx);
  const faces: KeySetParams[] = Array.from({ length: L.keys }, (_, index) => ({ index }));
  const set = (k: number, f: Omit<KeySetParams, 'index'>) => {
    if (k >= 0 && k < L.keys) faces[k] = { index: k, ...f };
  };
  if (!d) {
    set(L.main, { label: 'OFFLINE', sublabel: c.address || 'no address', background: DANGER });
    return faces.map(fit);
  }
  const armed = rt?.armed?.key ?? -1;
  mgs.forEach((n, i) => {
    const muted = d.muteGroup(n) === true;
    const name = d.muteGroupName?.(n) ?? '';
    set(L.muteGroups[i], { label: name || `MUTE ${n}`, sublabel: muted ? 'MUTED' : name ? `GROUP ${n}` : 'off', background: muted ? MUTED_BG : DIM_BG });
  });
  dcas.forEach((n, i) => {
    const f = d.dca(n);
    const on = f.on !== false;
    set(L.dcas[i], {
      label: f.name || `DCA ${n}`,
      sublabel: on ? `DCA ${n} ${dbText(f.db)}` : `DCA ${n} MUTED`,
      background: on ? keyTint(f.color) : MUTED_BG
    });
  });
  if (L.page >= 0 && pages > 1) set(L.page, { label: 'MORE DCAs', sublabel: `page ${Math.min(ctx.state.value.dcaPage, pages - 1) + 1}/${pages}` });
  const p = d.shape!;
  const mainOn = d.strip(p.main).on !== false;
  if (armed === L.main) set(L.main, { label: mainOn ? 'MUTE MAIN' : 'UNMUTE', sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
  else set(L.main, { label: 'MAIN', sublabel: mainOn ? 'ON' : 'MUTED', background: mainOn ? LIVE_BG : MUTED_BG });
  const cur = current(d);
  set(L.scene, { label: cur === null ? p.sceneWord.toUpperCase() : sceneLabel(d, cur), sublabel: cur === null ? '—' : `${p.sceneWord === 'Scene' ? 'SCENE' : 'SNAP'} ${cur}` });
  for (const [k, dir, word] of [
    [L.prev, -1, '◀ PREV'],
    [L.next, 1, 'NEXT ▶']
  ] as const) {
    const t = neighbour(d, dir);
    if (!c.allowControls) set(k, { label: word, sublabel: 'VIEW ONLY', background: DIM_BG });
    else if (armed === k) set(k, { label: short(t?.name ?? word, LABEL_MAX), sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
    else set(k, t ? { label: word, sublabel: t.name || `${p.sceneWord} ${t.index}` } : { label: word, sublabel: 'none', background: DIM_BG });
  }
  return faces.map(fit);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  // The screens are drawn even if the keys are refused.
  const keys = clientId ? Promise.resolve() : ctx.keys.setMany(keyFaces(ctx));
  await ctx.ui.send(snapshot(ctx), clientId);
  await keys;
}

function sendMeters(ctx: C): void {
  const d = live();
  if (!d || !rt?.meterClients.size) return;
  const m: Record<string, number> = {};
  for (const [id, db] of d.meters) m[id] = Number.isFinite(db) ? Math.max(-90, Math.round(db * 10) / 10) : -90;
  quiet(ctx.ui.send({ type: 'meters', m }));
}

function updateMeters(ctx: C): void {
  if (!rt) return;
  const want = rt.meterClients.size > 0;
  desk()?.setMeters(want);
  if (want && !rt.meterTimer) rt.meterTimer = setInterval(() => sendMeters(ctx), METER_MS);
  if (!want && rt.meterTimer) {
    clearInterval(rt.meterTimer);
    rt.meterTimer = null;
  }
}

// ---- connection ----------------------------------------------------------------------------------

/** (Re)connects to the configured desk. Reads only. */
function connect(ctx: C, force = false): void {
  if (!rt) return;
  const { address, port, desk: type } = cfg(ctx);
  const key = `${type} ${address} ${port}`;
  if (!force && rt.key === key && (rt.desk || rt.probe)) return;
  rt.key = key;
  const gen = ++rt.gen;
  disarm();
  rt.desk?.removeAllListeners();
  rt.desk?.stop();
  rt.desk = null;
  rt.probe = null;
  if (!address) {
    quiet(ctx.status('disconnected', 'Set the desk address in Setup'));
    quiet(draw(ctx));
    return;
  }
  if (type !== 'auto') return attach(ctx, type, address, port);
  // Which kind of desk is it? /xinfo and /? ask it to name itself, which changes nothing.
  const fast = Number(process.env.RCS_MIXER_FAST) > 0;
  const r = rt;
  r.probe = { connection: 'connecting', text: `Looking for the desk at ${address}…` };
  quiet(ctx.status('connecting', r.probe.text));
  void (async () => {
    while (rt === r && r.gen === gen) {
      const found = await probe(address, port, fast ? 400 : 1500);
      if (rt !== r || r.gen !== gen) return;
      if (found) {
        r.probe = null;
        return attach(ctx, found.type, address, port);
      }
      r.probe = { connection: 'disconnected', text: `No desk answers at ${address}` };
      quiet(ctx.status('disconnected', r.probe.text));
      quiet(draw(ctx));
      await new Promise((res) => setTimeout(res, fast ? 200 : 3000));
    }
  })();
}

function attach(ctx: C, type: 'x32' | 'wing', address: string, port: number): void {
  if (!rt) return;
  const fast = Number(process.env.RCS_MIXER_FAST) > 0; // shorter timers for the tests
  const d = createMixer(type, address, port, fast);
  rt.desk = d;
  d.on('status', (connection, text) => {
    if (rt?.desk !== d) return;
    quiet(ctx.status(connection, text));
    quiet(draw(ctx));
  });
  d.on('change', () => {
    if (rt?.desk !== d) return;
    quiet(clampPage(ctx).then(() => draw(ctx)));
  });
  quiet(ctx.status('connecting', `Connecting to ${address}…`));
  d.start();
  updateMeters(ctx);
  quiet(draw(ctx));
}

async function clampPage(ctx: C): Promise<void> {
  const { pages } = currentLayout(ctx);
  if (ctx.state.value.dcaPage >= pages) await ctx.state.patch({ dcaPage: 0 });
}

// ---- operator actions: the only things that change the desk --------------------------------------

function mayControl(ctx: C): Mixer | null {
  const d = live();
  if (!d) {
    quiet(ctx.notify('Not connected to the desk', 'warning'));
    return null;
  }
  if (!cfg(ctx).allowControls) {
    quiet(ctx.notify('This module only reads. Turn on Allow controls in Setup to change the desk.', 'warning'));
    return null;
  }
  if (d.readOnly) {
    quiet(ctx.notify("The desk's OSC is set to read only, so it ignores changes. Turn that off on the desk to use them.", 'warning'));
    return null;
  }
  return d;
}

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

async function change(ctx: C, what: string, who: string, act: (d: Mixer) => Promise<void>): Promise<void> {
  const d = mayControl(ctx);
  if (!d) return;
  try {
    await act(d);
    await ctx.log('info', `${what} (${who})`);
  } catch (e) {
    await ctx.notify(`${what}: ${(e as Error).message}`, 'error');
  }
  await draw(ctx);
}

async function setMuteGroup(ctx: C, n: number, muted: boolean, who: string): Promise<void> {
  const p = live()?.shape;
  if (!p || !Number.isInteger(n) || n < 1 || n > p.muteGroups) return;
  await change(ctx, `Mute group ${n} ${muted ? 'on' : 'off'}`, who, (d) => d.setMuteGroup(n, muted));
}

async function setDca(ctx: C, n: number, on: boolean, who: string): Promise<void> {
  const d = live();
  const p = d?.shape;
  if (!p || !Number.isInteger(n) || n < 1 || n > p.dcas) return;
  const name = d!.dca(n).name;
  await change(ctx, `DCA ${n}${name ? ` ${name}` : ''} ${on ? 'unmuted' : 'muted'}`, who, (x) => x.setDcaOn(n, on));
}

async function setStrip(ctx: C, id: string, on: boolean, who: string): Promise<void> {
  const d = live();
  const s = d?.shape?.strips.find((x) => x.id === id);
  if (!s) return;
  const name = d!.strip(id).name || s.fallback;
  await change(ctx, `${name} ${on ? 'unmuted' : 'muted'}`, who, (x) => x.setStripOn(id, on));
}

async function loadScene(ctx: C, index: number, who: string): Promise<void> {
  const d = mayControl(ctx);
  if (!d) return;
  const p = d.shape!;
  if (!d.scenes().some((s) => s.index === index)) {
    await ctx.notify(`${p.sceneWord} ${index} is empty`, 'warning');
    return;
  }
  const what = `${p.sceneWord} ${index} ${sceneLabel(d, index)}`;
  try {
    await d.loadScene(index);
    await ctx.log('info', `Loaded ${what} (${who})`);
    await ctx.notify(`Loaded ${what}`);
  } catch (e) {
    await ctx.notify(`${what} not loaded: ${(e as Error).message}`, 'error');
  }
  await draw(ctx);
}

/** value: 0..1 on the X32 fader scale the screens draw. */
async function setFader(ctx: C, id: string, value: number, clientId: string): Promise<void> {
  // Faders move from the web view only: a touch on the rack panel is too easy to make by accident.
  if (clientId === 'panel') return;
  const d = live();
  if (!d || !cfg(ctx).allowControls || d.readOnly || !Number.isFinite(value)) return;
  const p = d.shape!;
  const m = /^dca\/(\d+)$/.exec(id);
  const ok = m ? Number(m[1]) >= 1 && Number(m[1]) <= p.dcas : p.strips.some((s) => s.id === id);
  if (!ok) return;
  try {
    await d.setFaderDb(id, faderToDb(Math.min(1, Math.max(0, value))));
  } catch {
    // A drag sends many; the next one or the desk's own report puts the screen right.
  }
  await draw(ctx);
}

/** First press arms MAIN, PREV or NEXT; a second press of the same key within CONFIRM_MS acts. */
async function pressArmed(ctx: C, index: number, what: 'main' | 'scene', target: number, label: string): Promise<void> {
  if (!rt) return;
  const a = rt.armed;
  if (a && a.key === index && a.what === what && a.target === target) {
    disarm();
    await draw(ctx);
    if (what === 'main') await setStrip(ctx, live()!.shape!.main, target === 1, 'the panel keys');
    else await loadScene(ctx, target, 'the panel keys');
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    what,
    target,
    label,
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key says PRESS AGAIN; nothing is sent yet
}

// ---- the module's own settings -------------------------------------------------------------------

async function setConfig(ctx: C, changes: Partial<Config>): Promise<void> {
  const next = { ...cfg(ctx) };
  if (changes.address !== undefined) {
    const a = String(changes.address).trim();
    if (!validAddress(a)) {
      await ctx.notify('That is not an IP address or host name', 'warning');
      return draw(ctx);
    }
    next.address = a;
  }
  if (changes.desk !== undefined) next.desk = changes.desk === 'x32' || changes.desk === 'wing' ? changes.desk : 'auto';
  if (changes.port !== undefined) {
    const p = Number(changes.port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      await ctx.notify('Port must be 1 to 65535, or empty to find it', 'warning');
      return draw(ctx);
    }
    next.port = p;
  }
  const list = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= max))].slice(0, max) : null);
  if (changes.keyMuteGroups !== undefined) next.keyMuteGroups = list(changes.keyMuteGroups, 8) ?? next.keyMuteGroups;
  if (changes.keyDcas !== undefined) next.keyDcas = list(changes.keyDcas, 16) ?? next.keyDcas;
  if (changes.allowControls !== undefined) {
    next.allowControls = !!changes.allowControls;
    if (!next.allowControls) disarm();
  }
  await ctx.setConfig(next);
  connect(ctx);
  await clampPage(ctx);
  await draw(ctx);
}

async function scan(ctx: C): Promise<void> {
  if (!rt || rt.scanning) return;
  const r = rt;
  r.scanning = true;
  await draw(ctx);
  const extra = (process.env.RCS_MIXER_SCAN ?? '').split(',').filter(Boolean);
  try {
    r.found = await findAll(Number(process.env.RCS_MIXER_SCAN_MS) || 2000, extra);
  } finally {
    r.scanning = false;
  }
  if (rt === r) await draw(ctx);
}

/** Moves the strip highlight when the module changed page itself; older hosts lack strip.select. */
function highlight(ctx: C, view: View): void {
  const strip = ctx.strip as typeof ctx.strip & { select?(id: string): Promise<void> };
  void strip.select?.(view).catch(() => {});
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: every DCA without paging. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: an armed key may have moved and the DCA pages changed.
  async deck(ctx) {
    disarm();
    await clampPage(ctx);
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    rt?.desk?.stop();
    rt = { desk: null, key: '', gen: 0, probe: null, view: 'mutes', armed: null, meterClients: new Set(), meterTimer: null, scanning: false, found: [] };
    await ctx.state.init({ dcaPage: 0 });
    await ctx.strip.set([
      { id: 'mutes', label: 'Mutes', icon: 'assets/mutes.svg' },
      { id: 'channels', label: 'Channels', icon: 'assets/channels.svg' },
      { id: 'scenes', label: 'Scenes', icon: 'assets/scenes.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    connect(ctx); // reads only: no changes to the desk on start, whatever the reason
    await draw(ctx);
  },

  stop() {
    disarm();
    if (rt?.meterTimer) clearInterval(rt.meterTimer);
    rt?.desk?.removeAllListeners();
    rt?.desk?.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!owned) disarm();
    else await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const { L, mgs, dcas, pages } = currentLayout(ctx);
    const d = live();
    const mg = L.muteGroups.indexOf(index);
    const dc = L.dcas.indexOf(index);
    if (index !== L.main && index !== L.prev && index !== L.next && rt.armed) disarm();
    if (mg >= 0 && mgs[mg] !== undefined) {
      if (d) await setMuteGroup(ctx, mgs[mg], d.muteGroup(mgs[mg]) !== true, 'the panel keys');
      return draw(ctx);
    }
    if (dc >= 0 && dcas[dc] !== undefined) {
      if (d) await setDca(ctx, dcas[dc], d.dca(dcas[dc]).on === false, 'the panel keys');
      return draw(ctx);
    }
    if (index === L.page && pages > 1) {
      await ctx.state.patch({ dcaPage: (ctx.state.value.dcaPage + 1) % pages });
      return draw(ctx);
    }
    if (index === L.scene) {
      rt.view = 'scenes';
      highlight(ctx, 'scenes');
      return draw(ctx);
    }
    if (!d) return;
    if (index === L.main) {
      if (!mayControl(ctx)) return;
      const on = d.strip(d.shape!.main).on !== false;
      return pressArmed(ctx, index, 'main', on ? 0 : 1, on ? 'Mute main' : 'Unmute main');
    }
    if (index === L.prev || index === L.next) {
      if (!mayControl(ctx)) return;
      const t = neighbour(d, index === L.prev ? -1 : 1);
      if (!t) return;
      return pressArmed(ctx, index, 'scene', t.index, t.name);
    }
  },

  async strip(ctx, id) {
    if (!rt || !VIEWS.includes(id as View)) return;
    rt.view = id as View;
    await draw(ctx);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') return draw(ctx, clientId);
    rt?.meterClients.delete(clientId);
    updateMeters(ctx);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    const who = clientId === 'panel' ? 'the panel' : 'the web view';
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      case 'meters':
        if (m.on) rt.meterClients.add(clientId);
        else rt.meterClients.delete(clientId);
        updateMeters(ctx);
        return;
      case 'muteGroup':
        return setMuteGroup(ctx, Number(m.n), !!m.muted, who);
      case 'dca':
        return setDca(ctx, Number(m.n), !!m.on, who);
      case 'strip':
        return typeof m.id === 'string' ? setStrip(ctx, m.id, !!m.on, who) : undefined;
      case 'load':
        return loadScene(ctx, Number(m.index), who);
      case 'fader':
        return typeof m.id === 'string' ? setFader(ctx, m.id, Number(m.value), clientId) : undefined;
      case 'faderDb':
        return typeof m.id === 'string' ? setFader(ctx, m.id, dbToFader(Number(m.db)), clientId) : undefined;
      case 'view':
        if (VIEWS.includes(m.view)) {
          rt.view = m.view;
          highlight(ctx, m.view);
        }
        return draw(ctx);
      case 'config':
        return setConfig(ctx, m.config ?? {});
      case 'scan':
        return scan(ctx);
      case 'reconnect':
        connect(ctx, true);
        return draw(ctx);
    }
  }
});
