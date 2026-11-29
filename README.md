# Behringer Mixer

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Behringer and Midas
digital mixers: X32 and M32 (every size), X Air and MR, and WING. It puts the desk's mute groups and DCAs
on the Stream Deck, shows every channel with its fader (and meter, on X32 and X Air) on screen, and lists
the desk's scenes.

- **Mutes**: every mute group and DCA by name and colour. Red is muted. Tap to toggle. MAIN asks first.
- **Channels**: every input, aux return, FX return, bus, matrix and main with its name, colour, mute,
  fader and meter. Read only on the panel.
- **Scenes**: the desk's scenes (snapshots on X Air and WING) with the current one marked. Tap one to load
  it; it asks first.
- **Setup**: the desk type (find out, X32 · M32 · X Air, or WING), its address and port, Find desks on
  the network, Allow controls, and which mute groups and DCAs go on keys.

The web view has the same pages. Its Mixer page is the only place a fader moves: drag a channel's fader
with Allow controls on. The panel never moves a fader, since a touch there is easy to make by accident.

On a taller touchscreen (1920×1080) the DCAs get larger tiles, the channels show inputs above the other
strips, and the scene grid holds 60 scenes a page. The 1920×440 bar shows the same in less room.

## Desks

| Desk | Port | Reads | Meters | Scenes |
| --- | --- | --- | --- | --- |
| X32, M32 (all sizes) | UDP 10023 | `/xremote` change feed, renewed every 8 s | `/meters/0`, `/meters/2` | 100 scenes |
| X Air, MR (XR12/16/18, MR12/18) | UDP 10024 | `/xremote` change feed | `/meters/1` | 64 snapshots |
| WING (WING, Compact, Rack) | UDP 2223 | polling, never the `/*s` feed (see below) | none over OSC | snapshots in the show |

With the desk type set to *Find out* the module asks the address on all three ports and uses whichever
answers. Find desks in Setup broadcasts `/xinfo` and `/?` and lists the desks that answer.

## WING and Companion

A WING sends its change feed (`/*s`) to only one client at a time, and that is usually Bitfocus Companion
or another controller. Taking it would cut that app off. So the WING driver never subscribes: it reads mute
groups, DCAs and mains every second, channels, aux, buses and matrices every 2 seconds, and names, colours
and the snapshot list every 10 seconds. It never sends `/*s`, `/*S` or `/*b`. WING does not send meters
over OSC, so the Channels page shows faders and mutes without meters.

When the desk's *OSC read only* switch is on, the module shows OSC READ ONLY and sends nothing.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-6 | Mute groups 1-6 (X Air: 1-4), by name. Red when on. One press toggles |
| 7-10 | DCA mutes, four at a time, in the DCA's colour. Red when muted. One press toggles |
| 11 | More DCAs (the next four) |
| 12 | MAIN mute. The first press arms it, a second within 3 seconds toggles it |
| 13 | The current scene. Press for the Scenes page |
| 14 / 15 | Previous / next scene. The first press arms it, a second within 3 seconds loads it |

Setup chooses which mute groups and DCAs go on keys. On a larger deck (an XL, 8×4, or a Stream Deck + XL,
9×4) they fit without paging and the bottom row ends with MAIN, the scene, previous and next. This needs
controller 0.21.0 or later; older controllers show the 15-key layout. With Allow controls off every key
only shows the desk.

## The desk is the source of truth

The desk belongs to the audio engineer. Everything shown is read from it and kept only in memory. Config
holds the desk type, address, port, which mute groups and DCAs go on keys, and the Allow controls switch
(off by default); state holds only the DCA key page. So a named save carries exactly those, and restoring
one never changes the desk. Starting, restoring a save, resuming after a power cut and reconnecting only
read. A change goes out only when someone presses a key or taps a button (or drags a fader in the web
view), and only with Allow controls on. After every change the module reads the value back from the desk
and shows what the desk says, not what it sent.

## What it reads and sends

OSC over UDP.

| | X32 / M32 / X Air / MR | WING |
| --- | --- | --- |
| Hello | `/xinfo` every 2 s (desk lost after 6 s) | `/?` |
| Reads | names, colours, mutes and faders of every strip, DCA and mute group; scene names | the same, by polling |
| Mute group | `/config/mute/N` | `/mgrp/N/mute` |
| DCA mute | `/dca/N/on` | `/dca/N/mute` |
| MAIN mute | `/main/st/mix/on` (X Air `/lr/mix/on`) | `/main/1/mute` |
| Fader (web view) | `/ch/NN/mix/fader` and the like, 0..1 | `/ch/N/fdr` and the like, in dB |
| Scene | `/-action/goscene N` (X Air `/-snap/load N`) | `/$ctl/lib/$actionidx N`, then `/$ctl/lib/$action GO` |

**Commands have only been tried against the simulators.** Not yet checked on real desks: the X32 meter
blob layout, scene `hasdata` on older firmware, WING colour values and how a WING takes the polling load.
Ask before pointing a development build with Allow controls on at a show desk.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK until it
is published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm test               # OSC, desk and module tests against the simulators and the SDK's fake controller
npm run sim            # a simulated X32 on 127.0.0.1:10023 (control on http://127.0.0.1:10080)
npm run sim -- --model XR18           # an X Air on 10024
npm run sim -- --model WING           # a WING on 2223, whose faders drift as if in use
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Set the address to `127.0.0.1` in the module's Setup and turn on Allow controls. Act as someone at an X32
simulator with, for example, `curl 'http://127.0.0.1:10080/sim/set?addr=/ch/01/mix/on&value=0'` (mutes
channel 1), `curl 'http://127.0.0.1:10080/sim/scene?n=4'` (loads a scene) or
`curl 'http://127.0.0.1:10080/sim/silent?on=1'` (the desk stops answering). Run several with different
`--port` and `--control`. `RCS_MIXER_SCAN=10.0.0.5,10.0.0.6` adds addresses to Find desks when broadcast
does not reach them.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned from
the PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch;
`[skip release]` skips it. The workflow tests, stamps the version into `module.json`, packs, signs and
publishes `behringer-<version>.zip` and its `.sig` as a GitHub release here, where units find it through
the module index in [horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon

`assets/icon.svg` is a plain drawing of three faders, made for this module; it is not a maker's logo.
Behringer and Midas are trademarks of Music Tribe. Their names are used only to say which equipment this
module works with. This module is not made or endorsed by Music Tribe.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, views, config and the messages its UIs send |
| `src/mixer.ts` | The interface both drivers implement, so keys and screens are the same for every desk |
| `src/drivers.ts` | Picks the driver, finds out the desk type, finds desks on the network |
| `src/osc.ts` | OSC 1.0 encoding and decoding, no dependencies |
| `src/x32/` | X32, M32, X Air and MR: addresses, fader law, meters, the desk driver |
| `src/wing/` | WING: paths, the polling client, the desk driver |
| `src/sim/`, `src/sim-cli.ts` | The simulated desks |
| `ui/index.html` | The panel UI: Mutes, Channels, Scenes, Setup |
| `web/index.html` | The web view's pages, with faders |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
