// The module against the simulated WING: start only reads, the module never takes the desk's single
// change feed (so Companion or another OSC app keeps it), keys, Allow controls and the desk's own
// OSC read-only switch. Ported from the WING thread's tests.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { createSocket } from 'node:dgram';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, type Config, type State } from '../src/index.js';
import { probe } from '../src/drivers.js';
import { decodeAll, encode } from '../src/osc.js';
import { WingSimulator } from '../src/sim/wing.js';
import { SimX32 } from '../src/sim/x32.js';

let sim: TestModule<State, Config> | null = null;
const cleanups: (() => Promise<void> | void)[] = [];

beforeAll(() => {
  process.env.RCS_MIXER_FAST = '1';
});
afterEach(async () => {
  for (const k of sim?.keys ?? []) {
    expect([...(k?.label ?? '')].length).toBeLessThanOrEqual(10);
    expect([...(k?.sublabel ?? '')].length).toBeLessThanOrEqual(12);
  }
  await sim?.close();
  sim = null;
  while (cleanups.length) await cleanups.pop()!();
});

const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
async function until(check: () => boolean, ms = 4000, what = ''): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function desk() {
  const d = new WingSimulator();
  const port = await d.listen(0);
  cleanups.push(() => d.close());
  return { d, port };
}

async function start(port: number, extra: { allow?: boolean; desk?: 'wing' | 'auto'; reason?: 'boot' | 'restore' | 'user' } = {}) {
  const config: Config = { address: '127.0.0.1', desk: extra.desk ?? 'wing', port, allowControls: extra.allow ?? false, keyMuteGroups: [1, 2, 3, 4, 5, 6], keyDcas: [1, 2, 3, 4, 5, 6, 7, 8] };
  sim = await startTestModule(mod, { config, reason: extra.reason });
  await until(() => !!last()?.ready && last().scenes.length > 0 && last().dcas[0].name !== '', 4000, 'for the desk');
  await sim.settle();
  return sim;
}

describe('WING: the desk is the source of truth', () => {
  it.each(['boot', 'restore', 'user'] as const)('only reads on a %s start, and never subscribes', async (reason) => {
    const { d, port } = await desk();
    await start(port, { allow: true, reason });
    await new Promise((r) => setTimeout(r, 300));
    expect(d.writes).toEqual([]);
    expect(d.received.filter((a) => a.startsWith('/*'))).toEqual([]);
    expect(sim!.state).toEqual({ dcaPage: 0 });
    expect(JSON.stringify(sim!.config)).not.toMatch(/Drums|Vocals|Kick/);
  });

  it('leaves the change feed with the app that holds it', async () => {
    const { d, port } = await desk();
    // Another OSC app (Companion, say) subscribes first.
    const other = createSocket('udp4');
    cleanups.push(() => other.close());
    const heard: string[] = [];
    other.on('message', (b) => heard.push(...decodeAll(b).map((m) => m.address)));
    await new Promise<void>((r) => other.bind(0, '127.0.0.1', () => r()));
    other.send(encode({ address: '/*s', args: [] }), port, '127.0.0.1');
    await until(() => d.subscriber !== null);
    const holder = d.subscriber!.port;
    await start(port);
    d.change('/ch/3/fdr', -12);
    await until(() => heard.includes('/ch/3/fdr'));
    expect(d.subscriber!.port).toBe(holder);
    // And the module still sees the change by asking.
    await until(() => last()?.strips.find((s: any) => s.id === 'ch/3')?.db === '-12');
  });

  it('says when the desk stops answering', async () => {
    const { d, port } = await desk();
    await start(port);
    d.offline = true;
    await until(() => last()?.connection === 'disconnected', 3000);
    expect(sim!.keys[KEY.MAIN]?.label).toBe('OFFLINE');
  });

  it('works out by itself that it is a WING', async () => {
    const { port } = await desk();
    expect(await probe('127.0.0.1', port, 500)).toEqual({ type: 'wing', port });
    await start(port, { desk: 'auto' });
    expect(last().family).toBe('wing');
    expect(last().info).toMatchObject({ model: 'WING', name: 'FOH' });
  });

  it('tells an X32 from a WING', async () => {
    const x = new SimX32('X32');
    const port = await x.listen(0);
    cleanups.push(() => x.close());
    expect(await probe('127.0.0.1', port, 500)).toEqual({ type: 'x32', port });
  });
});

describe('WING keys and screens', () => {
  it('shows the WING counts and mute group names', async () => {
    const { port } = await desk();
    await start(port);
    const s = last();
    expect(s.muteGroups).toHaveLength(8);
    expect(s.dcas).toHaveLength(16);
    expect(s.strips.filter((x: any) => x.kind === 'ch')).toHaveLength(40);
    expect(s.sceneWord).toBe('Snapshot');
    expect(s.currentScene).toEqual({ index: 2, name: 'Walk in' });
    expect(sim!.keys[0]).toMatchObject({ label: 'Band', sublabel: 'GROUP 1' });
    expect(sim!.keys[6]).toMatchObject({ label: 'Drums' });
  });

  it('with Allow controls off a press sends nothing', async () => {
    const { d, port } = await desk();
    await start(port);
    for (const k of [0, 6, KEY.MAIN, KEY.MAIN, KEY.NEXT, KEY.NEXT]) await sim!.press(k);
    await new Promise((r) => setTimeout(r, 200));
    expect(d.writes).toEqual([]);
    expect(sim!.notifications.at(-1)?.text).toMatch(/only reads/);
  });

  it('a mute group key mutes on one press, and the key shows what the desk reports', async () => {
    const { d, port } = await desk();
    await start(port, { allow: true });
    await sim!.press(0);
    await until(() => sim!.keys[0]?.sublabel === 'MUTED');
    expect(d.writes).toEqual([{ address: '/mgrp/1/mute', value: 1 }]);
    await sim!.press(0);
    await until(() => d.value('/mgrp/1/mute') === 0);
  });

  it('a DCA key mutes on one press', async () => {
    const { d, port } = await desk();
    await start(port, { allow: true });
    await sim!.press(6);
    await until(() => sim!.keys[6]?.sublabel === 'DCA 1 MUTED');
    expect(d.writes).toEqual([{ address: '/dca/1/mute', value: 1 }]);
  });

  it('the main mute and the next scene key need a second press', async () => {
    const { d, port } = await desk();
    await start(port, { allow: true });
    await sim!.press(KEY.MAIN);
    expect(d.writes).toEqual([]);
    expect(sim!.keys[KEY.MAIN]?.sublabel).toBe('PRESS AGAIN');
    await sim!.press(KEY.MAIN);
    await until(() => sim!.keys[KEY.MAIN]?.sublabel === 'MUTED');
    expect(d.writes).toEqual([{ address: '/main/1/mute', value: 1 }]);
    await sim!.press(KEY.NEXT);
    await sim!.press(KEY.NEXT);
    await until(() => last()?.currentScene?.index === 3);
    expect(d.writes.slice(1)).toEqual([
      { address: '/$ctl/lib/$actionidx', value: 3 },
      { address: '/$ctl/lib/$action', value: 'GO' }
    ]);
  });

  it("refuses changes while the desk's OSC is read only", async () => {
    const { d, port } = await desk();
    d.change('/$ctl/OSC/ronly', 1);
    await start(port, { allow: true });
    await until(() => last()?.readOnly === true);
    await sim!.press(0);
    await sim!.sendUi({ type: 'fader', id: 'ch/1', value: 0.5 }, 'web-1');
    await new Promise((r) => setTimeout(r, 100));
    expect(d.writes).toEqual([]);
    expect(sim!.notifications.at(-1)?.text).toMatch(/read only/);
  });

  it('loads a scene and sets a fader from the web view', async () => {
    const { d, port } = await desk();
    await start(port, { allow: true });
    await sim!.sendUi({ type: 'load', index: 5 }, 'web-1');
    await sim!.sendUi({ type: 'faderDb', id: 'ch/2', db: -5 }, 'web-1');
    await until(() => d.value('/$ctl/lib/$actidx') === 5 && d.value('/ch/2/fdr') === -5);
    await until(() => last()?.currentScene?.index === 5 && last().strips.find((s: any) => s.id === 'ch/2').db === '-5.0');
  });

  it('finds the desk with a search', async () => {
    const { port } = await desk();
    process.env.RCS_MIXER_SCAN = `127.0.0.1:${port}`;
    process.env.RCS_MIXER_SCAN_MS = '300';
    process.env.RCS_MIXER_BROADCAST = '0';
    cleanups.push(() => void (delete process.env.RCS_MIXER_SCAN, delete process.env.RCS_MIXER_SCAN_MS, delete process.env.RCS_MIXER_BROADCAST));
    await start(port);
    await sim!.sendUi({ type: 'scan' });
    await until(() => last()?.found?.length === 1);
    expect(last().found[0]).toMatchObject({ family: 'wing', name: 'FOH', model: 'WING', port });
  });
});
