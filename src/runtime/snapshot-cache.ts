// Persist the last CLI observation for a single concrete device.
// screen writes it, input commands restore it before checking their target.
// Requires a writable user cache. Never store images, preview tokens or text values.
import { mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { DeviceKind, ScreenState, UIElement } from '../contracts.js';
import { screenReadStatus } from './screen-read.js';

export type SnapshotElementHit = Pick<UIElement, 'x' | 'y' | 'role' | 'label' | 'bounds'>;
type Observed = ScreenState & { windowId?: string };
export const SNAPSHOT_TTL_MS = 120_000;
export function snapshotDir(): string {
  return path.join(process.env.CROSSDIVE_HOME?.trim() || os.homedir(), '.cache', 'crossdive');
}
export function snapshotPath(kind: DeviceKind, deviceId: string): string {
  const key = createHash('sha256').update(deviceId).digest('hex');
  return path.join(snapshotDir(), `last-screen-${kind}-${key}.json`);
}
export function clearScreenSnapshot(kind: DeviceKind, id: string): void {
  rmSync(snapshotPath(kind, id), { force: true });
}
export function saveScreenSnapshot(kind: DeviceKind, deviceId: string, state: Observed): void {
  const status = screenReadStatus(state);
  if (kind !== state.kind || deviceId !== state.deviceId || status === 'permission-denied' || status === 'unavailable') {
    clearScreenSnapshot(kind, deviceId);
    return;
  }
  const { width, height, activeApp, visibleApp, windowTitle, windowId, focusId, displayId } = state;
  const elements = state.elements.map(({ id, role, label, x, y, bounds, clickable, focused }) =>
    ({ id, role, label, x, y, bounds, clickable, focused }));
  const file = snapshotPath(kind, deviceId);
  const tmp = `${file}.${randomUUID()}.tmp`;
  mkdirSync(snapshotDir(), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), kind, deviceId, width, height,
      activeApp, visibleApp, windowTitle, windowId, focusId, displayId, elements, elementSummary: '' }), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function normalized(n: unknown): boolean {
  return typeof n === 'number' && n >= 0 && n <= 1000;
}
export function readScreenSnapshot(kind: DeviceKind, deviceId: string, ttlMs = SNAPSHOT_TTL_MS): (Observed & { savedAt: number }) | undefined {
  try {
    const state = JSON.parse(readFileSync(snapshotPath(kind, deviceId), 'utf8')) as Observed & { savedAt: number };
    const age = Date.now() - state.savedAt;
    if (state.kind !== kind || state.deviceId !== deviceId || !Number.isFinite(state.savedAt) || age < 0 || age > ttlMs ||
        !Array.isArray(state.elements) || !state.elements.every(el => Number.isInteger(el.id) && normalized(el.x) && normalized(el.y) &&
          Array.isArray(el.bounds) && el.bounds.length === 4 && el.bounds.every(normalized))) return;
    return state;
  } catch { return; }
}
export function lookupSnapshotElement(kind: DeviceKind, deviceId: string, elementId: number, ttlMs = SNAPSHOT_TTL_MS): SnapshotElementHit | undefined {
  return readScreenSnapshot(kind, deviceId, ttlMs)?.elements.find(el => el.id === elementId);
}
