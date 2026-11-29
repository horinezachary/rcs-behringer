// A WING, WING Compact or WING Rack as a Mixer. WingClient (client.ts) reads the desk by polling and
// never subscribes: WING sends its change feed to one client only, and a rack unit that took it would
// cut off Companion or any other OSC app on the same desk. Changes go out only from the set methods,
// which index.ts calls on an operator action with Allow controls on; WING doesn't echo a set, so each
// waits until a read shows the new value.
//
// Not yet tried on a real desk. Meters need WING's native protocol (TCP 2222), not OSC, so a WING
// shows no meters for now.

import { EventEmitter } from 'node:events';
import type { Connection, DeskInfo, Fader, Mixer, SceneRow, Shape, StripDef, StripKind } from '../mixer.js';
import { osc } from '../osc.js';
import { WingClient } from './client.js';
import { COLOURS, DEFAULT_PORT, KINDS, LIB, OSC_READ_ONLY, modelName, path, type Kind } from './protocol.js';

const STRIP_KINDS: [Kind, StripKind, string][] = [
  ['ch', 'ch', 'Ch'],
  ['aux', 'aux', 'Aux'],
  ['bus', 'bus', 'Bus'],
  ['mtx', 'mtx', 'Mtx'],
  ['main', 'main', 'Main']
];

export function wingShape(): Shape {
  const strips: StripDef[] = [];
  for (const [kind, as, word] of STRIP_KINDS) for (let n = 1; n <= KINDS[kind].count; n++) strips.push({ id: `${kind}/${n}`, kind: as, n, fallback: `${word} ${n}` });
  return { family: 'wing', strips, muteGroups: KINDS.mgrp.count, dcas: KINDS.dca.count, sceneWord: 'Snapshot', main: 'main/1' };
}

export interface WingOptions {
  fastMs?: number;
  stripMs?: number;
  nameMs?: number;
  timeoutMs?: number;
}

export class WingDesk extends EventEmitter implements Mixer {
  readonly client: WingClient;
  readonly meters = new Map<string, number>();
  connection: Connection = 'connecting';
  statusText = '';
  private readonly _shape = wingShape();
  private stopped = false;

  constructor(
    readonly host: string,
    readonly configuredPort = 0,
    o: WingOptions = {}
  ) {
    super();
    this.client = new WingClient({ host, port: configuredPort || DEFAULT_PORT, ...o });
    this.client.on('change', () => {
      if (this.stopped) return;
      this.update();
      this.emit('change', ['*']);
    });
  }

  get port(): number {
    return this.client.port;
  }

  get ready(): boolean {
    const c = this.client;
    return c.reachable && !!c.info && c.values.has(path('mgrp', 1, 'mute'));
  }

  get info(): DeskInfo | null {
    const i = this.client.info;
    return i ? { ip: i.ip, name: i.name, model: modelName(i.model), firmware: i.firmware } : null;
  }

  get shape(): Shape | null {
    return this.ready ? this._shape : null;
  }

  /** The desk's own "OSC read only" switch: on, it ignores every set. */
  get readOnly(): boolean | null {
    const v = this.client.value(OSC_READ_ONLY)?.num;
    return v === undefined ? null : v !== 0;
  }

  start(): void {
    this.stopped = false;
    this.update();
    this.client.start();
  }

  stop(): void {
    this.stopped = true;
    this.client.removeAllListeners();
    this.client.stop();
  }

  setMeters(): void {
    // No meters over OSC on WING.
  }

  private update(): void {
    const c = this.client;
    let conn: Connection;
    let text: string;
    if (this.ready) {
      conn = 'connected';
      const i = this.info!;
      text = `${i.model}${i.name ? ` "${i.name}"` : ''}${this.readOnly ? ' · OSC read only' : ''}`;
    } else if (c.reachable) {
      conn = 'connecting';
      text = `Reading ${c.info?.name || 'the desk'}…`;
    } else if (c.lastError) {
      conn = 'disconnected';
      text = c.lastError === 'No answer from the desk' ? `No answer from ${this.host}` : c.lastError;
    } else {
      conn = 'connecting';
      text = `Looking for the desk at ${this.host}…`;
    }
    if (conn === this.connection && text === this.statusText) return;
    this.connection = conn;
    this.statusText = text;
    this.emit('status', conn, text);
  }

  private fader(kind: Kind, n: number): Fader {
    const c = this.client;
    const col = c.value(path(kind, n, 'col'))?.num;
    const colour = col !== undefined && col >= 1 ? COLOURS[col] : undefined;
    const mute = c.value(path(kind, n, 'mute'))?.num;
    const fdr = c.value(path(kind, n, 'fdr'))?.num;
    return {
      name: c.value(path(kind, n, 'name'))?.text ?? '',
      color: colour?.hex ?? '#3A3D44',
      colorName: colour?.name ?? 'Off',
      on: mute === undefined ? null : mute === 0,
      db: fdr === undefined ? null : fdr <= -140 ? -Infinity : fdr
    };
  }

  private split(id: string): [Kind, number] | null {
    const m = /^(ch|aux|bus|mtx|main)\/(\d+)$/.exec(id);
    if (!m) return null;
    const kind = m[1] as Kind;
    const n = Number(m[2]);
    return n >= 1 && n <= KINDS[kind].count ? [kind, n] : null;
  }

  strip(id: string): Fader {
    const k = this.split(id);
    return k ? this.fader(k[0], k[1]) : { name: '', color: '#3A3D44', colorName: 'Off', on: null, db: null };
  }

  dca(n: number): Fader {
    return this.fader('dca', n);
  }

  muteGroup(n: number): boolean | null {
    const v = this.client.value(path('mgrp', n, 'mute'))?.num;
    return v === undefined ? null : v !== 0;
  }

  muteGroupName(n: number): string {
    return this.client.value(path('mgrp', n, 'name'))?.text ?? '';
  }

  /** The open show's scenes, numbered from 1 as the desk numbers them. Empty when no show is open. */
  scenes(): SceneRow[] {
    if (!this.client.value(LIB.show)?.text) return [];
    return this.client.scenes.map((name, i) => ({ index: i + 1, name }));
  }

  currentScene(): number | null {
    if (!this.scenes().length) return null;
    const v = this.client.value(LIB.index)?.num;
    return v ? v : null;
  }

  // ---- operator actions ---------------------------------------------------------------------------

  private check(): void {
    if (!this.ready) throw new Error('Not connected to the desk');
    if (this.readOnly) throw new Error("The desk's OSC is set to read only, so it ignores changes. Turn that off on the desk to use them");
  }

  /** Waits until a read shows what was asked for; WING doesn't echo a set. */
  private until(ok: () => boolean, ask: string[], ms = 1500): Promise<void> {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const asks = [150, 500, 900].map((d) => setTimeout(() => ask.forEach((a) => this.client.get(a)), d));
      const tick = setInterval(() => {
        if (this.stopped || ok()) {
          clearInterval(tick);
          asks.forEach(clearTimeout);
          resolve();
        } else if (Date.now() - t0 > ms) {
          clearInterval(tick);
          asks.forEach(clearTimeout);
          reject(new Error("The desk didn't confirm the change"));
        }
      }, 20);
    });
  }

  private async setInt(address: string, v: number): Promise<void> {
    this.check();
    this.client.set([{ address, arg: osc.i(v) }]);
    await this.until(() => this.client.value(address)?.num === v, [address]);
  }

  setStripOn(id: string, on: boolean): Promise<void> {
    const k = this.split(id);
    if (!k) return Promise.reject(new Error('No such strip'));
    return this.setInt(path(k[0], k[1], 'mute'), on ? 0 : 1);
  }

  setDcaOn(n: number, on: boolean): Promise<void> {
    return this.setInt(path('dca', n, 'mute'), on ? 0 : 1);
  }

  setMuteGroup(n: number, on: boolean): Promise<void> {
    return this.setInt(path('mgrp', n, 'mute'), on ? 1 : 0);
  }

  async setFaderDb(target: string, db: number): Promise<void> {
    this.check();
    const m = /^dca\/(\d+)$/.exec(target);
    const k: [Kind, number] | null = m ? ['dca', Number(m[1])] : this.split(target);
    if (!k) throw new Error('No such fader');
    const level = Number.isFinite(db) ? Math.max(-144, Math.min(10, Math.round(db * 10) / 10)) : -144;
    const address = path(k[0], k[1], 'fdr');
    this.client.set([{ address, arg: osc.f(level) }]);
    await this.until(() => Math.abs((this.client.value(address)?.num ?? NaN) - level) < 0.15, [address]);
  }

  async loadScene(index: number): Promise<void> {
    this.check();
    this.client.set([
      { address: LIB.actionIndex, arg: osc.i(index) },
      { address: LIB.action, arg: osc.s('GO') }
    ]);
    await this.until(() => this.client.value(LIB.index)?.num === index, [LIB.index, LIB.active]);
  }
}
