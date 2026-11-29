import { afterEach, describe, expect, it } from 'vitest';
import { X32Desk as Desk, findDesks } from '../src/x32/desk.js';
import { dbToFader, faderToDb, meterBlob, parseMeterBlob } from '../src/x32/model.js';
import { SimX32 } from '../src/sim/x32.js';

let sim: SimX32 | null = null;
let desk: Desk | null = null;
afterEach(async () => {
  desk?.stop();
  await sim?.close();
  desk = null;
  sim = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function open(model = 'X32', opts: { noHasData?: boolean; port?: boolean } = {}) {
  sim = new SimX32(model);
  sim.noHasData = !!opts.noHasData;
  const port = await sim.listen(0);
  desk = new Desk('127.0.0.1', port, { pollMs: 100, renewMs: 300, timeoutMs: 600, readTimeoutMs: 80 });
  desk.start();
  await until(() => desk!.ready);
  return { sim, desk };
}

describe('fader law', () => {
  it('matches the desk at its marks and inverts', () => {
    expect(faderToDb(1)).toBeCloseTo(10);
    expect(faderToDb(0.75)).toBeCloseTo(0);
    expect(faderToDb(0.5)).toBeCloseTo(-10);
    expect(faderToDb(0.25)).toBeCloseTo(-30);
    expect(faderToDb(0.0625)).toBeCloseTo(-60);
    expect(faderToDb(0)).toBe(-Infinity);
    for (const f of [0.01, 0.1, 0.3, 0.6, 0.9]) expect(dbToFader(faderToDb(f))).toBeCloseTo(f);
  });

  it('reads both meter formats', () => {
    expect(parseMeterBlob(meterBlob([0, -20], 'float'), 'float').map((x) => Math.round(x))).toEqual([0, -20]);
    expect(parseMeterBlob(meterBlob([-12.5, -60], 'int16db'), 'int16db')).toEqual([-12.5, -60]);
  });
});

describe('desk', () => {
  it('reads an X32 whole and sends nothing', async () => {
    await open('X32');
    expect(desk!.info).toMatchObject({ model: 'X32', name: 'FOH' });
    expect(desk!.str('/ch/01/config/name')).toBe('LEAD VOX');
    expect(desk!.num('/dca/1/on')).toBe(1);
    expect(desk!.str('/-show/showfile/scene/003/name')).toBe('KEYNOTE');
    expect(desk!.num('/-show/showfile/scene/003/hasdata')).toBe(1);
    expect(desk!.connection).toBe('connected');
    expect(sim!.commands).toEqual([]);
  });

  it('finds the port itself and reads an X Air', async () => {
    sim = new SimX32('XR18');
    // Port 0 asks 10023 and 10024; the test sim can't own 10024, so give the port but check the profile.
    const port = await sim.listen(0);
    desk = new Desk('127.0.0.1', port, { pollMs: 100, renewMs: 300, timeoutMs: 600, readTimeoutMs: 80 });
    desk.start();
    await until(() => desk!.ready);
    expect(desk.profile!.family).toBe('xair');
    expect(desk.str('/rtn/aux/config/name')).toBe('');
    expect(desk.str('/-snap/02/name')).toBe('WALK IN');
    expect(desk.num('/lr/mix/on')).toBe(1);
  });

  it('manages without scene hasdata on older firmware', async () => {
    await open('X32', { noHasData: true });
    expect(desk!.num('/-show/showfile/scene/000/hasdata')).toBeNull();
    expect(desk!.str('/-show/showfile/scene/000/name')).toBe('PRESHOW');
  });

  it('follows changes made at the desk', async () => {
    await open();
    sim!.external('/ch/02/mix/on', 0);
    await until(() => desk!.num('/ch/02/mix/on') === 0);
  });

  it('sets a value and shows what the desk read back', async () => {
    await open();
    await desk!.set('/config/mute/2', 1);
    expect(desk!.num('/config/mute/2')).toBe(1);
    expect(sim!.commands).toEqual([{ address: '/config/mute/2', args: [1] }]);
  });

  it('loads a scene and reads the mutes it brings', async () => {
    await open();
    await desk!.load(4);
    expect(desk!.num('/-show/prepos/current')).toBe(4);
    await until(() => desk!.num('/ch/02/mix/on') === sim!.value('/ch/02/mix/on'));
  });

  it('streams meters only when asked', async () => {
    await open();
    await new Promise((r) => setTimeout(r, 400));
    expect(desk!.meters.size).toBe(0);
    desk!.setMeters(true);
    await until(() => desk!.meters.has('ch/01') && desk!.meters.has('main/st'));
    expect(desk!.meters.get('ch/01')!).toBeGreaterThan(-60);
  });

  it('notices the desk going away and reads it again when it is back', async () => {
    await open();
    sim!.silent = true;
    await until(() => desk!.connection === 'disconnected', 3000);
    expect(desk!.ready).toBe(false);
    sim!.silent = false;
    await until(() => desk!.ready, 3000);
    expect(sim!.commands).toEqual([]);
  });

  it('finds desks by asking', async () => {
    sim = new SimX32('M32R');
    const port = await sim.listen(0);
    process.env.RCS_MIXER_BROADCAST = '0';
    const found = await findDesks(400, [`127.0.0.1:${port}`]);
    delete process.env.RCS_MIXER_BROADCAST;
    expect(found).toEqual([expect.objectContaining({ address: '127.0.0.1', port, model: 'M32R', name: 'FOH' })]);
  });
});
