// Picks the driver for a desk, works out which kind of desk is at an address, and finds desks on the
// network. Everything here only reads: /xinfo (X32, X Air) and /? (WING) ask a desk to name itself.

import { createSocket } from 'node:dgram';
import type { Mixer } from './mixer.js';
import { decodeAll, encodeMessage } from './osc.js';
import { WingDesk } from './wing/desk.js';
import { DEFAULT_PORT as WING_PORT, modelName, parseInfo } from './wing/protocol.js';
import { findDesks, X32Desk, type FoundDesk } from './x32/desk.js';
import { familyOf, X32_PORT, XAIR_PORT } from './x32/model.js';

/** "x32" covers X32, M32, X Air and MR (one protocol); "wing" the WING family; "auto" asks. */
export type DeskType = 'auto' | 'x32' | 'wing';
export type { FoundDesk } from './x32/desk.js';

export function createMixer(type: 'x32' | 'wing', host: string, port: number, fast = false): Mixer {
  if (type === 'wing') return new WingDesk(host, port, fast ? { fastMs: 100, stripMs: 150, nameMs: 400, timeoutMs: 700 } : {});
  return new X32Desk(host, port, fast ? { pollMs: 100, renewMs: 300, timeoutMs: 700, readTimeoutMs: 80 } : {});
}

/**
 * Which kind of desk answers at this address: /xinfo to 10023 and 10024, /? to 2223 (or every
 * question to `port` when it is set). Resolves null when nothing answered within `ms`.
 */
export function probe(host: string, port = 0, ms = 1500): Promise<{ type: 'x32' | 'wing'; port: number } | null> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    let done = false;
    const finish = (r: { type: 'x32' | 'wing'; port: number } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(again);
      try {
        sock.close();
      } catch {
        // closed
      }
      resolve(r);
    };
    sock.on('error', () => finish(null));
    sock.on('message', (buf, r) => {
      try {
        for (const m of decodeAll(buf)) {
          if (m.address === '/xinfo') return finish({ type: 'x32', port: r.port });
          if (m.address === '/?' && parseInfo(m.args)) return finish({ type: 'wing', port: r.port });
        }
      } catch {
        // not OSC
      }
    });
    const ask = () => {
      const x = encodeMessage('/xinfo');
      const w = encodeMessage('/?');
      const send = (b: Uint8Array, p: number) => sock.send(b, p, host, () => {});
      if (port) {
        send(x, port);
        send(w, port);
      } else {
        send(x, X32_PORT);
        send(x, XAIR_PORT);
        send(w, WING_PORT);
      }
    };
    const timer = setTimeout(() => finish(null), ms);
    const again = setTimeout(() => !done && ask(), ms / 2);
    sock.bind(0, ask);
  });
}

/** WING desks: /? broadcast to 2223, plus unicast targets (host:port). */
function findWings(ms: number, targets: string[]): Promise<FoundDesk[]> {
  return new Promise((resolve) => {
    const sock = createSocket('udp4');
    const found = new Map<string, FoundDesk>();
    sock.on('error', () => undefined);
    sock.on('message', (buf, r) => {
      try {
        for (const m of decodeAll(buf)) {
          const info = m.address === '/?' ? parseInfo(m.args) : null;
          if (info) found.set(`${r.address}:${r.port}`, { family: 'wing', address: r.address, port: r.port, ip: info.ip, name: info.name, model: modelName(info.model), firmware: info.firmware });
        }
      } catch {
        // not OSC
      }
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // unicast only
      }
      const msg = encodeMessage('/?');
      const round = () => {
        if (!targets.length || process.env.RCS_MIXER_BROADCAST !== '0') sock.send(msg, WING_PORT, '255.255.255.255', () => {});
        for (const t of targets) {
          const [h, p] = t.split(':');
          sock.send(msg, Number(p) || WING_PORT, h, () => {});
        }
      };
      round();
      setTimeout(round, Math.min(500, ms / 3));
      setTimeout(() => {
        try {
          sock.close();
        } catch {
          // closed
        }
        resolve([...found.values()]);
      }, ms);
    });
  });
}

/** Every desk that answers, X32 family and WING, sorted by address. */
export async function findAll(ms: number, targets: string[] = []): Promise<FoundDesk[]> {
  const [x, w] = await Promise.all([findDesks(ms, targets), findWings(ms, targets)]);
  return [...x, ...w].sort((a, b) => a.address.localeCompare(b.address) || a.port - b.port);
}

export { familyOf };
