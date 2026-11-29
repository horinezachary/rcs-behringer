// The connection to one WING, over OSC on UDP.
//
// WING pushes changes to one subscriber only (the last client to send /*s, /*S or /*b), so a module that
// subscribed would silently cut off Companion, a tablet app or any other OSC client on the same desk. This
// client never subscribes. It asks for each value it shows with a plain get, on three schedules: what the keys
// show (mute groups, DCAs, mains, the loaded scene) about once a second, channel, aux, bus and matrix mutes and
// faders every couple of seconds, and names, colours and the scene list every ten seconds. Requests go out in
// small batches so a burst never floods the desk.
//
// Gets are reads. The only writes are in set(), which the module calls for an operator's command; WING does not
// echo a set, so set() reads the value back and the screens show what the desk reports, not what was sent.

import { createSocket, type Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { decodeAll, encode, osc, type OscArg, type OscMessage } from '../osc.js';
import { DEFAULT_PORT, LIB, fastPaths, namePaths, parseInfo, parseSceneList, stripPaths, valueOf, type DeskInfo, type Value } from './protocol.js';

export interface ClientOptions {
  host: string;
  port?: number;
  /** Mute groups, DCAs, mains and the loaded scene. */
  fastMs?: number;
  /** Channel, aux, bus and matrix mutes and faders. */
  stripMs?: number;
  /** Names, colours, the scene list and the read-only switch. */
  nameMs?: number;
  /** No answer for this long: the desk counts as not answering. */
  timeoutMs?: number;
}

/** Addresses this client must never send: they take over the desk's single change feed. */
export const SUBSCRIBE_ADDRESSES = ['/*s', '/*S', '/*b'];

const BATCH = 24;
const BATCH_GAP_MS = 12;
const PROBE_MS = 2000;

export class WingClient extends EventEmitter {
  readonly host: string;
  readonly port: number;
  readonly values = new Map<string, Value>();
  info: DeskInfo | null = null;
  scenes: string[] = [];
  lastSeen = 0;
  lastError = '';
  reachable = false;

  private sock: Socket | null = null;
  private timers: NodeJS.Timeout[] = [];
  private queue: { address: string; args: OscArg[] }[] = [];
  private queued = new Set<string>();
  private draining: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private opts: Required<Omit<ClientOptions, 'host' | 'port'>>;

  constructor(o: ClientOptions) {
    super();
    this.host = o.host;
    this.port = o.port ?? DEFAULT_PORT;
    this.opts = { fastMs: o.fastMs ?? 1000, stripMs: o.stripMs ?? 2000, nameMs: o.nameMs ?? 10000, timeoutMs: o.timeoutMs ?? 5000 };
  }

  start(): void {
    if (this.sock) return;
    this.startedAt = Date.now();
    const sock = createSocket({ type: this.host.includes(':') ? 'udp6' : 'udp4' });
    this.sock = sock;
    sock.on('message', (buf, rinfo) => {
      // Only the desk's own answers count; anything else on this port is ignored.
      if (rinfo.port !== this.port) return;
      try {
        for (const m of decodeAll(buf)) this.receive(m);
      } catch (e) {
        this.lastError = `Unreadable reply: ${(e as Error).message}`;
      }
    });
    sock.on('error', (e) => {
      this.lastError = e.message;
      this.emit('change');
    });
    sock.bind(0, () => {
      if (this.sock !== sock) return;
      this.readAll();
      const every = (ms: number, fn: () => void) => this.timers.push(setInterval(fn, ms));
      every(PROBE_MS, () => this.get('/?'));
      every(this.opts.fastMs, () => fastPaths().forEach((p) => this.get(p)));
      every(this.opts.stripMs, () => stripPaths().forEach((p) => this.get(p)));
      every(this.opts.nameMs, () => this.readNames());
      every(500, () => this.checkAlive());
    });
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.draining) clearTimeout(this.draining);
    this.draining = null;
    this.queue = [];
    this.queued.clear();
    try {
      this.sock?.close();
    } catch {
      // already closed
    }
    this.sock = null;
  }

  /** Read everything now: on start and when the operator asks to reconnect. */
  readAll(): void {
    this.get('/?');
    for (const p of fastPaths()) this.get(p);
    this.readNames();
    for (const p of stripPaths()) this.get(p);
  }

  private readNames(): void {
    for (const p of namePaths()) this.get(p);
    // The library node's description holds the full scene list. '?' asks for a description of a node, which
    // is a read; it is only ever sent to this node, never to a value (where a string would set it).
    this.enqueue(LIB.node, [osc.s('?')]);
  }

  value(p: string): Value | undefined {
    return this.values.get(p);
  }

  /** A get: the address with no arguments. */
  get(address: string): void {
    this.enqueue(address, []);
  }

  /**
   * A set, for an operator's command only. Each value is sent, then read back twice: WING does not echo sets,
   * and a UDP packet can go missing without a word.
   */
  set(writes: { address: string; arg: OscArg }[]): void {
    if (!this.sock) throw new Error('Not connected');
    for (const w of writes) {
      if (SUBSCRIBE_ADDRESSES.includes(w.address)) throw new Error('Subscribing is not allowed');
      this.send({ address: w.address, args: [w.arg] });
    }
    const back = () => writes.forEach((w) => this.get(w.address));
    setTimeout(back, 60);
    setTimeout(back, 400);
  }

  private enqueue(address: string, args: OscArg[]): void {
    const key = address + (args.length ? ' ' + JSON.stringify(args) : '');
    if (this.queued.has(key) || !this.sock) return;
    this.queued.add(key);
    this.queue.push({ address, args });
    if (!this.draining) this.drain();
  }

  private drain(): void {
    this.draining = null;
    for (const m of this.queue.splice(0, BATCH)) {
      this.queued.delete(m.address + (m.args.length ? ' ' + JSON.stringify(m.args) : ''));
      this.send(m);
    }
    if (this.queue.length) this.draining = setTimeout(() => this.drain(), BATCH_GAP_MS);
  }

  private send(m: OscMessage): void {
    if (!this.sock) return;
    this.sock.send(encode(m), this.port, this.host, (e) => {
      if (e) this.lastError = e.message;
    });
  }

  private receive(m: OscMessage): void {
    const wasReachable = this.reachable;
    this.lastSeen = Date.now();
    this.reachable = true;
    this.lastError = '';
    let changed = !wasReachable;
    if (m.address === '/?') {
      const info = parseInfo(m.args);
      if (info && JSON.stringify(info) !== JSON.stringify(this.info)) {
        this.info = info;
        changed = true;
      }
    } else if (m.address === LIB.node) {
      const a = m.args[0];
      const list = a?.type === 's' ? parseSceneList(a.value) : null;
      if (list && list.join('\n') !== this.scenes.join('\n')) {
        this.scenes = list;
        changed = true;
      }
    } else if (m.address === '/*' || m.address.endsWith('*')) {
      // A node command's status, or an error the desk reports ("NODE NOT FOUND", "VALUE ERROR" ...).
      const a = m.args[0];
      if (a?.type === 's' && a.value !== 'OK') this.emit('desk-error', a.value);
    } else {
      const v = valueOf(m.args);
      if (v) {
        const old = this.values.get(m.address);
        if (!old || old.text !== v.text || old.num !== v.num) {
          this.values.set(m.address, v);
          changed = true;
        }
      }
    }
    if (changed) this.emit('change');
  }

  private checkAlive(): void {
    const now = Date.now();
    if (!this.lastSeen) {
      // Never answered: say so once the timeout has passed.
      if (!this.lastError && now - this.startedAt >= this.opts.timeoutMs) {
        this.lastError = 'No answer from the desk';
        this.emit('change');
      }
      return;
    }
    if (!this.reachable || now - this.lastSeen < this.opts.timeoutMs) return;
    this.reachable = false;
    this.lastError = 'The desk stopped answering';
    this.emit('change');
  }
}
