import { BonsaiSaveState } from './types';
import { createInitialBonsaiState } from './tree';

const STORAGE_KEY = 'bonsai_sim_state_v1';

export function cloneState(state: BonsaiSaveState): BonsaiSaveState {
  return JSON.parse(JSON.stringify(state)) as BonsaiSaveState;
}

export function loadBonsaiState(): { state: BonsaiSaveState; elapsedRealSeconds: number; wasRestored: boolean } {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        state: createInitialBonsaiState(),
        elapsedRealSeconds: 0,
        wasRestored: false,
      };
    }
    const parsed = JSON.parse(raw) as BonsaiSaveState;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
      return {
        state: createInitialBonsaiState(),
        elapsedRealSeconds: 0,
        wasRestored: false,
      };
    }
    const now = Date.now();
    const elapsedRealSeconds = Math.max(0, (now - (parsed.lastRealTimestamp || now)) / 1000);
    parsed.lastRealTimestamp = now;
    return {
      state: parsed,
      elapsedRealSeconds,
      wasRestored: true,
    };
  } catch {
    return {
      state: createInitialBonsaiState(),
      elapsedRealSeconds: 0,
      wasRestored: false,
    };
  }
}

export function saveBonsaiState(state: BonsaiSaveState): void {
  try {
    state.lastRealTimestamp = Date.now();
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function clearBonsaiState(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
}
