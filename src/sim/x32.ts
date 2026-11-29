// A simulated X32 / M32 or X Air / MR desk on UDP, for development and the tests. It keeps the
// desk's settings as a tree of addresses, answers a bare address with its value, takes a value sent
// to an address as a change, and pushes changes to every client that sent /xremote in the last
// 10 seconds, except the client that made the change (as the desk does). Meters stream to clients
// that sent /meters in the last 10 seconds. It records every change and action it is sent, so the
// tests can check that starting and reconnecting send none.

import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import { createServer, type Server } from 'node:http';
import { decode, encodeMessage, messages, type OscArg } from '../osc.js';
import { dcaPaths, meterBlob, muteGroupPath, profileFor, stripPaths, type Profile } from '../x32/model.js';

export interface SimCommand {
  address: string;
  args: (number | string)[];
}

type Value = { t: 'i' | 'f' | 's'; v: number | string };

const LAPSE_MS = 10_000;

const NAMES: Record<string, string[]> = {
  ch: ['LEAD VOX', 'VOX 2', 'VOX 3', 'HOST', 'PODIUM', 'HH 1', 'HH 2', 'LAV 1', 'LAV 2', 'LAV 3', 'KICK', 'SNARE', 'TOM 1', 'TOM 2', 'OH L', 'OH R', 'BASS', 'GTR', 'KEYS L', 'KEYS R', 'TRK L', 'TRK R', 'PLAYBACK L', 'PLAYBACK R', '', '', 'AUDIENCE L', 'AUDIENCE R', '', '', 'TALKBACK', 'SPARE'],
  bus: ['MON 1', 'MON 2', 'MON 3', 'MON 4', 'IEM L', 'IEM R', 'STREAM L', 'STREAM R', 'FILL', 'DELAY', '', '', 'REV', 'DLY', 'VOX FX', 'DRUM FX'],
  mtx: ['LOBBY', 'GREEN RM', 'RECORD L', 'RECORD R', 'PRESS', ''],
  dca: ['VOX', 'MICS', 'DRUMS', 'BAND', 'PLAYBACK', 'FX', 'MONS', 'AUDIENCE']
};
const SCENES = ['PRESHOW', 'WALK IN', 'WELCOME', 'KEYNOTE', 'PANEL', 'BREAK', 'AWARDS', 'BAND', 'WALK OUT'];

export class SimX32 {
  readonly profile: Profile;
  readonly tree = new Map<string, Value>();
  readonly commands: SimCommand[] = [];
  /** Every address asked for, in order: reads. */
  readonly reads: string[] = [];
  /** Stop answering, as a desk that was switched off or unplugged. */
  silent = false;
  /** Older firmware: answer nothing for scene hasdata, so the module must manage without. */
  noHasData = false;
  name: string;
  meterMs = 50;

  private sock: Socket | null = null;
  private http: Server | null = null;
  private remotes = new Map<string, { r: RemoteInfo; until: number }>();
  private meterSubs = new Map<string, { r: RemoteInfo; bank: string; until: number }>();
  private meterTimer: NodeJS.Timeout | null = null;
  private scenesData = new Map<number, Map<string, Value>>();
  private t0 = Date.now();

  constructor(readonly model = 'X32') {
    this.profile = profileFor(model);
    this.name = this.profile.family === 'xair' ? 'Stage Rack' : 'FOH';
    this.reset();
  }

  reset(): void {
    const p = this.profile;
    this.tree.clear();
    const kindIndex: Record<string, number> = {};
    for (const s of p.strips) {
      const paths = stripPaths(s.id);
      const k = s.kind === 'main' ? 'main' : s.kind;
      const i = (kindIndex[k] = (kindIndex[k] ?? 0) + 1) - 1;
      const name = s.kind === 'main' ? (s.n === 1 ? 'MAIN' : 'MONO') : (NAMES[s.kind]?.[i] ?? '');
      this.tree.set(paths.name, { t: 's', v: name });
      this.tree.set(paths.color, { t: 'i', v: name ? [1, 3, 4, 2, 6, 5, 7][i % 7] : 0 });
      this.tree.set(paths.on, { t: 'i', v: name || s.kind === 'main' ? 1 : 0 });
      this.tree.set(paths.fader, { t: 'f', v: s.kind === 'main' ? 0.75 : name ? 0.55 + ((i * 37) % 20) / 100 : 0 });
    }
    for (let n = 1; n <= p.dcas; n++) {
      const d = dcaPaths(n);
      this.tree.set(d.name, { t: 's', v: NAMES.dca[n - 1] ?? '' });
      this.tree.set(d.color, { t: 'i', v: [1, 3, 4, 2, 6, 5, 7, 3][n - 1] });
      this.tree.set(d.on, { t: 'i', v: 1 });
      this.tree.set(d.fader, { t: 'f', v: 0.75 });
    }
    for (let n = 1; n <= p.muteGroups; n++) this.tree.set(muteGroupPath(n), { t: 'i', v: 0 });
    this.scenesData.clear();
    for (let i = p.firstScene; i < p.firstScene + p.scenes; i++) {
      const k = i - p.firstScene;
      const name = SCENES[k] ?? '';
      this.tree.set(p.sceneName(i), { t: 's', v: name });
      if (p.sceneHasData) this.tree.set(p.sceneHasData(i), { t: 'i', v: name ? 1 : 0 });
      if (name) {
        // Each scene stores mutes: later scenes mute a few more channels.
        const data = new Map<string, Value>();
        p.strips.forEach((s, j) => {
          if (s.kind === 'ch') data.set(stripPaths(s.id).on, { t: 'i', v: (j + k) % 5 === 0 ? 0 : 1 });
        });
        this.scenesData.set(i, data);
      }
    }
    this.tree.set(p.currentScene, { t: 'i', v: p.firstScene + 1 });
  }

  async listen(port = this.profile.port, host = '127.0.0.1'): Promise<number> {
    const sock = createSocket('udp4');
    this.sock = sock;
    sock.on('message', (buf, r) => this.onPacket(buf, r));
    await new Promise<void>((res) => sock.bind(port, host, () => res()));
    this.meterTimer = setInterval(() => this.sendMeters(), this.meterMs);
    return sock.address().port;
  }

  /** A small HTTP control for `npm run sim`: another operator at the desk. */
  async listenControl(port: number, host = '127.0.0.1'): Promise<number> {
    this.http = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      const q = (k: string) => u.searchParams.get(k) ?? '';
      if (u.pathname === '/sim/set') {
        const addr = q('addr');
        const cur = this.tree.get(addr);
        if (!cur) return res.writeHead(404).end('no such address\n');
        this.external(addr, cur.t === 's' ? q('value') : Number(q('value')));
      } else if (u.pathname === '/sim/scene') this.loadScene(Number(q('n')), null);
      else if (u.pathname === '/sim/silent') this.silent = q('on') === '1';
      else return res.writeHead(404).end('unknown\n');
      res.end('ok\n');
    });
    await new Promise<void>((r) => this.http!.listen(port, host, () => r()));
    const a = this.http.address();
    return typeof a === 'object' && a ? a.port : port;
  }

  async close(): Promise<void> {
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
    await new Promise<void>((r) => (this.sock ? this.sock.close(() => r()) : r()));
    this.sock = null;
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
    this.http = null;
  }

  value(address: string): number | string | undefined {
    return this.tree.get(address)?.v;
  }

  /** A change made at the desk itself (or by another app): pushed to every subscriber. */
  external(address: string, v: number | string): void {
    const cur = this.tree.get(address);
    if (!cur) return;
    this.tree.set(address, { t: cur.t, v });
    this.push(address, null);
  }

  /** Loads a scene as the desk would; `from` is the client that asked (it gets no push). */
  loadScene(i: number, from: RemoteInfo | null): void {
    const p = this.profile;
    const data = this.scenesData.get(i);
    if (!data) return;
    for (const [a, v] of data) {
      this.tree.set(a, v);
      this.push(a, from);
    }
    this.tree.set(p.currentScene, { t: 'i', v: i });
    this.push(p.currentScene, from);
  }

  private onPacket(buf: Buffer, r: RemoteInfo): void {
    if (this.silent) return;
    let list;
    try {
      list = messages(decode(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)));
    } catch {
      return;
    }
    for (const m of list) this.onMessage(m.address, m.args, r);
  }

  private onMessage(address: string, args: OscArg[], r: RemoteInfo): void {
    const key = `${r.address}:${r.port}`;
    const p = this.profile;
    if (address === '/xinfo') return this.reply(r, '/xinfo', [{ t: 's', v: '127.0.0.1' }, { t: 's', v: this.name }, { t: 's', v: this.model }, { t: 's', v: p.family === 'xair' ? '1.22' : '4.13' }]);
    if (address === '/xremote') {
      this.remotes.set(key, { r, until: Date.now() + LAPSE_MS });
      return;
    }
    if (address === '/meters') {
      const bank = args[0]?.type === 's' ? args[0].value : '';
      if (p.meters.some((b) => b.name === bank)) this.meterSubs.set(`${key} ${bank}`, { r, bank, until: Date.now() + LAPSE_MS });
      return;
    }
    if (address === p.loadScene) {
      const i = args[0]?.type === 'i' ? args[0].value : NaN;
      this.commands.push({ address, args: [i] });
      return this.loadScene(i, r);
    }
    if (this.noHasData && /hasdata$/.test(address)) return;
    const cur = this.tree.get(address);
    if (!cur) return; // the desk ignores what it doesn't know
    if (!args.length) {
      this.reads.push(address);
      return this.reply(r, address, [cur]);
    }
    const a = args[0];
    const v = a.type === 'i' || a.type === 'f' || a.type === 's' ? a.value : null;
    if (v === null) return;
    this.commands.push({ address, args: [v] });
    const next = cur.t === 's' ? String(v) : cur.t === 'i' ? Math.round(Number(v)) : Math.min(1, Math.max(0, Number(v)));
    this.tree.set(address, { t: cur.t, v: next });
    this.push(address, r);
  }

  private push(address: string, from: RemoteInfo | null): void {
    const v = this.tree.get(address);
    if (!v) return;
    const now = Date.now();
    for (const [k, s] of this.remotes) {
      if (s.until < now) {
        this.remotes.delete(k);
        continue;
      }
      if (from && s.r.address === from.address && s.r.port === from.port) continue;
      this.reply(s.r, address, [v]);
    }
  }

  private reply(r: RemoteInfo, address: string, vals: Value[]): void {
    const args = vals.map((x) => ({ type: x.t, value: x.v }) as OscArg);
    this.sock?.send(encodeMessage(address, args), r.port, r.address, () => {});
  }

  /** Moving meters: live strips sit near their fader level and wander; muted ones are near silent. */
  private sendMeters(): void {
    if (this.silent || !this.meterSubs.size) return;
    const now = Date.now();
    const t = (now - this.t0) / 1000;
    for (const [k, s] of this.meterSubs) {
      if (s.until < now) {
        this.meterSubs.delete(k);
        continue;
      }
      const bank = this.profile.meters.find((b) => b.name === s.bank)!;
      const len = s.bank === '/meters/2' ? 49 : bank.order.length;
      const vals = Array.from({ length: len }, (_, i) => {
        const id = bank.order[i];
        if (!id) return -90;
        const on = this.tree.get(stripPaths(id).on)?.v === 1;
        const name = this.tree.get(stripPaths(id).name)?.v;
        if (!on || !name) return -90;
        return -24 + 14 * Math.sin(t * (1.3 + (i % 7) * 0.4) + i) + 4 * Math.sin(t * 7.1 + i * 3);
      });
      const blob = meterBlob(vals, bank.format);
      this.sock?.send(encodeMessage(s.bank, [blob]), s.r.port, s.r.address, () => {});
    }
  }
}
