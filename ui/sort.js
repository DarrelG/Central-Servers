'use strict';
/* global showMenu */
// Sorting, the same in every list: symbols first, then numbers, then letters.
// Numbers inside names count as numbers ("file2" before "file10"), and upper
// and lower case are the same. What has no value goes last, both ways round.

const textOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base', ignorePunctuation: false }).compare;

const isBlank = (v) => v == null || v === '' || Number.isNaN(v);
function compareBy(va, vb, dir) {
  if (isBlank(va) || isBlank(vb)) return isBlank(va) - isBlank(vb);
  return (typeof va === 'number' && typeof vb === 'number' ? va - vb : textOrder(String(va), String(vb))) * dir;
}

// One list's order, remembered on this PC under `name`.
// key, dir: the order to begin with (1 = up, -1 = down).
function Sorter(name, key, dir = 1) {
  const store = `sc.sort.${name}`;
  const get = () => {
    try {
      const s = JSON.parse(localStorage.getItem(store));
      if (s && typeof s.key === 'string') return { key: s.key, dir: s.dir === -1 ? -1 : 1 };
    } catch { /* not ours */ }
    return { key, dir };
  };
  return {
    get,
    // Picking the same one again turns it round.
    pick(k) {
      const s = get();
      localStorage.setItem(store, JSON.stringify({ key: k, dir: s.key === k ? -s.dir : 1 }));
    },
    // values: { key: (item) => number or text }. Equal ones are ordered by the
    // first key in it; `group` (a number per item) always comes first.
    order(list, values, group) {
      let s = get();
      if (!values[s.key]) s = { key, dir };
      const value = values[s.key], tie = Object.values(values)[0];
      return [...list].sort((a, b) => (group ? group(a) - group(b) : 0)
        || (value ? compareBy(value(a), value(b), s.dir) : 0) || compareBy(tie(a), tie(b), 1));
    },
  };
}

// Column titles to click. sorter(): the list on screen; keyOf(th): its key, or ''.
// Returns mark(), which shows the arrow; call it after the titles were drawn.
function sortHeader(head, sorter, keyOf, redraw) {
  const cells = () => head.querySelectorAll('th, .th');
  const mark = () => {
    const s = sorter().get();
    for (const th of cells()) {
      const k = keyOf(th);
      const on = !!k && k === s.key;
      th.classList.toggle('sortable', !!k);
      th.classList.toggle('sorted', on);
      th.classList.toggle('desc', on && s.dir < 0);
      if (on) th.setAttribute('aria-sort', s.dir < 0 ? 'descending' : 'ascending'); else th.removeAttribute('aria-sort');
      if (k && !th.title) th.title = 'Click to sort. Click again to turn it round.';
    }
  };
  head.addEventListener('click', (e) => {
    const th = e.target.closest('th, .th');
    if (!th || e.target.closest('.fx-resize') || !keyOf(th)) return;
    sorter().pick(keyOf(th));
    mark();
    redraw();
  });
  return mark;
}

// A small "Sort" button for lists without column titles. options: [[key, label], ...]
function sortButton(button, sorter, options, redraw) {
  const mark = () => {
    const s = sorter.get();
    const o = options.find(([k]) => k === s.key) || options[0];
    button.textContent = `${o[1]} ${s.dir < 0 ? '\u25BE' : '\u25B4'}`;
    button.title = `Sorted by ${o[1].toLowerCase()}. Click to change.`;
  };
  button.type = 'button';
  button.classList.add('sort-btn');
  button.addEventListener('click', () => {
    const r = button.getBoundingClientRect();
    const s = sorter.get();
    showMenu(r.left, r.bottom + 4, options.map(([k, label]) => ({
      label: k === s.key ? `${label} ${s.dir < 0 ? '\u25BE' : '\u25B4'}  (turn round)` : label,
      run: () => { sorter.pick(k); mark(); redraw(); },
    })));
  });
  mark();
  return mark;
}
