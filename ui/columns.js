'use strict';
// Columns the user can drag wider or narrower, for the Docker and Ports lists.
// Until one is dragged the browser picks the widths; from then on every column
// keeps its own, remembered on this PC per list. The last column takes what is
// left, and a table wider than its window scrolls sideways.
//
// ColumnWidths(table, name): `name()` says which list is shown. Call apply()
// after the header was drawn. A column is known by its title.

const COL_NARROWEST = 48;
const COL_USUAL = 120; // for a column that was out of sight when widths were set

function ColumnWidths(table, name) {
  const thead = table.tHead;
  const box = table.parentElement;
  const storeKey = () => `sc.cols.${name()}`;
  const load = () => {
    try {
      const w = JSON.parse(localStorage.getItem(storeKey()));
      return w && typeof w === 'object' ? w : null;
    } catch { return null; }
  };
  const colKey = (th) => th.dataset.col || (th.dataset.col = th.textContent.trim() || '-');
  const shown = () => [...thead.querySelectorAll('th')].filter((th) => th.offsetWidth > 0);
  let drag = null; // { key, x, from, widths }

  function apply() {
    for (const th of thead.querySelectorAll('th')) {
      colKey(th);
      if (!th.querySelector('.fx-resize')) {
        const line = document.createElement('span');
        line.className = 'fx-resize';
        line.title = 'Drag to resize. Double-click for automatic widths.';
        th.appendChild(line);
      }
    }
    const cols = shown();
    if (!cols.length) return; // not on screen: done when it is
    const last = cols[cols.length - 1];
    for (const th of cols) th.querySelector('.fx-resize').hidden = th === last;
    const w = drag ? drag.widths : load();
    table.classList.toggle('cols-set', !!w);
    if (!w) {
      table.style.minWidth = '';
      for (const th of cols) th.style.width = '';
      return;
    }
    let sum = 0;
    for (const th of cols) {
      const px = Math.max(COL_NARROWEST, Number(w[colKey(th)]) || COL_USUAL);
      sum += px;
      th.style.width = th === last ? 'auto' : `${px}px`;
    }
    table.style.minWidth = `${sum}px`;
  }

  // Listens on the window, not on the line: a refresh may redraw the header
  // while the button is still down.
  function move(e) {
    drag.widths[drag.key] = Math.max(COL_NARROWEST, Math.round(drag.from + e.clientX - drag.x));
    drag.moved = drag.moved || e.clientX !== drag.x;
    if (drag.moved) apply();
  }
  function up() {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    box.classList.remove('col-resizing');
    if (drag.moved) {
      localStorage.setItem(storeKey(), JSON.stringify(drag.widths));
      // Letting go counts as a click on the title: it must not sort.
      const swallow = (e) => { e.stopPropagation(); e.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    }
    drag = null;
    apply();
  }
  thead.addEventListener('pointerdown', (e) => {
    const line = e.target.closest('.fx-resize');
    if (!line || e.button !== 0 || drag) return;
    e.preventDefault();
    const widths = load() || {};
    const cols = shown();
    // Start from what is on screen, so nothing jumps. The last column is as
    // wide as what was left over: keep a modest width for it.
    for (const th of cols) {
      if (th !== cols[cols.length - 1]) widths[colKey(th)] = th.offsetWidth;
      else if (!widths[colKey(th)]) widths[colKey(th)] = Math.min(th.offsetWidth, COL_USUAL);
    }
    const th = line.parentElement;
    drag = { key: colKey(th), x: e.clientX, from: th.offsetWidth, widths, moved: false };
    box.classList.add('col-resizing');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  thead.addEventListener('dblclick', (e) => {
    if (!e.target.closest('.fx-resize')) return;
    localStorage.removeItem(storeKey());
    apply();
  });
  // Narrow windows leave out columns, so the last one changes with the size.
  new ResizeObserver(apply).observe(box);

  return { apply };
}
