#!/usr/bin/env node
// npm run sim -- [--model X32|M32R|XR18|MR12|WING…] [--port 10023] [--host 127.0.0.1] [--control 10080]
// Starts a simulated desk. In the module's Setup, set the address to 127.0.0.1 (and the port, if
// you changed it). Several at once: run it again with another --port and --control.

import { parseArgs } from 'node:util';
import { WingSimulator } from './sim/wing.js';
import { SimX32 } from './sim/x32.js';

const { values } = parseArgs({
  options: {
    model: { type: 'string', default: 'X32' },
    port: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    control: { type: 'string', default: '10080' },
    name: { type: 'string' },
    'no-hasdata': { type: 'boolean', default: false }
  }
});

if (/^WING/i.test(values.model ?? '')) {
  const wing = new WingSimulator({ name: values.name, live: true });
  const port = await wing.listen(values.port ? Number(values.port) : 2223, values.host);
  console.log(`Simulated WING "${wing.name}" on udp://${values.host}:${port}: 40 channels, 8 mute groups, 16 DCAs, ${wing.scenes.length} snapshots.`);
  console.log('Faders drift and mutes change now and then, as on a desk in use. It never sends its change feed to the module: the module polls.');
  let n = 0;
  setInterval(() => {
    if (wing.writes.length !== n) console.log(`${(n = wing.writes.length)} change(s) received; last: ${JSON.stringify(wing.writes.at(-1))}`);
  }, 500);
  await new Promise(() => {});
}

const sim = new SimX32(values.model);
if (values.name) sim.name = values.name;
sim.noHasData = !!values['no-hasdata'];
const port = await sim.listen(values.port ? Number(values.port) : sim.profile.port, values.host);
const control = await sim.listenControl(Number(values.control), values.host);
const c = `http://${values.host}:${control}`;
const p = sim.profile;
console.log(`Simulated ${values.model} "${sim.name}" on udp://${values.host}:${port}: ${p.strips.length} strips, ${p.muteGroups} mute groups, ${p.dcas} DCAs.`);
console.log(`Someone at the desk mutes channel 1:  curl '${c}/sim/set?addr=/ch/01/mix/on&value=0'`);
console.log(`Mute group 2 on:                      curl '${c}/sim/set?addr=/config/mute/2&value=1'`);
console.log(`Loads ${p.sceneWord.toLowerCase()} ${p.firstScene + 3}:                    curl '${c}/sim/scene?n=${p.firstScene + 3}'`);
console.log(`Stop answering:                       curl '${c}/sim/silent?on=1'`);
let last = 0;
setInterval(() => {
  const n = sim.commands.length;
  if (n !== last) console.log(`${n} change(s) received; last: ${JSON.stringify(sim.commands.at(-1))}`);
  last = n;
}, 500);
