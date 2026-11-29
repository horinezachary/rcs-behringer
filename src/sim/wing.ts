// A simulated Behringer WING for development and tests: an OSC server on UDP that answers the way the protocol
// document describes. Nothing here talks to real equipment.
//
// What it does:
//   "/?"                     WING,<ip>,<name>,<model>,<serial>,<firmware>
//   get (no arguments)       ',s' for names and text, ',sff' for faders (text, 0..1, dB), ',sfi' for switches
//                            and colours (text, 0..1, value); an unknown address gets "/* NODE NOT FOUND"
//   set (one argument)       stored, not echoed (like the desk); ignored while the OSC read-only switch is on
//   "/$ctl/lib ,s ?"         the library node's description, with the scene list
//   $action GO / GOPREV / GONEXT   loads a scene ($actionidx picks one for GO)
//   "/*s", "/*S", "/*b"      the change feed, sent to the newest subscriber only and dropped after 10 s
//                            unless renewed: the one-subscriber rule the module has to live with
//
// `writes` lists every set the simulator received and `received` every address, so tests can check that
// start, restore and reconnect only read and that the module never subscribes.

import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { decodeAll, encode, osc, type OscArg, type OscMessage } from '../osc.js';
import { KINDS, KIND_LIST, LIB, OSC_READ_ONLY, travel, type Kind } from '../wing/protocol.js';

type Leaf = { type: 's'; value: string } | { type: 'f'; value: number } | { type: 'i'; value: number; max: number };

export interface WingSimOptions {
  name?: string;
  model?: string;
  serial?: string;
  firmware?: string;
  /** Scene names in the open show; empty: no show open. */
  scenes?: string[];
  show?: string;
  /** Faders drift a little and mutes change now and then, like a desk in use (for `npm run sim`). */
  live?: boolean;
  /** How long a subscription lasts without renewal. */
  subscriptionMs?: number;
}

const CH_NAMES = ['Kick', 'Snare', 'Hat', 'Tom 1', 'Tom 2', 'OH L', 'OH R', 'Bass DI', 'Gtr 1', 'Gtr 2', 'Keys L', 'Keys R', 'Pad L', 'Pad R', 'Vox 1', 'Vox 2', 'Vox 3', 'Lead Vox', 'Host 1', 'Host 2', 'Lav 1', 'Lav 2', 'Lav 3', 'Lav 4', 'HH 1', 'HH 2', 'PB L', 'PB R', 'Video L', 'Video R', 'Click', 'Talkback', 'Amb L', 'Amb R'];
const DCA_NAMES = ['Drums', 'Band', 'Vocals', 'Hosts', 'Lavs', 'Playback', 'FX', 'Ambient', 'Monitors', '', '', '', '', '', '', ''];
const MGRP_NAMES = ['Band', 'Vocals', 'Hosts', 'Playback', 'FX', 'Audience', '', ''];
const BUS_NAMES = ['Mon 1', 'Mon 2', 'Mon 3', 'Mon 4', 'IEM 1', 'IEM 2', 'IEM 3', 'IEM 4', 'Rev', 'Delay', '', '', '', '', 'Stream L', 'Stream R'];
const MAIN_NAMES = ['LR', 'Sub', 'Fill', 'Lobby'];

export class WingSimulator {
  name: string;
  model: string;
  serial: string;
  firmware: string;
  readonly tree = new Map<string, Leaf>();
  /** Every set received: address and value. */
  readonly writes: { address: string; value: string | number }[] = [];
  /** Every address received, gets included, in order. */
  readonly received: string[] = [];
  /** The client that gets the change feed now, if any. */
  subscriber: { address: string; port: number; kind: 's' | 'S' | 'b'; until: number } | null = null;
  /** While true the desk answers nothing, as if unplugged. */
  offline = false;
  scenes: string[];

  private sock: Socket | null = null;
  private liveTimer: NodeJS.Timeout | null = null;
  private subscriptionMs: number;
  private live: boolean;

  constructor(o: WingSimOptions = {}) {
    this.name = o.name ?? 'FOH';
    this.model = o.model ?? 'ngc-full';
    this.serial = o.serial ?? 'S2200123456';
    this.firmware = o.firmware ?? '3.0.6-30-sim';
    this.scenes = o.scenes ?? ['Preshow', 'Walk in', 'Opening', 'Speaker', 'Band set', 'Break', 'Closing', 'Walk out'];
    this.subscriptionMs = o.subscriptionMs ?? 10000;
    this.live = o.live ?? false;
    for (const kind of KIND_LIST) {
      for (let n = 1; n <= KINDS[kind].count; n++) {
        const base = `/${kind}/${n}`;
        const names: Partial<Record<Kind, string[]>> = { ch: CH_NAMES, dca: DCA_NAMES, mgrp: MGRP_NAMES, bus: BUS_NAMES, main: MAIN_NAMES };
        this.tree.set(`${base}/name`, { type: 's', value: names[kind]?.[n - 1] ?? '' });
        this.tree.set(`${base}/mute`, { type: 'i', value: kind === 'ch' && n > 34 ? 1 : 0, max: 1 });
        if (kind === 'mgrp') continue;
        this.tree.set(`${base}/col`, { type: 'i', value: ((n - 1) % 12) + 1, max: 18 });
        this.tree.set(`${base}/fdr`, { type: 'f', value: kind === 'ch' && n > 34 ? -144 : kind === 'main' && n > 1 ? -6 : 0 - ((n * 7) % 12) });
      }
    }
    this.tree.set(LIB.show, { type: 's', value: this.scenes.length ? (o.show ?? 'I:SUNDAY') : '' });
    this.tree.set(LIB.index, { type: 'i', value: this.scenes.length ? 2 : 0, max: 16384 });
    this.tree.set(LIB.action, { type: 's', value: 'IDLE' });
    this.tree.set(LIB.actionIndex, { type: 'i', value: 0, max: 16384 });
    this.tree.set(LIB.active, { type: 's', value: '' });
    this.tree.set(OSC_READ_ONLY, { type: 'i', value: 0, max: 1 });
    this.updateActive();
  }

  async listen(port = 2223, host = '127.0.0.1'): Promise<number> {
    const sock = createSocket('udp4');
    this.sock = sock;
    sock.on('message', (buf, rinfo) => {
      let msgs: OscMessage[];
      try {
        msgs = decodeAll(buf);
      } catch {
        return;
      }
      for (const m of msgs) this.handle(m, rinfo);
    });
    await new Promise<void>((resolve, reject) => {
      sock.once('error', reject);
      sock.bind(port, host, () => {
        sock.off('error', reject);
        resolve();
      });
    });
    if (this.live) this.liveTimer = setInterval(() => this.drift(), 700);
    return sock.address().port;
  }

  async close(): Promise<void> {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    const s = this.sock;
    this.sock = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  /** A change made at the desk itself (a fader moved, a mute pressed): goes to the subscriber like the real one. */
  change(address: string, value: string | number): void {
    const leaf = this.tree.get(address);
    if (!leaf) throw new Error(`No ${address} on the simulated desk`);
    this.store(address, leaf, value);
    this.push(address);
  }

  value(address: string): string | number | undefined {
    return this.tree.get(address)?.value;
  }

  private handle(m: OscMessage, from: RemoteInfo): void {
    if (this.offline) return;
    let address = m.address;
    // "/%<port>/..." asks for the answer on another port of the same address.
    let replyPort = from.port;
    const redirect = /^\/%(\d{1,5})(\/.*)$/.exec(address);
    if (redirect) {
      replyPort = Number(redirect[1]);
      address = redirect[2]!;
    }
    this.received.push(address);
    const reply = (msg: OscMessage) => this.sock?.send(encode(msg), replyPort, from.address);

    if (address === '/?') return reply({ address: '/?', args: [osc.s(`WING,${from.address === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0'},${this.name},${this.model},${this.serial},${this.firmware}`)] });
    if (address === '/*s' || address === '/*S' || address === '/*b') {
      this.subscriber = { address: from.address, port: from.port, kind: address[2] as 's' | 'S' | 'b', until: Date.now() + this.subscriptionMs };
      return;
    }
    if (address === LIB.node) {
      const a = m.args[0];
      if (a?.type === 's' && (a.value === '?' || a.value === '#')) return reply({ address, args: [osc.s(this.describeLib())] });
      return reply({ address: '/*', args: [osc.s('NODE IS NOT PAR')] });
    }
    const leaf = this.tree.get(address);
    if (!leaf) return reply({ address: '/*', args: [osc.s('NODE NOT FOUND')] });
    if (!m.args.length) return reply({ address, args: this.triplet(leaf) });

    // A set. The desk does not echo it.
    const a = m.args[0]!;
    const value = a.type === 's' ? a.value : a.type === 'i' || a.type === 'f' ? a.value : null;
    if (value === null) return reply({ address: '/*', args: [osc.s('VALUE ERROR')] });
    this.writes.push({ address, value });
    if (this.tree.get(OSC_READ_ONLY)!.value === 1 && address !== OSC_READ_ONLY) return;
    if (address === LIB.action) return this.libAction(String(value));
    this.store(address, leaf, value);
    this.push(address);
  }

  private store(address: string, leaf: Leaf, value: string | number): void {
    if (leaf.type === 's') leaf.value = String(value).slice(0, 255);
    else if (leaf.type === 'f') {
      const n = value === '-oo' ? -144 : Number(value);
      if (Number.isFinite(n)) leaf.value = Math.max(-144, Math.min(10, n));
    } else {
      const n = Math.round(Number(value));
      if (Number.isFinite(n)) leaf.value = Math.max(0, Math.min(leaf.max, n));
    }
    if (address === LIB.index) this.updateActive();
  }

  private triplet(leaf: Leaf): OscArg[] {
    if (leaf.type === 's') return [osc.s(leaf.value)];
    if (leaf.type === 'f') return [osc.s(leaf.value <= -140 ? '-oo' : leaf.value.toFixed(1)), osc.f(travel(leaf.value)), osc.f(leaf.value)];
    return [osc.s(String(leaf.value)), osc.f(leaf.max ? leaf.value / leaf.max : 0), osc.i(leaf.value)];
  }

  private libAction(action: string): void {
    const n = this.scenes.length;
    if (!n) return;
    const cur = this.tree.get(LIB.index) as { type: 'i'; value: number };
    const pick = this.tree.get(LIB.actionIndex) as { type: 'i'; value: number };
    let next = cur.value;
    if (action === 'GO') next = pick.value || cur.value;
    else if (action === 'GONEXT') next = Math.min(n, cur.value + 1);
    else if (action === 'GOPREV') next = Math.max(1, cur.value - 1);
    else return;
    if (next < 1 || next > n) return;
    cur.value = next;
    this.updateActive();
    this.push(LIB.index);
    this.push(LIB.active);
  }

  private updateActive(): void {
    const i = Number(this.tree.get(LIB.index)?.value ?? 0);
    const show = String(this.tree.get(LIB.show)?.value ?? '');
    const active = this.tree.get(LIB.active);
    if (active) active.value = i && this.scenes[i - 1] ? `${show}/${this.scenes[i - 1]}.snap` : '';
  }

  /** The library node's description, in the layout of the protocol document's "?" examples. */
  private describeLib(): string {
    const pad = (s: string) => s.padEnd(16);
    return [
      ` ${pad('$scenes')}list [${this.scenes.join(', ')}]`,
      ` ${pad('$actidx')}r/o int [0 .. ${this.scenes.length}]`,
      ` ${pad('$active')}r/o string`,
      ` ${pad('$actshow')}r/o string`,
      ` ${pad('$action')}list [IDLE, GOPREV, GONEXT, GO, PREV, NEXT, GOTAG]`,
      ` ${pad('$actionidx')}int [0 .. 16384]`
    ].join('\n');
  }

  private push(address: string): void {
    const sub = this.subscriber;
    if (!sub || !this.sock) return;
    if (Date.now() > sub.until) {
      this.subscriber = null;
      return;
    }
    const leaf = this.tree.get(address);
    if (!leaf) return;
    const args = sub.kind === 'S' ? [leaf.type === 's' ? osc.s(leaf.value) : leaf.type === 'f' ? osc.f(leaf.value) : osc.i(leaf.value)] : this.triplet(leaf);
    // '/*b' would send the native binary form; the simulator sends OSC for every kind.
    this.sock.send(encode({ address, args }), sub.port, sub.address);
  }

  private drift(): void {
    const n = 1 + Math.floor(Math.random() * 34);
    const f = this.tree.get(`/ch/${n}/fdr`) as { type: 'f'; value: number };
    if (f.value > -140) this.change(`/ch/${n}/fdr`, Math.max(-40, Math.min(5, Math.round((f.value + (Math.random() - 0.5) * 2) * 10) / 10)));
    if (Math.random() < 0.1) {
      const m = 1 + Math.floor(Math.random() * 34);
      this.change(`/ch/${m}/mute`, this.tree.get(`/ch/${m}/mute`)!.value ? 0 : 1);
    }
  }
}
