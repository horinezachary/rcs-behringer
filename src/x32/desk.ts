// One X32, M32, X Air or MR desk over OSC/UDP. Reads only, except set() and load(), which index.ts
// calls on a confirmed operator action with Allow controls on.
//
// How the desk talks: every setting is an address. Sending an address with no arguments asks for its
// value; the desk answers with the same address and the value. /xinfo names the desk (ip, name,
// model, firmware) and is the heartbeat. /xremote asks the desk to push every change made anywhere
// for the next 10 seconds, so it is repeated. /meters subscribes to a bank of meters for 10 seconds.
// UDP drops packets without saying so, so the module only ever shows what the desk reported: after a
// set it asks for the value again rather than trusting what it sent (the desk does not push a
// change back to the client that made it).

import { createSocket, type Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { decode, encodeMessage, first, messages, type ArgLike, type OscMessage } from '../osc.js';
import type { Connection, DeskInfo, Fader, Mixer, SceneRow } from '../mixer.js';
import { colorOf, dbToFader, dcaPaths, faderToDb, familyOf, muteGroupPath, parseMeterBlob, profileFor, snapFader, stripPaths, X32_PORT, XAIR_PORT, type Profile } from './model.js';

export interface DeskOptions {
  /** Heartbeat (/xinfo) interval. */
  pollMs?: number;
  /** /xremote and /meters renewal; the desk drops both after 10 s. */
  renewMs?: number;
  /** No answer of any kind for this long: the desk is gone. */
  timeoutMs?: number;
  /** How long to wait for an answer to a read before asking again. */
  readTimeoutMs?: number;
}

const IN_FLIGHT = 16;
const TRIES = 3;

export class X32Desk extends EventEmitter implements Mixer {
  connection: Connection = 'connecting';
  statusText = '';
  /** True once the whole tree has been read since the desk (re)appeared. */
  ready = false;
  info: DeskInfo | null = null;
  profile: Profile | null = null;
  /** Everything read from the desk, by address. Memory only. */
  readonly values = new Map<string, number | string>();
  /** Latest meter level per strip id, in dB. */
  readonly meters = new Map<string, number>();
  /** The port that answered: the configured one, or 10023 / 10024 found by asking both. */
  port: number;

  private sock: Socket | null = null;
  private stopped = false;
  private lastHeard = 0;
  private timers: NodeJS.Timeout[] = [];
  private known = new Set<string>();
  private queue: string[] = [];
  private inFlight = new Map<string, { tries: number; at: number }>();
  private failedShapes = new Set<string>();
  private waiters = new Map<string, (() => void)[]>();
  private changeTimer: NodeJS.Timeout | null = null;
  private changed = new Set<string>();
  private wantMeters = false;
  private lastScene: number | null = null;
  private readonly o: Required<DeskOptions>;

  constructor(
    readonly host: string,
    /** 0: find out (10023 for X32/M32, 10024 for X Air/MR). */
    readonly configuredPort = 0,
    opts: DeskOptions = {}
  ) {
    super();
    this.port = configuredPort;
    this.o = { pollMs: 2000, renewMs: 8000, timeoutMs: 6000, readTimeoutMs: 400, ...opts };
  }

  start(): void {
    this.stopped = false;
    const sock = createSocket('udp4');
    this.sock = sock;
    sock.on('message', (buf) => this.onPacket(buf));
    sock.on('error', (e) => this.setStatus('disconnected', `Network error: ${e.message}`));
    sock.bind(0, () => {
      if (this.stopped) return;
      this.hello();
      this.every(this.o.pollMs, () => this.tick());
      this.every(this.o.renewMs, () => this.renew());
      this.every(Math.max(50, Math.round(this.o.readTimeoutMs / 2)), () => this.pump());
    });
    this.setStatus('connecting', `Looking for the desk at ${this.host}…`);
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    try {
      this.sock?.close();
    } catch {
      // already closed
    }
    this.sock = null;
    for (const list of this.waiters.values()) for (const w of list) w();
    this.waiters.clear();
  }

  /** Meters are subscribed only while some screen shows them. */
  setMeters(on: boolean): void {
    if (on === this.wantMeters) return;
    this.wantMeters = on;
    if (!on) this.meters.clear();
    if (on && this.ready) this.subscribeMeters();
  }

  num(address: string): number | null {
    const v = this.values.get(address);
    return typeof v === 'number' ? v : null;
  }

  str(address: string): string {
    const v = this.values.get(address);
    return typeof v === 'string' ? v : '';
  }

  get shape(): Profile | null {
    return this.ready ? this.profile : null;
  }

  // ---- the Mixer view of the tree -----------------------------------------------------------------

  private fader(p: { on: string; fader: string; name: string; color: string }): Fader {
    const c = colorOf(this.num(p.color));
    const on = this.num(p.on);
    const f = this.num(p.fader);
    return { name: this.str(p.name), color: c.hex, colorName: c.name, on: on === null ? null : on === 1, db: f === null ? null : faderToDb(f) };
  }

  strip(id: string): Fader {
    return this.fader(stripPaths(id));
  }

  dca(n: number): Fader {
    return this.fader(dcaPaths(n));
  }

  muteGroup(n: number): boolean | null {
    const v = this.num(muteGroupPath(n));
    return v === null ? null : v === 1;
  }

  /** Scenes that hold data: hasdata on X32 when the desk answers it, else a name. */
  scenes(): SceneRow[] {
    const p = this.profile;
    if (!p) return [];
    const out: SceneRow[] = [];
    for (let i = p.firstScene; i < p.firstScene + p.scenes; i++) {
      const name = this.str(p.sceneName(i));
      const has = p.sceneHasData ? this.num(p.sceneHasData(i)) : null;
      if (has === 1 || (has === null && name)) out.push({ index: i, name });
    }
    return out;
  }

  currentScene(): number | null {
    return this.profile ? this.num(this.profile.currentScene) : null;
  }

  // ---- operator actions (called only from index.ts, after its checks) ----------------------------

  setStripOn(id: string, on: boolean): Promise<void> {
    if (!this.profile?.strips.some((s) => s.id === id)) return Promise.reject(new Error('No such strip'));
    return this.set(stripPaths(id).on, on ? 1 : 0);
  }

  setDcaOn(n: number, on: boolean): Promise<void> {
    return this.set(dcaPaths(n).on, on ? 1 : 0);
  }

  setMuteGroup(n: number, on: boolean): Promise<void> {
    return this.set(muteGroupPath(n), on ? 1 : 0);
  }

  setFaderDb(target: string, db: number): Promise<void> {
    const m = /^dca\/(\d+)$/.exec(target);
    const address = m ? dcaPaths(Number(m[1])).fader : stripPaths(target).fader;
    return this.set(address, { type: 'f', value: snapFader(dbToFader(db)) });
  }

  loadScene(index: number): Promise<void> {
    return this.load(index);
  }

  /**
   * Sets one value, then asks the desk for it again. Resolves once the desk has answered, so the
   * caller can show what the desk now holds. Rejects when the desk does not answer.
   */
  async set(address: string, value: ArgLike): Promise<void> {
    if (!this.ready) throw new Error('Not connected to the desk');
    this.send(address, [value]);
    await this.confirm(address);
  }

  /** Loads a scene (X32) or snapshot (X Air). */
  async load(index: number): Promise<void> {
    const p = this.profile;
    if (!this.ready || !p) throw new Error('Not connected to the desk');
    this.send(p.loadScene, [index]);
    await this.confirm(p.currentScene);
  }

  // ---- reading ------------------------------------------------------------------------------------

  private every(ms: number, f: () => void): void {
    this.timers.push(setInterval(f, ms));
  }

  private send(address: string, args: ArgLike[] = [], port = this.port): void {
    if (!this.sock || this.stopped || !port) return;
    try {
      this.sock.send(encodeMessage(address, args), port, this.host, (e) => {
        if (e && !this.stopped) this.setStatus('disconnected', `Can't reach ${this.host}: ${e.message}`);
      });
    } catch {
      // socket closing
    }
  }

  /** /xinfo to the configured port, or to both when the port is not set. */
  private hello(): void {
    if (this.configuredPort) this.send('/xinfo', [], this.configuredPort);
    else {
      this.send('/xinfo', [], X32_PORT);
      this.send('/xinfo', [], XAIR_PORT);
    }
  }

  private tick(): void {
    if (this.stopped) return;
    if (!this.info) return this.hello();
    if (Date.now() - this.lastHeard > this.o.timeoutMs) {
      this.lost();
      return;
    }
    this.send('/xinfo');
  }

  private renew(): void {
    if (!this.info || this.stopped) return;
    this.send('/xremote');
    if (this.wantMeters) this.subscribeMeters();
  }

  private subscribeMeters(): void {
    const p = this.profile;
    if (!p) return;
    // X Air takes a time factor after the bank name; the X32 banks used here take none. Unverified.
    for (const b of p.meters) this.send('/meters', p.family === 'xair' ? [b.name, 0] : [b.name]);
  }

  private lost(): void {
    const was = this.info;
    this.info = null;
    this.ready = false;
    this.queue = [];
    this.inFlight.clear();
    this.meters.clear();
    if (!this.configuredPort) this.port = 0;
    this.setStatus('disconnected', was ? `${was.name || 'The desk'} stopped answering` : `No answer from ${this.host}`);
    this.emitChange('*');
    this.hello();
  }

  private found(m: OscMessage, port: number): void {
    const [ip, name, model, firmware] = m.args.map((a) => (a.type === 's' ? a.value : ''));
    const info = { ip: ip ?? '', name: name ?? '', model: model ?? '', firmware: firmware ?? '' };
    const prev = this.info;
    const changedModel = prev?.model !== info.model;
    this.info = info;
    if (prev) {
      if (info.name !== prev.name) this.emitChange('xinfo');
      return;
    }
    if (!this.port) this.port = port;
    if (changedModel || !this.profile) this.profile = profileFor(info.model || (port === XAIR_PORT ? 'XR18' : 'X32'));
    this.setStatus('connecting', `Reading ${info.name || info.model || 'the desk'}…`);
    this.send('/xremote');
    this.readAll();
  }

  /** Everything the module shows. Reading is only asking; nothing on the desk changes. */
  private readAll(): void {
    const p = this.profile!;
    const list: string[] = [];
    for (const s of p.strips) list.push(...Object.values(stripPaths(s.id)));
    for (let n = 1; n <= p.dcas; n++) list.push(...Object.values(dcaPaths(n)));
    for (let n = 1; n <= p.muteGroups; n++) list.push(muteGroupPath(n));
    list.push(p.currentScene);
    for (let i = p.firstScene; i < p.firstScene + p.scenes; i++) {
      if (p.sceneHasData) list.push(p.sceneHasData(i));
      list.push(p.sceneName(i));
    }
    for (const a of list) this.known.add(a);
    this.ready = false;
    this.failedShapes.clear();
    this.queue = list;
    this.inFlight.clear();
    this.pump();
  }

  /** Keeps up to IN_FLIGHT reads outstanding; asks again for one with no answer, up to TRIES times. */
  private pump(): void {
    if (this.stopped || !this.info) return;
    const now = Date.now();
    for (const [a, f] of this.inFlight) {
      if (now - f.at < this.o.readTimeoutMs) continue;
      if (f.tries >= TRIES) {
        this.inFlight.delete(a);
        // A path the desk doesn't know (scene hasdata on older firmware, say): skip the rest like it.
        const shape = a.replace(/\d+/g, '#');
        this.failedShapes.add(shape);
        this.queue = this.queue.filter((q) => q.replace(/\d+/g, '#') !== shape);
        this.wake(a);
        continue;
      }
      f.tries++;
      f.at = now;
      this.send(a);
    }
    while (this.inFlight.size < IN_FLIGHT && this.queue.length) {
      const a = this.queue.shift()!;
      this.inFlight.set(a, { tries: 1, at: now });
      this.send(a);
    }
    if (!this.ready && this.info && !this.queue.length && !this.inFlight.size) {
      this.ready = true;
      this.lastScene = this.num(this.profile!.currentScene);
      const i = this.info;
      this.setStatus('connected', `${i.model}${i.name ? ` "${i.name}"` : ''}`);
      if (this.wantMeters) this.subscribeMeters();
      this.emitChange('*');
    }
  }

  private confirm(address: string, ms = 1500): Promise<void> {
    return new Promise((resolve, reject) => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error("The desk didn't confirm the change"));
      }, ms);
      const ask = setTimeout(() => this.send(address), 40);
      const list = this.waiters.get(address) ?? [];
      list.push(() => {
        if (done) return;
        done = true;
        clearTimeout(t);
        clearTimeout(ask);
        resolve();
      });
      this.waiters.set(address, list);
    });
  }

  private wake(address: string): void {
    const list = this.waiters.get(address);
    if (!list) return;
    this.waiters.delete(address);
    for (const w of list) w();
  }

  private onPacket(buf: Buffer): void {
    if (this.stopped) return;
    let ms: OscMessage[];
    try {
      ms = messages(decode(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)));
    } catch {
      return; // not OSC, or cut short: ignore it
    }
    this.lastHeard = Date.now();
    for (const m of ms) this.onMessage(m);
  }

  private onMessage(m: OscMessage): void {
    if (m.address === '/xinfo') return this.found(m, this.port || (familyOf(m.args[2]?.type === 's' ? m.args[2].value : '') === 'xair' ? XAIR_PORT : X32_PORT));
    if (!this.info) return;
    const p = this.profile!;
    const bank = p.meters.find((b) => b.name === m.address);
    if (bank) {
      const blob = m.args.find((a) => a.type === 'b');
      if (!blob || !this.wantMeters) return;
      const vals = parseMeterBlob(blob.value as Uint8Array, bank.format);
      const seen = new Set<string>();
      bank.order.forEach((id, i) => {
        if (!id || i >= vals.length) return;
        // A stereo pair repeats the id: show the louder side.
        const v = vals[i];
        this.meters.set(id, seen.has(id) ? Math.max(this.meters.get(id) ?? -Infinity, v) : v);
        seen.add(id);
      });
      this.emit('meters');
      return;
    }
    if (!this.known.has(m.address)) return;
    const v = first(m);
    if (v === null || typeof v === 'boolean') return;
    const had = this.values.get(m.address);
    this.values.set(m.address, v);
    this.inFlight.delete(m.address);
    this.wake(m.address);
    if (had !== v) this.emitChange(m.address);
    // Someone loaded a scene at the desk: read everything again (names, mutes and faders all move).
    if (m.address === p.currentScene && this.ready && typeof v === 'number' && v !== this.lastScene) {
      this.lastScene = v;
      this.rereadAfterScene();
    }
  }

  private rereadTimer: NodeJS.Timeout | null = null;
  private rereadAfterScene(): void {
    if (this.rereadTimer) clearTimeout(this.rereadTimer);
    this.rereadTimer = setTimeout(() => {
      this.rereadTimer = null;
      if (this.stopped || !this.info) return;
      const p = this.profile!;
      const list: string[] = [];
      for (const s of p.strips) list.push(...Object.values(stripPaths(s.id)));
      for (let n = 1; n <= p.dcas; n++) list.push(...Object.values(dcaPaths(n)));
      for (let n = 1; n <= p.muteGroups; n++) list.push(muteGroupPath(n));
      this.queue.push(...list.filter((a) => !this.queue.includes(a) && !this.failedShapes.has(a.replace(/\d+/g, '#'))));
      this.pump();
    }, 150);
  }

  private emitChange(address: string): void {
    this.changed.add(address);
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const list = [...this.changed];
      this.changed.clear();
      if (!this.stopped) this.emit('change', list);
    }, 30);
  }

  private setStatus(c: Connection, text: string): void {
    if (this.stopped) return;
    this.connection = c;
    this.statusText = text;
    this.emit('status', c, text);
  }
}

export interface FoundDesk extends DeskInfo {
  family: 'x32' | 'xair' | 'wing';
  /** The address the answer came from, which is what to put in Setup. */
  address: string;
  port: number;
}

/**
 * Asks every desk on the local network to name itself: /xinfo broadcast on 10023 and 10024. A read.
 * `targets` adds unicast addresses (host:port), which the tests and the simulator use.
 */
export function findDesks(ms = 2000, targets: string[] = []): Promise<FoundDesk[]> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    const found = new Map<string, FoundDesk>();
    const done = () => {
      try {
        sock.close();
      } catch {
        // closed
      }
      resolve([...found.values()].sort((a, b) => a.address.localeCompare(b.address)));
    };
    sock.on('error', () => done());
    sock.on('message', (buf, rinfo) => {
      try {
        for (const m of messages(decode(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)))) {
          if (m.address !== '/xinfo') continue;
          const [ip, name, model, firmware] = m.args.map((a) => (a.type === 's' ? a.value : ''));
          found.set(`${rinfo.address}:${rinfo.port}`, { family: familyOf(model ?? ''), address: rinfo.address, port: rinfo.port, ip: ip ?? '', name: name ?? '', model: model ?? '', firmware: firmware ?? '' });
        }
      } catch {
        // not OSC
      }
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // no broadcast here: unicast targets still work
      }
      const msg = encodeMessage('/xinfo');
      const ask = (host: string, port: number) => sock.send(msg, port, host, () => {});
      const round = () => {
        if (!targets.length || process.env.RCS_MIXER_BROADCAST !== '0') {
          ask('255.255.255.255', X32_PORT);
          ask('255.255.255.255', XAIR_PORT);
        }
        for (const t of targets) {
          const [h, p] = t.split(':');
          ask(h, Number(p) || X32_PORT);
        }
      };
      round();
      setTimeout(round, Math.min(500, ms / 3)); // once more, in case the first was lost
      setTimeout(done, ms);
    });
  });
}
