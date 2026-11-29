// The module against the simulated desk and the SDK's fake controller: start, restore and reconnect
// only read; changes only on an operator action with Allow controls on; keys; meters; larger decks.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, LABEL_MAX, SUBLABEL_MAX, layout, type Config, type State } from '../src/index.js';
import { SimX32 } from '../src/sim/x32.js';

let sim: TestModule<State, Config> | null = null;
let desk: SimX32 | null = null;

beforeAll(() => {
  process.env.RCS_MIXER_FAST = '1';
});
afterEach(async () => {
  await sim?.close();
  await desk?.close();
  sim = null;
  desk = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);

async function start(
  extra: { model?: string; config?: Partial<Config>; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number } } = {}
) {
  desk = new SimX32(extra.model ?? 'X32');
  const port = await desk.listen(0);
  sim = await startTestModule(mod, {
    config: { address: '127.0.0.1', desk: 'x32', port, allowControls: true, keyMuteGroups: [1, 2, 3, 4, 5, 6], keyDcas: [1, 2, 3, 4, 5, 6, 7, 8], ...extra.config },
    state: extra.state,
    reason: extra.reason,
    deck: extra.deck
  });
  await until(() => sim!.status?.connection === 'connected' && last()?.ready);
  await sim.settle();
  return sim;
}

describe('layout', () => {
  it('matches the plan on 5 × 3', () => {
    const L = layout({ columns: 5, rows: 3 }, 6, 8);
    expect(L.muteGroups).toEqual([0, 1, 2, 3, 4, 5]);
    expect(L.dcas).toEqual([6, 7, 8, 9]);
    expect([L.page, L.main, L.scene, L.prev, L.next]).toEqual([KEY.DCA_PAGE, KEY.MAIN, KEY.SCENE, KEY.PREV, KEY.NEXT]);
  });
  it('fits every DCA on an XL', () => {
    const L = layout({ columns: 8, rows: 4 }, 6, 8);
    expect(L.dcas).toHaveLength(8);
    expect(L.page).toBe(-1);
    expect(L.next).toBe(31);
  });
});

describe('module', () => {
  for (const reason of ['boot', 'restore', 'user'] as const) {
    it(`only reads on a ${reason} start`, async () => {
      await start({ reason, state: { dcaPage: 1 } });
      await new Promise((r) => setTimeout(r, 300));
      expect(desk!.commands).toEqual([]);
      expect(desk!.reads.length).toBeGreaterThan(300);
      expect(sim!.state).toEqual({ dcaPage: 1 });
    });
  }

  it('puts mute groups, DCAs, main and scenes on keys', async () => {
    await start();
    expect(sim!.keys[0]).toMatchObject({ label: 'MUTE 1', sublabel: 'off' });
    expect(sim!.keys[6]).toMatchObject({ label: 'VOX', sublabel: 'DCA 1 0.0' });
    expect(sim!.keys[KEY.DCA_PAGE]).toMatchObject({ label: 'MORE DCAs', sublabel: 'page 1/2' });
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ label: 'MAIN', sublabel: 'ON' });
    expect(sim!.keys[KEY.SCENE]).toMatchObject({ label: 'WALK IN', sublabel: 'SCENE 1' });
    expect(sim!.keys[KEY.PREV]).toMatchObject({ sublabel: 'PRESHOW' });
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'WELCOME' });
    for (const k of sim!.keys.filter((k) => k)) {
      expect([...(k!.label ?? '')].length).toBeLessThanOrEqual(LABEL_MAX);
      expect([...(k!.sublabel ?? '')].length).toBeLessThanOrEqual(SUBLABEL_MAX);
    }
    await sim!.press(KEY.DCA_PAGE);
    expect(sim!.state.dcaPage).toBe(1);
    expect(sim!.keys[6]).toMatchObject({ label: 'PLAYBACK' });
  });

  it('toggles a mute group and a DCA on one press, showing what the desk reports', async () => {
    await start();
    // Keys act in the background (the press returns before the desk answers), so wait for the redraw.
    await sim!.press(1);
    await until(() => sim!.keys[1]?.sublabel === 'MUTED');
    expect(desk!.commands).toEqual([{ address: '/config/mute/2', args: [1] }]);
    await sim!.press(6);
    await until(() => sim!.keys[6]?.sublabel === 'DCA 1 MUTED');
    expect(desk!.commands.at(-1)).toEqual({ address: '/dca/1/on', args: [0] });
    await sim!.press(6);
    await until(() => desk!.value('/dca/1/on') === 1 && sim!.keys[6]?.sublabel === 'DCA 1 0.0');
  });

  it('follows the desk when someone else changes it', async () => {
    await start();
    desk!.external('/config/mute/3', 1);
    await until(() => sim!.keys[2]?.sublabel === 'MUTED');
    desk!.external('/dca/2/config/name', 'CHOIR');
    await until(() => sim!.keys[7]?.label === 'CHOIR');
    expect(desk!.commands).toEqual([]);
  });

  it('arms MAIN and the scene keys, and acts only on a second press', async () => {
    await start();
    await sim!.press(KEY.MAIN);
    expect(desk!.commands).toEqual([]);
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    await sim!.press(KEY.MAIN);
    await until(() => sim!.keys[KEY.MAIN]?.sublabel === 'MUTED');
    expect(desk!.commands).toEqual([{ address: '/main/st/mix/on', args: [0] }]);

    await sim!.press(KEY.NEXT);
    expect(desk!.commands).toHaveLength(1);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: 'WELCOME', sublabel: 'PRESS AGAIN' });
    await sim!.press(KEY.NEXT);
    await until(() => sim!.keys[KEY.SCENE]?.label === 'WELCOME');
    expect(desk!.commands.at(-1)).toEqual({ address: '/-action/goscene', args: [2] });
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'KEYNOTE' });
  });

  it('lets an armed key lapse', async () => {
    await start();
    await sim!.press(KEY.PREV);
    expect(sim!.keys[KEY.PREV]).toMatchObject({ sublabel: 'PRESS AGAIN' });
    await sim!.press(3); // another key disarms
    await until(() => sim!.keys[KEY.PREV]?.sublabel === 'PRESHOW');
    await sim!.press(KEY.PREV);
    await new Promise((r) => setTimeout(r, 3200));
    expect(sim!.keys[KEY.PREV]).toMatchObject({ sublabel: 'PRESHOW' });
    expect(desk!.commands.filter((c) => c.address === '/-action/goscene')).toEqual([]);
  });

  it('changes nothing with Allow controls off', async () => {
    await start({ config: { allowControls: false } });
    await sim!.press(0);
    await sim!.press(6);
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.NEXT);
    await sim!.press(KEY.NEXT);
    await sim!.sendUi({ type: 'muteGroup', n: 1, muted: true });
    await sim!.sendUi({ type: 'strip', id: 'ch/01', on: false });
    await sim!.sendUi({ type: 'load', index: 3 });
    await sim!.sendUi({ type: 'fader', id: 'ch/01', value: 0.2 }, 'web-1');
    expect(desk!.commands).toEqual([]);
    expect(sim!.notifications.at(-1)!.text).toMatch(/Allow controls/);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'VIEW ONLY' });
  });

  it('moves faders from the web view only', async () => {
    await start();
    await sim!.sendUi({ type: 'fader', id: 'ch/03', value: 0.5 }, 'panel');
    expect(desk!.commands).toEqual([]);
    await sim!.sendUi({ type: 'fader', id: 'ch/03', value: 0.5 }, 'web-1');
    expect(desk!.commands).toEqual([{ address: '/ch/03/mix/fader', args: [expect.closeTo(0.5, 2)] }]);
    await until(() => last().strips.find((s: any) => s.id === 'ch/03').db === '-10');
    await sim!.sendUi({ type: 'faderDb', id: 'dca/2', db: -20 }, 'web-1');
    expect(desk!.commands.at(-1)!.address).toBe('/dca/2/fader');
    await sim!.sendUi({ type: 'fader', id: 'ch/99', value: 0.5 }, 'web-1');
    expect(desk!.commands).toHaveLength(2);
  });

  it('loads a scene from a UI and refuses an empty one', async () => {
    await start();
    await sim!.sendUi({ type: 'load', index: 50 });
    expect(desk!.commands).toEqual([]);
    await sim!.sendUi({ type: 'load', index: 4 });
    expect(desk!.commands).toEqual([{ address: '/-action/goscene', args: [4] }]);
    await until(() => last().currentScene?.name === 'PANEL');
    expect(last().scenes.map((s: any) => s.name)).toContain('WALK OUT');
  });

  it('sends meters only while a screen asks, thinned', async () => {
    await start();
    await new Promise((r) => setTimeout(r, 300));
    expect(sim!.uiMessages.some((m) => m.message?.type === 'meters')).toBe(false);
    await sim!.sendUi({ type: 'meters', on: true }, 'web-1');
    await until(() => sim!.uiMessages.some((m) => m.message?.type === 'meters' && m.message.m['ch/01'] > -60));
    const count = () => sim!.uiMessages.filter((m) => m.message?.type === 'meters').length;
    const a = count();
    await new Promise((r) => setTimeout(r, 1000));
    expect(count() - a).toBeLessThanOrEqual(10);
    await sim!.disconnectClient('web-1');
    const b = count();
    await new Promise((r) => setTimeout(r, 400));
    expect(count() - b).toBeLessThanOrEqual(1);
  });

  it('reads an X Air with its own counts and snapshots', async () => {
    await start({ model: 'XR18' });
    const s = last();
    expect(s.family).toBe('xair');
    expect(s.muteGroups).toHaveLength(4);
    expect(s.dcas).toHaveLength(4);
    expect(s.strips.filter((x: any) => x.kind === 'ch')).toHaveLength(16);
    expect(s.sceneWord).toBe('Snapshot');
    // 4 mute groups and 4 DCAs fit without a page key
    expect(sim!.keys[4]).toMatchObject({ label: 'VOX' });
    expect(sim!.keys[KEY.DCA_PAGE]).toEqual({});
    expect(sim!.keys[KEY.SCENE]).toMatchObject({ label: 'WALK IN', sublabel: 'SNAP 2' });
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.MAIN);
    await until(() => sim!.keys[KEY.MAIN]?.sublabel === 'MUTED');
    expect(desk!.commands).toEqual([{ address: '/lr/mix/on', args: [0] }]);
    await sim!.press(KEY.NEXT);
    await sim!.press(KEY.NEXT);
    await until(() => sim!.keys[KEY.SCENE]?.sublabel === 'SNAP 3');
    expect(desk!.commands.at(-1)).toEqual({ address: '/-snap/load', args: [3] });
  });

  it('uses every key of a larger deck', async () => {
    await start({ deck: { columns: 8, rows: 4 } });
    expect(sim!.keys).toHaveLength(32);
    expect(sim!.keys[13]).toMatchObject({ label: 'AUDIENCE' });
    expect(sim!.keys[28]).toMatchObject({ label: 'MAIN' });
    await sim!.setDeck(5, 3);
    await sim!.settle();
    expect(sim!.keys[KEY.DCA_PAGE]).toMatchObject({ label: 'MORE DCAs' });
  });

  it('reconnects by reading again, sending nothing', async () => {
    await start();
    desk!.silent = true;
    await until(() => sim!.status?.connection === 'disconnected', 4000);
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ label: 'OFFLINE' });
    desk!.silent = false;
    await until(() => sim!.status?.connection === 'connected', 4000);
    expect(desk!.commands).toEqual([]);
  });

  it('keeps only its own settings', async () => {
    await start();
    await sim!.sendUi({ type: 'config', config: { keyDcas: [3, 1, 99], keyMuteGroups: [] } });
    expect(sim!.config.keyDcas).toEqual([3, 1]);
    expect(sim!.keys[0]).toMatchObject({ label: 'DRUMS' });
    await sim!.sendUi({ type: 'config', config: { address: 'not an address!' } });
    expect(sim!.notifications.at(-1)!.text).toMatch(/not an IP/);
    expect(JSON.stringify(sim!.state)).toBe('{"dcaPage":0}');
  });

  it('finds desks on the network', async () => {
    await start();
    const other = new SimX32('M32');
    const port = await other.listen(0);
    process.env.RCS_MIXER_SCAN = `127.0.0.1:${port}`;
    process.env.RCS_MIXER_SCAN_MS = '300';
    process.env.RCS_MIXER_BROADCAST = '0';
    await sim!.sendUi({ type: 'scan' });
    await until(() => last().found.length === 1);
    expect(last().found[0]).toMatchObject({ model: 'M32', port });
    await other.close();
  });
});
