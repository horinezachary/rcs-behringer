// What index.ts needs from a desk, whatever its make: X32 / M32 and X Air / MR (x32/desk.ts) or WING
// (wing/desk.ts). Each driver reads its own OSC tree and answers in these terms, so the keys, the
// panel and the web view are the same for every desk.

import type { EventEmitter } from 'node:events';

export type Family = 'x32' | 'xair' | 'wing';
export type StripKind = 'ch' | 'aux' | 'fx' | 'bus' | 'mtx' | 'main' | 'send';
export type Connection = 'connected' | 'connecting' | 'disconnected';

export interface StripDef {
  /** Stable id within the desk: "ch/01", "main/st", "lr", "main/1". */
  id: string;
  kind: StripKind;
  /** 1-based number within its kind. */
  n: number;
  /** What the desk calls it when its scribble strip is blank. */
  fallback: string;
}

export interface DeskInfo {
  ip: string;
  name: string;
  model: string;
  firmware: string;
}

export interface Shape {
  family: Family;
  strips: StripDef[];
  muteGroups: number;
  dcas: number;
  /** "Scene" on X32, "Snapshot" on X Air and WING. */
  sceneWord: 'Scene' | 'Snapshot';
  /** The strip behind the MAIN key. */
  main: string;
}

export interface Fader {
  name: string;
  /** Scribble strip colour as #RRGGBB, and its name ("Off" draws no colour). */
  color: string;
  colorName: string;
  /** Not muted. null until read. */
  on: boolean | null;
  /** Fader level in dB (-Infinity at the bottom). null until read. */
  db: number | null;
}

export interface SceneRow {
  index: number;
  name: string;
}

export interface Mixer extends EventEmitter {
  readonly host: string;
  /** The port in config; 0 means the driver finds it. */
  readonly configuredPort: number;
  /** The port that answered. */
  readonly port: number;
  readonly connection: Connection;
  readonly statusText: string;
  /** True once everything has been read since the desk (re)appeared. */
  readonly ready: boolean;
  readonly info: DeskInfo | null;
  readonly shape: Shape | null;
  /** Latest meter level per strip id, in dB. Filled only while setMeters(true). */
  readonly meters: Map<string, number>;
  /** The desk is set to ignore remote changes (WING's OSC read-only switch). */
  readonly readOnly?: boolean | null;

  start(): void;
  stop(): void;
  setMeters(on: boolean): void;

  strip(id: string): Fader;
  dca(n: number): Fader;
  /** True when the group is on (its members muted). null until read. */
  muteGroup(n: number): boolean | null;
  /** WING names its mute groups; X32 doesn't. */
  muteGroupName?(n: number): string;
  scenes(): SceneRow[];
  currentScene(): number | null;

  // Changes: index.ts calls these only on an operator action with Allow controls on. Each resolves
  // once the desk has reported the new value back, and rejects when it doesn't.
  setStripOn(id: string, on: boolean): Promise<void>;
  setDcaOn(n: number, on: boolean): Promise<void>;
  setMuteGroup(n: number, on: boolean): Promise<void>;
  /** target: a strip id or "dca/<n>". */
  setFaderDb(target: string, db: number): Promise<void>;
  loadScene(index: number): Promise<void>;
}
