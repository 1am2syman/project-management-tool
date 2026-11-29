// Row layout shared by the grid and the Gantt. Normally every visible row sits one row-height below the previous one.
// In Critical path only mode the rows that are not on the path are left out and each run of them becomes one thin
// "N hidden" strip, so the path packs together and you can still see where rows were filtered out.
import { dims, GAP_H } from './dims.js';

// rows: the tasks that are visible (collapsed groups already folded); keep: Set of ids to show, or null to show all.
export function buildLayout(rows, keep) {
  const items = [], shown = [], slot = new Map();
  let hidden = 0, gaps = 0, hiddenTotal = 0;
  const flush = () => { if (hidden) { items.push({ gap: hidden, key: `gap:${shown.length}` }); gaps++; hiddenTotal += hidden; hidden = 0; } };
  for (const task of rows) {
    if (!keep || keep.has(task.id)) { flush(); slot.set(task.id, { rows: shown.length, gaps }); items.push({ task }); shown.push(task); }
    else hidden++;
  }
  flush();
  const top = (id) => { const s = slot.get(id); return s ? s.rows * dims.row + s.gaps * GAP_H : -1; };
  return {
    plain: !keep, items, rows: shown, gaps, hidden: hiddenTotal,
    // changes whenever which rows are shown, or where the strips sit, changes
    sig: keep ? items.map((item) => (item.task ? item.task.id : `-${item.gap}`)).join() : '',
    has: (id) => slot.has(id),
    top,
    height: () => shown.length * dims.row + gaps * GAP_H,
    // y offset and hidden-row count of every strip, for drawing the Gantt
    strips() { let y = 0; const out = []; for (const item of items) { if (item.gap) { out.push({ y, n: item.gap }); y += GAP_H; } else y += dims.row; } return out; },
    // y offset of the bottom edge of every shown row, for the Gantt's row lines
    lines() { let y = 0; const out = []; for (const item of items) { if (item.gap) y += GAP_H; else { y += dims.row; out.push(y); } } return out; },
    // the task whose row contains content-y `y`, or null over a strip or below the last row
    taskAt(y) {
      let at = 0;
      for (const item of items) {
        const h = item.gap ? GAP_H : dims.row;
        if (y < at + h) return item.task || null;
        at += h;
      }
      return null;
    },
  };
}
