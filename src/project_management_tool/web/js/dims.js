// Shared row geometry: adaptive rows use the actual Gantt body and visible task count.
import { appState } from './appstate.js';
export const DENSITY = { compact: { row: 24, bar: 18 }, roomy: { row: 34, bar: 26 } };
export const dims = { row: 24, bar: 18, msz: 14, name: 'compact' };
// Height of the thin "N hidden" strip that stands in for rows left out of Critical path only.
export const GAP_H = 16;

export function setDensity(name, { persist = true } = {}) {
  name = name === 'compact' ? 'compact' : 'auto';
  const update = () => {
    const d = name === 'compact' ? DENSITY.compact : DENSITY.roomy;
    Object.assign(dims, d, { name, msz: Math.round(d.bar * 0.75) }); apply();
  };
  if (persist && appState.isDisk()) return Promise.resolve(appState.setItem('pm-density', name)).then(update);
  if (persist) appState.setItem('pm-density', name);
  update();
}
export function fitDensity(height, count) {
  if (dims.name !== 'auto') return;
  // Grid and Gantt both include one total/blank row and 44px of bottom padding.
  const row = Math.max(24, Math.floor((height - 44) / Math.max(1, count + 1)));
  const bar = Math.min(32, Math.max(18, Math.round(row * 0.75)));
  if (row === dims.row && bar === dims.bar) return;
  Object.assign(dims, { row, bar, msz: Math.round(bar * 0.75) }); apply();
}
export function apply() {
  const s = document.documentElement.style;
  s.setProperty('--row', `${dims.row}px`);
  s.setProperty('--bar', `${dims.bar}px`);
  s.setProperty('--msz', `${dims.msz}px`);
  s.setProperty('--gap-h', `${GAP_H}px`);
  document.documentElement.dataset.density = dims.name;
}
export function initDensity() {
  let n = 'auto';
  try { n = appState.getItem('pm-density') || n; } catch { /* storage unavailable */ }
  setDensity(n, { persist: false });
}
