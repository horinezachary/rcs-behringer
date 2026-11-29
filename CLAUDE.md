# Behringer Mixer module

A Rack Control Surface module for Behringer X32, X Air and WING and Midas M32 and MR mixers; see README.md.
Built like the other module repos (rcs-eventmaster, rcs-led-processor-module): SDK linked from a
rack-control-surface checkout, signed releases on every merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real desks

Mixing desks on a show are live equipment, run by the audio engineer. Reading from them is fine. **Ask Zac
before sending any change to a real desk** (a mute, mute group, DCA, fader or scene load: any OSC message
with a value, `/-action/goscene`, `/-snap/load`, or WING `$action`). Develop against the simulators
(`src/sim`, `npm run sim`, `npm run sim -- --model WING`).

The desk is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on. Faders move only
from the web view, never the panel.

The WING driver must never send `/*s`, `/*S` or `/*b`: a WING has one subscriber feed, and taking it cuts
off Companion or whatever else holds it. It polls instead (a test checks this).
