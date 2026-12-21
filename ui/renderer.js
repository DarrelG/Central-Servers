'use strict';
/* global Terminal, FitAddon, SerializeAddon, FilesApp, DockerApp, PortsApp, DesktopApp, Prefs, fmt, api */

const $ = (id) => document.getElementById(id);

// ---------- Sparklines ----------
// The sidebar has one set of sparklines; each pane keeps its own history and
// the sidebar draws the history of the active pane.
const HISTORY = 60;
class Spark {
  constructor(canvas, color) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.color = color;
    this.data = [];
  }
  show(data) { this.data = data; this.draw(); }
  draw() {
    const { c, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const pts = this.data;
    if (pts.length < 2) return;
    const step = w / (HISTORY - 1);
    const x0 = w - (pts.length - 1) * step;
    const y = (v) => h - 2 - (v / 100) * (h - 4);
    ctx.beginPath();
    let started = false;
    pts.forEach((v, i) => {
      if (v == null) return;
      const px = x0 + i * step;
      if (!started) { ctx.moveTo(px, y(v)); started = true; } else ctx.lineTo(px, y(v));
    });
    ctx.strokeStyle = this.color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.lineTo(w, h); ctx.lineTo(x0, h); ctx.closePath();
    ctx.globalAlpha = 0.15; ctx.fillStyle = this.color; ctx.fill(); ctx.globalAlpha = 1;
  }
}
const css = getComputedStyle(document.documentElement);
const sparks = {
  cpu: new Spark($('cpuSpark'), css.getPropertyValue('--cpu').trim()),
  mem: new Spark($('memSpark'), css.getPropertyValue('--mem').trim()),
  gpu: new Spark($('gpuSpark'), css.getPropertyValue('--gpu').trim()),
};
const LONG_HISTORY = 600; // one reading a second: ten minutes
function pushLong(arr, v) {
  arr.push(v == null ? null : Math.max(0, Math.min(100, v)));
  if (arr.length > LONG_HISTORY) arr.shift();
}
function pushHistory(arr, v) {
  arr.push(v == null ? null : Math.max(0, Math.min(100, v)));
  if (arr.length > HISTORY) arr.shift();
}

// ---------- Panes ----------
// One pane per server: a header and a terminal. Panes tile the area like
// chart windows; clicking one makes it active, and the sidebar follows it.
const panes = new Map(); // id -> pane
let activeId = null;

const memPctOf = (s) => (s.mem.total ? (100 * s.mem.used) / s.mem.total : null);

function createPane(id, profile) {
  const el = document.createElement('div');
  el.className = 'pane';
  el.innerHTML = `
    <div class="pane-head">
      <span class="dot"></span>
      <span class="pane-title"></span>
      <span class="pane-apps">
        <button class="app-tab active" data-app="term" title="Terminal">
          <svg viewBox="0 0 16 16"><path d="M2 3h12v10H2zM4 6l2.5 2L4 10M8 11h4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>Terminal</button>
        <button class="app-tab" data-app="files" title="Files">
          <svg viewBox="0 0 16 16"><path d="M1 3h5l1.5 1.5H15V13H1z"/></svg>Files</button>
        <button class="app-tab" data-app="docker" title="Docker">
          <svg viewBox="0 0 16 16"><path d="M1 8.5h12.5c.8 0 1.5-.6 1.5-1.4.3.1.6.4.7.7-.4 3.2-3 5.7-7.2 5.7C4.5 13.5 2 11.8 1 8.5zM2.5 6h2v2h-2zM5 6h2v2H5zM7.5 6h2v2h-2zM5 3.5h2v2H5zM7.5 3.5h2v2h-2zM10 6h2v2h-2z"/></svg>Docker</button>
        <button class="app-tab" data-app="ports" title="Open ports">
          <svg viewBox="0 0 16 16"><path d="M2 3h12v10H2zM5 6h2v4H5zM9 6h2v4H9z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>Ports</button>
        <button class="app-tab" data-app="desktop" title="Desktop: every app as an icon">
          <svg viewBox="0 0 16 16"><path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z"/></svg>Desktop</button>
      </span>
      <span class="pane-stats"></span>
      <button class="pane-btn popout"><svg viewBox="0 0 16 16"><path d="M9 2h5v5M14 2 8 8M12 9.5V14H2V4h4.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button>
      <button class="pane-btn reconnect" title="Reconnect" hidden>&#x21bb;</button>
      <button class="pane-btn close" title="Close">&#x2715;</button>
    </div>
    <div class="pane-term"></div>
    <div class="pane-files" hidden></div>
    <div class="pane-docker" hidden></div>
    <div class="pane-ports" hidden></div>
    <div class="pane-desktop" hidden></div>`;
  const q = (sel) => el.querySelector(sel);
  $('grid').appendChild(el);

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
    fontSize: Prefs.get().fontSize,
    scrollback: 5000,
    theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', selectionBackground: '#264f78' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  // Copies the screen and scrollback, colours included, when the pane moves to another window.
  const serializer = new SerializeAddon.SerializeAddon();
  term.loadAddon(serializer);
  term.open(q('.pane-term'));

  const pane = {
    id, el, term, fit, serializer, profile,
    connected: false,
    stats: null,
    history: { cpu: [], mem: [], gpu: [] },
    long: { cpu: [], mem: [], gpu: [] }, // the last 10 minutes, for the Monitor app
    dot: q('.dot'), title: q('.pane-title'), statsEl: q('.pane-stats'), btnReconnect: q('.reconnect'),
    app: 'term',
  };
  panes.set(id, pane);
  pane.files = FilesApp(pane, q('.pane-files'));
  pane.docker = DockerApp(pane, q('.pane-docker'));
  pane.ports = PortsApp(pane, q('.pane-ports'));
  // The Desktop borrows the pane's apps and shows each in its own window.
  const slots = { term: q('.pane-term'), files: q('.pane-files'), docker: q('.pane-docker'), ports: q('.pane-ports') };
  pane.desktop = DesktopApp(pane, q('.pane-desktop'), {
    slot: (app) => slots[app],
    home: (slot) => { slot.hidden = true; el.appendChild(slot); },
    start: (app) => {
      if (app === 'docker') pane.docker.show();
      else if (app === 'ports') pane.ports.show();
      else if (app === 'files') { pane.files.place('desk'); pane.files.show(); }
      else if (app === 'term') { try { fit.fit(); } catch { /* hidden */ } }
    },
    stop: (app) => { if (app === 'docker') pane.docker.hide(); else if (app === 'ports') pane.ports.hide(); },
    focus: (app) => focusApp(app),
    // Types text into the terminal (a ready-made command); the user presses Enter.
    type: (text) => { if (pane.connected) term.paste(text); focusApp('term'); },
  });

  // Apps in the title bar: each switches what this pane shows.
  pane.showApp = (app) => {
    const was = pane.app;
    pane.app = app;
    for (const b of el.querySelectorAll('.app-tab')) b.classList.toggle('active', b.dataset.app === app);
    // Leaving the Desktop: its windows give the apps back to the pane first.
    if (was === 'desktop' && app !== 'desktop') pane.desktop.leave();
    for (const [name, slot] of Object.entries(slots)) slot.hidden = app !== name;
    q('.pane-desktop').hidden = app !== 'desktop';
    // Docker and Ports refresh only while they are on screen.
    if (app === 'docker') pane.docker.show(); else pane.docker.hide();
    if (app === 'ports') pane.ports.show(); else pane.ports.hide();
    if (app === 'term') { try { fit.fit(); } catch { /* hidden */ } term.focus(); } else if (app === 'files') { pane.files.place('tab'); pane.files.show(); }
    else if (app === 'desktop' && was !== 'desktop') { pane.desktop.enter(); pane.desktop.focus(); }
  };
  const focusApp = (app) => (app === 'term' ? term.focus() : app === 'files' ? q('.pane-files .fx-list').focus() : q(`.pane-${app} .dk-body`).focus());
  pane.focus = () => (pane.app === 'desktop' ? pane.desktop.focus() : focusApp(pane.app));
  q('.pane-apps').addEventListener('click', (e) => {
    const b = e.target.closest('.app-tab');
    if (b) { e.stopPropagation(); setActive(id); pane.showApp(b.dataset.app); }
  });

  term.onData((d) => { if (pane.connected) api.input(id, d); });
  term.onResize(({ cols, rows }) => { if (pane.connected) api.resize(id, cols, rows); });
  new ResizeObserver(() => { try { fit.fit(); } catch { /* hidden */ } }).observe(q('.pane-term'));
  attachClipboard(pane);
  attachDrag(pane);

  el.addEventListener('mousedown', () => setActive(id));
  term.textarea.addEventListener('focus', () => setActive(id));
  q('.close').onclick = (e) => { e.stopPropagation(); closePane(id, e.currentTarget); };
  pane.btnReconnect.onclick = (e) => { e.stopPropagation(); openModal(id); };
  const pop = q('.popout');
  pop.title = api.isMainWindow ? 'Open in a new window (or drag the title bar out of the window)' : 'Move back to the main window';
  pop.classList.toggle('back', !api.isMainWindow);
  pop.onclick = (e) => { e.stopPropagation(); if (api.isMainWindow) popOut(pane); else moveToMain(pane); };

  layout();
  return pane;
}

// Tile panes: 1 fills the area, 2 side by side, 3-4 as 2x2, 5-6 as 3x2...
// A short last row is stretched so there is no empty gap.
function layout() {
  const list = [...panes.values()];
  const n = list.length;
  $('emptyState').hidden = n > 0;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
  $('grid').style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  const lastRow = n % cols;
  list.forEach((p, i) => {
    p.el.style.gridColumn = lastRow && i === n - 1 ? `span ${cols - lastRow + 1}` : '';
  });
}

function setActive(id) {
  if (activeId === id || !panes.has(id)) return;
  activeId = id;
  for (const p of panes.values()) p.el.classList.toggle('active', p.id === id);
  renderSidebar();
  updateTopStatus();
}

// near: the button clicked, so the question shows up right there.
async function closePane(id, near) {
  const pane = panes.get(id);
  if (!pane) return;
  if (pane.connected) {
    const sure = await confirmBox({
      title: 'Close server window',
      text: `Disconnect from ${labelOf(pane.profile)} and close this window?`,
      note: 'Anything running in this terminal session will be stopped.',
      ok: 'Disconnect and close',
      danger: true,
      near,
    });
    if (!sure) return;
  }
  pane.connected = false;
  api.disconnect(id);
  removePane(pane);
}

// Takes a pane off this window (closed, or moved to another window).
function removePane(pane) {
  const { id } = pane;
  pane.docker.hide();
  pane.ports.hide();
  pane.desktop.dispose();
  panes.delete(id);
  pane.term.dispose();
  pane.el.remove();
  layout();
  if (activeId === id) {
    activeId = null;
    const next = [...panes.keys()].pop();
    if (next != null) { setActive(next); panes.get(next).focus(); } else { renderSidebar(); updateTopStatus(); }
  }
  // A window of dragged-out panes closes when its last pane leaves.
  if (!api.isMainWindow && !panes.size) api.windowClose();
}

// ---------- Moving panes ----------
// Drag a pane's title bar onto another pane to put it before or after that
// one, or out of the window to give it a window of its own. The SSH session
// lives on the Rust side, so moving a pane never disconnects it.

// Keep `panes` in the order shown, which layout() tiles by.
function syncOrder() {
  const byEl = new Map([...panes.values()].map((p) => [p.el, p]));
  const list = [...$('grid').children].map((el) => byEl.get(el)).filter(Boolean);
  panes.clear();
  for (const p of list) panes.set(p.id, p);
  layout();
}

// Everything another window needs to show this pane just as it is.
function snapshot(pane) {
  return {
    id: pane.id,
    profile: pane.profile,
    connected: pane.connected,
    app: pane.app,
    term: pane.serializer.serialize({ scrollback: 3000 }),
    stats: pane.stats,
    history: pane.history,
    index: pane.files.indexState(),
  };
}

// Shows a pane that moved here from another window.
function adoptPane(d, held) {
  if (!d || panes.has(d.id)) return null;
  const pane = createPane(d.id, d.profile);
  if (d.term) pane.term.write(d.term);
  for (const data of held || []) pane.term.write(data);
  pane.connected = !!d.connected;
  pane.stats = d.stats || null;
  pane.history = d.history || { cpu: [], mem: [], gpu: [] };
  setPaneState(pane, pane.connected ? 'ok' : '');
  renderPaneStats(pane);
  if (d.index) pane.files.setIndex(d.index.info, d.index.cached, d.index.pending);
  activeId = null;
  setActive(pane.id);
  pane.showApp(d.app || 'term');
  updateTopStatus();
  // Tell the server the new size, so full-screen programs redraw.
  requestAnimationFrame(() => {
    try { pane.fit.fit(); } catch { /* hidden */ }
    if (pane.connected) api.resize(pane.id, pane.term.cols, pane.term.rows);
  });
  return pane;
}

// The pane under a point, and which half of it: where a dropped pane goes.
function dropSpot(x, y, except) {
  const hit = document.elementFromPoint(x, y);
  const el = hit && hit.closest('#grid .pane');
  if (!el || el === except) return null;
  const r = el.getBoundingClientRect();
  return { el, side: x < r.left + r.width / 2 ? 'before' : 'after' };
}

function placeAt(pane, spot) {
  if (!spot || !spot.el.isConnected) return;
  $('grid').insertBefore(pane.el, spot.side === 'before' ? spot.el : spot.el.nextSibling);
  syncOrder();
}

// Panes moved here from another window; `at` is where they were dropped.
function adoptAll(h) {
  if (!h || !Array.isArray(h.panes)) return;
  showHover(null);
  const spot = h.at ? dropSpot(h.at[0], h.at[1]) : null;
  for (const d of h.panes) {
    const pane = adoptPane(d, (h.held || {})[d.id]);
    if (pane) placeAt(pane, spot);
  }
}

// Into a new window, placed where the pane was dropped (or near this window).
async function popOut(pane, at) {
  if (!api.isMainWindow && panes.size < 2) return; // already alone in its window
  const r = pane.el.getBoundingClientRect();
  const rect = {
    x: at ? at.x - 140 : window.screenX + 60,
    y: at ? at.y - 20 : window.screenY + 60,
    width: Math.max(760, Math.round(r.width)),
    height: Math.max(480, Math.round(r.height + 40)),
  };
  // Output arriving from now on waits on the Rust side for the new window.
  await api.windowHold([pane.id]);
  try {
    await api.windowOpen([snapshot(pane)], `Central Servers - ${labelOf(pane.profile)}`, rect);
  } catch (e) {
    setStatus('err', String(e));
    return;
  }
  removePane(pane);
}

// Into another app window: the one under a screen point, or the main one.
// Returns false when there is no such window.
async function moveTo(pane, at) {
  await api.windowHold([pane.id]);
  let moved = false;
  try {
    moved = await api.windowMoveTo([snapshot(pane)], at ? at.x : null, at ? at.y : null);
  } catch (e) {
    setStatus('err', String(e));
    return false;
  }
  if (moved) removePane(pane);
  return moved;
}
const moveToMain = (pane) => moveTo(pane, null);

// Dropped outside this window: join the window it was dropped on, like a
// browser tab. Over nothing, a pane alone in its window moves the window;
// otherwise it gets a new window.
async function dropOutside(pane, x, y) {
  if (await moveTo(pane, { x, y })) return;
  if (!api.isMainWindow && panes.size === 1) api.windowMoveSelf(x - 140, y - 20);
  else popOut(pane, { x, y });
}

let drag = null; // the pane being dragged by its title bar
let stopPress = null; // ends the press on a title bar that is going on now

function attachDrag(pane) {
  const head = pane.el.querySelector('.pane-head');
  head.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    // A new press means any earlier one is over, even if its release was missed.
    if (stopPress) stopPress();
    if (drag) finishDrag(null);
    const start = { x: e.clientX, y: e.clientY };
    let last = e, done = false;
    // Keeps the pointer events coming even outside the window.
    try { head.setPointerCapture(e.pointerId); } catch { /* not a live pointer */ }
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      last = ev;
      // No button held: the release happened where this window could not see it.
      if (ev.buttons === 0) { end(ev, true); return; }
      if (!drag) {
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
        drag = startDrag(pane);
      }
      updateDrag(ev);
    };
    // dropped: true = let go (a drop), false = cancelled.
    const end = (ev, dropped) => {
      if (done) return;
      done = true;
      if (stopPress === stop) stopPress = null;
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      head.removeEventListener('lostpointercapture', lost);
      if (drag) finishDrag(dropped ? ev : null);
    };
    const up = (ev) => { if (ev.pointerId === e.pointerId) end(ev, true); };
    const cancel = (ev) => { if (ev.pointerId === e.pointerId) end(ev, false); };
    // The capture ends with the release: if the release itself never came
    // through, this still ends the drag, at the last place seen.
    const lost = () => end(last, true);
    const stop = () => end(last, false);
    stopPress = stop;
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    head.addEventListener('lostpointercapture', lost);
  });
}

// The floating tab: the pane's dot and name.
function makeGhost(title, state) {
  const ghost = document.createElement('div');
  ghost.className = 'drag-ghost';
  ghost.innerHTML = '<span class="dot"></span><span class="name"></span>';
  ghost.firstChild.className = `dot ${state || ''}`;
  ghost.lastChild.textContent = title;
  document.body.appendChild(ghost);
  return ghost;
}
function moveGhost(ghost, x, y) {
  ghost.style.transform = `translate(${Math.round(x - 24)}px, ${Math.round(y - 14)}px)`;
}

function startDrag(pane) {
  const ghost = makeGhost(labelOf(pane.profile), pane.dot.className.replace('dot', '').trim());
  pane.el.classList.add('drag-src');
  document.body.classList.add('dragging-pane');
  const d = { pane, ghost, spot: null, outside: false, hovering: false, lastHover: 0, at: null, beat: 0 };
  // Held still outside: keep telling the window below, or its tab would time out.
  d.beat = setInterval(() => {
    if (d.outside && d.at) api.windowHover(d.at.x, d.at.y, labelOf(pane.profile));
  }, 500);
  return d;
}

function clearDropMarks() {
  for (const p of panes.values()) p.el.classList.remove('drop-before', 'drop-after');
}
function markSpot(spot) {
  clearDropMarks();
  if (spot) spot.el.classList.add(`drop-${spot.side}`);
}

function updateDrag(ev) {
  const d = drag;
  d.outside = ev.clientX < 0 || ev.clientY < 0 || ev.clientX >= window.innerWidth || ev.clientY >= window.innerHeight;
  d.ghost.hidden = d.outside;
  if (d.outside) {
    // Let the window under the pointer show the tab (a few times a second).
    d.spot = null;
    clearDropMarks();
    d.at = { x: ev.screenX, y: ev.screenY };
    const now = performance.now();
    if (now - d.lastHover > 40) {
      d.lastHover = now;
      d.hovering = true;
      api.windowHover(ev.screenX, ev.screenY, labelOf(d.pane.profile));
    }
    return;
  }
  if (d.hovering) { d.hovering = false; api.windowHover(null, null, ''); }
  d.spot = dropSpot(ev.clientX, ev.clientY, d.pane.el);
  markSpot(d.spot);
  moveGhost(d.ghost, ev.clientX, ev.clientY);
}

// ev is null when the drag was cancelled (Escape).
function finishDrag(ev) {
  const d = drag;
  drag = null;
  clearInterval(d.beat);
  d.ghost.remove();
  d.pane.el.classList.remove('drag-src');
  document.body.classList.remove('dragging-pane');
  clearDropMarks();
  if (!ev || !d.outside) {
    if (d.hovering) api.windowHover(null, null, '');
    if (ev && d.spot) { placeAt(d.pane, d.spot); d.pane.focus(); }
    return;
  }
  dropOutside(d.pane, ev.screenX, ev.screenY).finally(() => api.windowHover(null, null, ''));
}

// A pane from another window is dragged over this one.
let hoverGhost = null;
let hoverTimer = 0;
function showHover(p) {
  clearTimeout(hoverTimer);
  if (!p) {
    if (hoverGhost) { hoverGhost.remove(); hoverGhost = null; }
    clearDropMarks();
    return;
  }
  // The other window keeps sending while it drags; silence means it stopped.
  hoverTimer = setTimeout(() => showHover(null), 1500);
  if (!hoverGhost) hoverGhost = makeGhost(p.title, 'ok');
  hoverGhost.lastChild.textContent = p.title;
  moveGhost(hoverGhost, p.x, p.y);
  markSpot(dropSpot(p.x, p.y));
}
api.onDropHover(showHover);

const labelOf = (p) => `${p.username}@${p.host}${p.port && p.port !== 22 ? `:${p.port}` : ''}`;

function setPaneState(pane, state) {
  // state: 'ok' | 'busy' | 'err' | ''
  pane.dot.className = `dot ${state}`;
  pane.title.textContent = labelOf(pane.profile);
  pane.btnReconnect.hidden = state === 'ok' || state === 'busy';
}

function renderPaneStats(pane) {
  const s = pane.connected ? pane.stats : null;
  pane.statsEl.textContent = '';
  if (!s) return;
  const item = (label, v) => {
    const span = document.createElement('span');
    span.textContent = `${label} ${fmt.pct(v)}`;
    if (v != null && v >= 85) span.className = 'hot';
    pane.statsEl.appendChild(span);
  };
  item('CPU', s.cpu);
  item('RAM', memPctOf(s));
  if (s.gpu) item('GPU', s.gpu.busy);
}

// ---------- Copy and paste ----------
// Like Windows Command Prompt / Windows Terminal:
//   Ctrl+V, Ctrl+Shift+V, Shift+Insert  -> paste
//   Ctrl+C, Ctrl+Shift+C, Ctrl+Insert   -> copy when text is selected
//                                          (plain Ctrl+C with no selection still sends ^C)
//   Right-click                         -> copy if selected, otherwise paste
function attachClipboard(pane) {
  const { term } = pane;
  const copySelection = () => {
    const s = term.getSelection();
    if (!s) return false;
    api.clipboardWrite(s);
    term.clearSelection();
    return true;
  };
  const pasteClipboard = () => {
    api.clipboardRead().then((t) => {
      if (pane.connected && t) term.paste(t); // goes through term.onData -> server
    });
  };
  term.attachCustomKeyEventHandler((e) => {
    const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
    // Ctrl+Shift+N opens another server even while typing in a terminal.
    if (ctrl && e.shiftKey && e.code === 'KeyN') {
      if (e.type === 'keydown') openModal(null);
      e.preventDefault();
      return false;
    }
    const isPaste = (ctrl && e.code === 'KeyV') || (e.shiftKey && !e.ctrlKey && e.code === 'Insert');
    const isCopy = (ctrl && e.code === 'KeyC' && (e.shiftKey || term.hasSelection()))
      || (ctrl && !e.shiftKey && e.code === 'Insert');
    if (!isPaste && !isCopy) return true;
    // Block every phase (keydown, keypress, keyup) and the browser's own paste,
    // so no stray "V" or double paste reaches the terminal.
    e.preventDefault();
    if (e.type === 'keydown') {
      if (isPaste) pasteClipboard();
      else copySelection();
    }
    return false;
  });
  pane.el.querySelector('.pane-term').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (!copySelection()) pasteClipboard();
  });
}

// ---------- Events from the Rust side ----------
// Output that arrives while a connection is still being set up, before its
// pane is shown (the server's welcome text), waits here.
let connecting = null; // { id, buffer: [] }

api.onData(({ id, data }) => {
  if (connecting && connecting.id === id) { connecting.buffer.push(data); return; }
  const pane = panes.get(id);
  if (pane) pane.term.write(data);
});

// Index scan progress: in the connect dialog while connecting, else in Files.
const nf = new Intl.NumberFormat();
api.onIndexProgress((p) => {
  if (connecting && connecting.id === p.id) {
    $('indexing').hidden = false;
    $('indexCount').textContent = `${nf.format(p.count)} items`;
    // Keep the end of long paths, where the interesting part is.
    const path = p.path || '';
    $('indexPath').textContent = path.length > 70 ? `…${path.slice(-69)}` : path || ' ';
    setStatus('busy', `Indexing ${nf.format(p.count)} items…`);
    // A one-click connect has no dialog open: its line in the list shows it.
    const how = document.querySelector('#myServersList .dot.busy + .text .how');
    if (how) how.textContent = `Reading file names: ${nf.format(p.count)}`;
    return;
  }
  const pane = panes.get(p.id);
  if (pane) pane.files.onIndexProgress(p);
});
$('btnSkipIndex').onclick = () => { if (connecting) api.indexSkip(connecting.id); };
api.onIndexDone(({ id, info }) => {
  const pane = panes.get(id);
  if (pane) pane.files.indexDone(info);
});

api.onProgress((p) => {
  const pane = panes.get(p.id);
  if (pane) pane.files.onProgress(p);
});

api.onStats(({ id, stats }) => {
  const pane = panes.get(id);
  if (!pane || !pane.connected) return;
  pane.stats = stats;
  pushHistory(pane.history.cpu, stats.cpu);
  pushHistory(pane.history.mem, memPctOf(stats));
  if (stats.gpu) pushHistory(pane.history.gpu, stats.gpu.busy);
  pushLong(pane.long.cpu, stats.cpu);
  pushLong(pane.long.mem, memPctOf(stats));
  pushLong(pane.long.gpu, stats.gpu ? stats.gpu.busy : null);
  renderPaneStats(pane);
  pane.desktop.onStats();
  if (id === activeId) renderSidebar();
});

api.onStatus(({ id, state, message }) => {
  const pane = panes.get(id);
  if (!pane) return;
  if (state === 'closed' || state === 'error') {
    if (pane.connected) pane.term.write(`\r\n\x1b[33m[${message}]\x1b[0m\r\n`);
    pane.connected = false;
    setPaneState(pane, state === 'error' ? 'err' : '');
    renderPaneStats(pane);
    pane.desktop.onStats();
    if (id === activeId) renderSidebar();
    updateTopStatus();
  } else if (state === 'warn') {
    pane.term.write(`\r\n\x1b[33m[${message}]\x1b[0m\r\n`);
  }
});

// ---------- Sidebar (stats of the active pane) ----------
function setBar(id, v) {
  const el = $(id);
  el.style.width = `${v == null ? 0 : Math.max(0, Math.min(100, v))}%`;
  el.classList.toggle('hot', v != null && v >= 85);
}

function renderSidebar() {
  const pane = panes.get(activeId);
  $('activeName').textContent = pane ? labelOf(pane.profile) : 'No server selected';
  const s = pane && pane.connected ? pane.stats : null;
  const h = pane ? pane.history : { cpu: [], mem: [], gpu: [] };
  sparks.cpu.show(h.cpu);
  sparks.mem.show(h.mem);
  sparks.gpu.show(h.gpu);
  if (!s) { resetSidebar(); return; }

  $('cpuPct').textContent = fmt.pct(s.cpu);
  setBar('cpuBar', s.cpu);
  $('cpuTemp').textContent = `Temp ${fmt.temp(s.cpuTemp)}`;
  $('cpuLoad').textContent = s.load ? `Load ${s.load.map((n) => n.toFixed(2)).join(' ')}` : 'Load –';

  const memPct = memPctOf(s);
  $('memPct').textContent = fmt.pct(memPct);
  setBar('memBar', memPct);
  $('memText').textContent = `${fmt.bytes(s.mem.used)} / ${fmt.bytes(s.mem.total)}`;
  $('swapText').textContent = s.swap.total ? `Swap ${fmt.bytes(s.swap.used)} / ${fmt.bytes(s.swap.total)}` : 'No swap';

  if (s.gpu) {
    $('gpuHint').hidden = true;
    $('gpuPct').textContent = fmt.pct(s.gpu.busy);
    setBar('gpuBar', s.gpu.busy);
    $('gpuMem').textContent = s.gpu.vramTotal ? `VRAM ${fmt.bytes(s.gpu.vramUsed)} / ${fmt.bytes(s.gpu.vramTotal)}` : 'VRAM –';
    $('gpuTemp').textContent = `Temp ${fmt.temp(s.gpu.temp)}`;
  } else {
    $('gpuHint').hidden = false;
    $('gpuPct').textContent = 'n/a';
    setBar('gpuBar', null);
    $('gpuMem').textContent = 'VRAM –';
    $('gpuTemp').textContent = 'Temp –';
  }

  $('battery').textContent = s.battery ? `${s.battery.percent}% · ${s.battery.status}` : 'No battery';
  $('uptime').textContent = fmt.duration(s.uptime);
  $('cores').textContent = s.cores ?? '–';
}

function resetSidebar() {
  for (const id of ['cpuPct', 'memPct', 'gpuPct', 'battery', 'uptime', 'cores']) $(id).textContent = '–';
  for (const id of ['cpuBar', 'memBar', 'gpuBar']) setBar(id, null);
  $('cpuTemp').textContent = 'Temp –';
  $('cpuLoad').textContent = 'Load –';
  $('memText').textContent = '–';
  $('swapText').textContent = 'Swap –';
  $('gpuMem').textContent = 'VRAM –';
  $('gpuTemp').textContent = 'Temp –';
  $('gpuHint').hidden = true;
}

// ---------- Top bar ----------
function setStatus(state, text) {
  $('statusDot').className = `dot ${state}`;
  $('statusText').textContent = text;
}

function updateTopStatus() {
  renderMyServers(); // its "Connected" marks follow the panes
  const all = [...panes.values()];
  const up = all.filter((p) => p.connected).length;
  if (!all.length) { setStatus('', 'Not connected'); return; }
  const state = up === all.length ? 'ok' : up ? 'busy' : '';
  const count = all.length === 1 ? (up ? 'Connected' : 'Disconnected') : `${up} of ${all.length} servers connected`;
  const active = panes.get(activeId);
  setStatus(state, active ? `${count} · ${labelOf(active.profile)}` : count);
}

// ---------- Connect dialog ----------
// Opens for a new pane (target null) or to reconnect an existing pane.
let dialogTarget = null;
let lastProfile = null;

const authMethod = () => document.querySelector('input[name=auth]:checked').value;
function syncAuth() {
  $('authPassword').hidden = authMethod() !== 'password';
  $('authKey').hidden = authMethod() !== 'key';
}
document.querySelectorAll('input[name=auth]').forEach((r) => r.addEventListener('change', () => { syncAuth(); checkSaved(); }));

// ---------- Remembered password ----------
// Is a password (or key passphrase) saved for the login in the form? Then the
// field may stay empty: Connect uses the saved one.
let savedSecret = false;
let savedSeq = 0;
async function checkSaved() {
  const seq = ++savedSeq;
  const host = $('fHost').value.trim(), user = $('fUser').value.trim();
  const saved = host && user ? await api.secretSaved(host, Number($('fPort').value) || 22, user, authMethod()) : false;
  if (seq !== savedSeq) return; // the form changed meanwhile
  savedSecret = !!saved;
  $('fPassword').placeholder = savedSecret && authMethod() === 'password' ? 'Saved on this PC (type to change)' : '';
  $('fPassphrase').placeholder = savedSecret && authMethod() === 'key' ? 'Saved on this PC (type to change)' : '';
}
let savedTimer = 0;
for (const f of ['fHost', 'fPort', 'fUser']) $(f).addEventListener('input', () => { clearTimeout(savedTimer); savedTimer = setTimeout(checkSaved, 250); });
// ---------- Saved connections ----------
// The list in the right column: one click connects, with
// the password kept on this PC (the Rust side fills it in).
let savedServers = [];
const sameLogin = (a, b) => a.host === b.host && (a.port || 22) === (b.port || 22) && a.username === b.username;

// How the Desktop's Servers app is sorted. The list on the right keeps its own order.
const SERVER_SORT = Object.assign(Sorter('servers', 'added'), {
  options: [['added', 'Date added'], ['name', 'Name'], ['host', 'Address'], ['open', 'Connected']],
});
const openCount = (s) => [...panes.values()].filter((p) => p.connected && sameLogin(p.profile, s)).length;
const sortedServers = () => SERVER_SORT.order(savedServers, {
  added: (s) => savedServers.indexOf(s),
  name: (s) => labelOf(s),
  host: (s) => `${s.host} ${s.port || 22}`,
  open: (s) => (openCount(s) ? 0 : 1),
});

let quickTarget = null; // the saved server being connected from the list

function renderMyServers() {
  const box = $('myServersList');
  box.textContent = '';
  $('serversEmpty').hidden = savedServers.length > 0;
  $('serversCount').textContent = savedServers.length || '';
  for (const s of savedServers) {
    const item = document.createElement('div');
    item.className = 'my-server';
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'my-server-go';
    const count = [...panes.values()].filter((p) => p.connected && sameLogin(p.profile, s)).length;
    const open = count > 0;
    const busy = quickTarget && sameLogin(quickTarget, s);
    go.innerHTML = '<span class="dot"></span><span class="text"><span class="name"></span><span class="how"></span></span>';
    go.querySelector('.dot').classList.add(busy ? 'busy' : open ? 'ok' : 'off');
    go.querySelector('.name').textContent = labelOf(s);
    go.querySelector('.how').textContent = busy ? 'Connecting…' : count > 1 ? `${count} connections` : open ? 'Connected' : '';
    go.title = open ? `Show ${labelOf(s)}` : `Connect to ${labelOf(s)}`;
    go.onclick = () => quickConnect(s);
    // Right click: more choices, such as a second connection to the same server.
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const live = [...panes.values()].some((p) => p.connected && sameLogin(p.profile, s));
      showMenu(e.clientX, e.clientY, [
        { label: live ? 'Show' : 'Connect', run: () => quickConnect(s) },
        { label: 'Open another connection', hidden: !live, run: () => quickConnect(s, true) },
        null,
        { label: 'Remove from list…', danger: true, run: () => removeServer(s, item) },
      ]);
    });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'my-server-del';
    del.textContent = '\u2715';
    del.title = 'Remove from Saved connections';
    del.onclick = () => removeServer(s, del);
    item.append(go, del);
    box.appendChild(item);
  }
  document.dispatchEvent(new Event('sc-servers')); // the Servers app on desktops follows
}

// What the Desktop's Servers app may see and do: the same as the list on the right.
const desktopHooks = {
  sorted: () => renderMyServers(),
  servers: () => sortedServers().map((s) => ({
    server: s,
    label: labelOf(s),
    count: [...panes.values()].filter((p) => p.connected && sameLogin(p.profile, s)).length,
    stats: ([...panes.values()].find((p) => p.connected && p.stats && sameLogin(p.profile, s)) || {}).stats || null,
    busy: !!(quickTarget && sameLogin(quickTarget, s)),
  })),
  connect: (s, another) => quickConnect(s, another),
  add: () => openModal(null),
};

// Settings changed (here or in another window): the terminals follow.
window.addEventListener('sc-prefs', (e) => {
  for (const p of panes.values()) {
    if (p.term.options.fontSize === e.detail.fontSize) continue;
    p.term.options.fontSize = e.detail.fontSize;
    try { p.fit.fit(); } catch { /* hidden */ }
  }
});

async function removeServer(s, near) {
  const sure = await confirmBox({
    title: 'Remove server',
    text: `Remove ${labelOf(s)} from Saved connections?`,
    note: 'Its saved password is deleted from this PC too. Open connections stay open.',
    ok: 'Remove',
    danger: true,
    near,
  });
  if (!sure) return;
  savedServers = await api.serverRemove(s.host, s.port || 22, s.username);
  if (lastProfile && sameLogin(lastProfile, s)) lastProfile.remember = false;
  renderMyServers();
  checkSaved();
}

// A small right-click menu. items: { label, run, danger, hidden } or null for a line.
function showMenu(x, y, items) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'ctx-menu';
  m.id = 'ctxMenu';
  for (const it of items) {
    if (it && it.hidden) continue;
    if (!it) { m.appendChild(document.createElement('hr')); continue; }
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = it.label;
    if (it.danger) b.className = 'danger-item';
    b.onclick = () => { closeMenu(); it.run(); };
    m.appendChild(b);
  }
  document.body.appendChild(m);
  // Keep it inside the window.
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  m.querySelector('button').focus();
}
function closeMenu() { const m = $('ctxMenu'); if (m) m.remove(); }
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#ctxMenu')) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('ctxMenu')) { e.stopPropagation(); closeMenu(); } }, true);
window.addEventListener('blur', closeMenu);
window.addEventListener('resize', closeMenu);

// From the list: an open one is shown; otherwise it connects in a new pane.
// another: connect again even when it is open (a second pane to the same server).
// No dialog: the list line shows the progress. Only when a password must be
// typed (none kept yet, or it failed) does the dialog open, already filled in.
async function quickConnect(s, another = false) {
  const open = !another && [...panes.values()].find((p) => p.connected && sameLogin(p.profile, s));
  if (open) {
    setActive(open.id);
    open.focus();
    open.el.classList.remove('flash');
    void open.el.offsetWidth; // restart the animation
    open.el.classList.add('flash');
    return;
  }
  if (connecting || quickTarget) return;
  if (!$('connectModal').hidden) {
    if (dialogTarget != null) return; // busy reconnecting another pane
    $('connectModal').hidden = true; // the list replaces what was being typed
  }
  // Connects out of sight: the list shows the progress. The dialog only
  // appears when something must be typed (see the connect handler).
  quickTarget = s;
  renderMyServers();
  fillForm(s);
  $('fPassword').value = '';
  $('fPassphrase').value = '';
  $('fRemember').checked = true;
  $('connectError').hidden = true;
  // No password kept for it yet: ask for it once, instead of failing first.
  if (s.authMethod !== 'key' && !(await api.secretSaved(s.host, s.port || 22, s.username, 'password'))) {
    quickTarget = null;
    renderMyServers();
    showDialog(`No password is saved for ${labelOf(s)} yet. Type it once: after that one click is enough.`);
    return;
  }
  $('connectForm').requestSubmit();
}

// The connect dialog as it is now (filled by a one-click connect), with a message.
function showDialog(message) {
  dialogTarget = null;
  $('connectTitle').textContent = panes.size ? 'Add server' : 'Connect to server';
  $('indexing').hidden = true;
  $('connectError').textContent = message;
  $('connectError').hidden = false;
  $('connectModal').hidden = false;
  (authMethod() === 'key' ? $('fPassphrase') : $('fPassword')).focus();
}

// The background option only matters when indexing is on.
function syncIndexOpt() { $('fIndexOpts').hidden = !$('fIndex').checked; }
$('fIndex').addEventListener('change', syncIndexOpt);

function fillForm(p) {
  $('fHost').value = p ? p.host || '' : '';
  $('fPort').value = p ? p.port || 22 : 22;
  $('fUser').value = p ? p.username || '' : '';
  $('fKeyPath').value = p ? p.keyPath || '' : '';
  const r = document.querySelector(`input[name=auth][value=${p && p.authMethod === 'key' ? 'key' : 'password'}]`);
  if (r) r.checked = true;
  syncAuth();
  $('fIndex').checked = !p || p.index !== false;
  $('fIndexBg').checked = !!(p && p.indexBackground);
  $('fIndexKeep').checked = !p || p.indexKeep !== false;
  syncIndexOpt();
  // New servers are saved to the list unless the box is unticked.
  $('fRemember').checked = !p || p.remember !== false;
  checkSaved();
}

function openModal(target) {
  if (!$('connectModal').hidden) return;
  dialogTarget = target;
  const pane = target != null ? panes.get(target) : null;
  $('connectTitle').textContent = pane ? `Reconnect ${labelOf(pane.profile)}` : panes.size ? 'Add server' : 'Connect to server';
  fillForm(pane ? pane.profile : lastProfile);
  $('fPassword').value = '';
  $('fPassphrase').value = '';
  $('connectError').hidden = true;
  $('indexing').hidden = true;
  $('connectModal').hidden = false;
  ($('fHost').value ? (authMethod() === 'password' ? $('fPassword') : $('fPassphrase')) : $('fHost')).focus();
}
function closeModal() {
  $('connectModal').hidden = true;
  const active = panes.get(activeId);
  if (active) active.focus();
}

$('btnAdd').onclick = () => openModal(null);
// Saved connections column: shown unless hidden with the "Saved" button. Remembered.
function syncSide() {
  const hidden = localStorage.getItem('sc.sideHidden') === '1';
  $('serversSide').hidden = hidden;
  $('btnSide').classList.toggle('on', !hidden);
}
$('btnSide').onclick = () => {
  localStorage.setItem('sc.sideHidden', $('serversSide').hidden ? '0' : '1');
  syncSide();
};
syncSide();
// Resources column (CPU, memory, GPU): folds to a strip with just its button. Remembered.
function syncStats() {
  const folded = localStorage.getItem('sc.statsFolded') === '1';
  $('statsSide').classList.toggle('collapsed', folded);
  $('btnStats').title = folded ? 'Show resources' : 'Hide resources';
}
$('btnStats').onclick = () => {
  localStorage.setItem('sc.statsFolded', $('statsSide').classList.contains('collapsed') ? '0' : '1');
  syncStats();
};
syncStats();
$('btnEmptyConnect').onclick = () => openModal(null);
// Cancel while connecting (for example during indexing) gives up on that
// connection: the scan stops and the session is closed when it returns.
$('btnCancel').onclick = () => {
  if (connecting) { connecting.cancelled = true; api.indexSkip(connecting.id); }
  closeModal();
};
document.addEventListener('keydown', (e) => {
  if (drag && e.key === 'Escape') { e.preventDefault(); if (stopPress) stopPress(); else finishDrag(null); return; }
  if (e.ctrlKey && e.shiftKey && e.code === 'KeyN') { e.preventDefault(); openModal(null); }
  else if (e.key === 'Escape' && !$('connectModal').hidden && $('confirmModal').hidden) $('btnCancel').click();
  else if (e.key === 'Escape' && !$('promptModal').hidden) $('promptCancel').click();
});
$('btnPickKey').onclick = async () => { const p = await api.pickKeyFile(); if (p) $('fKeyPath').value = p; };
$('btnForget').onclick = async () => {
  const host = $('fHost').value.trim();
  if (!host) return;
  const hostId = `${host}:${Number($('fPort').value) || 22}`;
  const sure = await confirmBox({
    title: 'Forget saved key',
    text: `Forget the saved server key for ${hostId}?`,
    note: 'Only do this if you reinstalled the server or changed its SSH keys. The next connection will ask you to trust a key again.',
    ok: 'Forget key',
  });
  if (!sure) return;
  const removed = await api.forgetHost(hostId);
  if (!removed) return;
  $('connectError').hidden = false;
  $('connectError').textContent = `Saved key for ${host} removed. You will be asked to trust it again.`;
};

$('connectForm').onsubmit = async (e) => {
  e.preventDefault();
  const target = dialogTarget != null && panes.has(dialogTarget) ? panes.get(dialogTarget) : null;
  // Ids are handed out by the Rust side: unique across all windows.
  const id = target ? target.id : await api.paneId();
  const profile = {
    host: $('fHost').value.trim(),
    port: Number($('fPort').value) || 22,
    username: $('fUser').value.trim(),
    authMethod: authMethod(),
    keyPath: $('fKeyPath').value.trim(),
    index: $('fIndex').checked,
    indexBackground: $('fIndexBg').checked,
    indexKeep: $('fIndexKeep').checked,
    remember: $('fRemember').checked,
  };
  const opts = {
    ...profile,
    password: $('fPassword').value,
    passphrase: $('fPassphrase').value,
    // A new pane is sized right after it appears.
    cols: target ? target.term.cols : 80,
    rows: target ? target.term.rows : 24,
  };
  $('btnConnect').disabled = true;
  $('connectError').hidden = true;
  setStatus('busy', `Connecting to ${profile.host}…`);
  if (target) {
    target.connected = false;
    setPaneState(target, 'busy');
  }
  connecting = { id, buffer: [] };
  const r = await api.connect(id, opts);
  $('indexing').hidden = true;
  const early = connecting.buffer;
  const cancelled = connecting.cancelled;
  connecting = null;
  if (quickTarget) { quickTarget = null; renderMyServers(); }
  $('btnConnect').disabled = false;
  $('fPassword').value = '';
  $('fPassphrase').value = '';

  if (cancelled) {
    if (r.ok) api.disconnect(id);
    if (target) setPaneState(target, '');
    updateTopStatus();
    return;
  }
  if (!r.ok) {
    if (target) setPaneState(target, 'err');
    updateTopStatus();
    if (!panes.size) setStatus('err', 'Connection failed');
    // The form holds this server now (also after a one-click connect): type and retry.
    showDialog(r.error);
    if (target) { dialogTarget = target.id; $('connectTitle').textContent = `Reconnect ${labelOf(target.profile)}`; }
    return;
  }

  lastProfile = profile;
  api.loadSettings().then((s) => { savedServers = s.servers || []; renderMyServers(); });
  closeModal();
  const pane = target || createPane(id, profile);
  pane.profile = profile;
  pane.files.setIndex(r.index, r.indexCached, r.indexPending);
  pane.stats = null;
  pane.history = { cpu: [], mem: [], gpu: [] };
  pane.long = { cpu: [], mem: [], gpu: [] };
  if (target) pane.term.write('\r\n\x1b[90m[Reconnected]\x1b[0m\r\n');
  pane.connected = true;
  setPaneState(pane, 'ok');
  renderPaneStats(pane);
  for (const d of early) pane.term.write(d);
  // Connected, but the password could not be remembered: say so, quietly.
  if (r.error) pane.term.write(`\r\n\x1b[33m[${r.error}]\x1b[0m\r\n`);
  if (target) { pane.files.reload(); pane.docker.reset(); pane.ports.reset(); }
  activeId = null; // force the sidebar to redraw for this pane
  setActive(id);
  pane.fit.fit();
  api.resize(id, pane.term.cols, pane.term.rows);
  // Settings may ask for new servers to open on their desktop.
  if (!target && Prefs.get().startApp === 'desktop') pane.showApp('desktop');
  pane.focus();
};

// Prefill the last server used. A window opened for dragged-out panes
// shows those instead of the connect dialog.
api.loadSettings().then(async ({ profile, servers }) => {
  lastProfile = profile || null;
  savedServers = servers || [];
  renderMyServers();
  if (api.isMainWindow) { openModal(null); return; }
  const h = await api.windowHandoff();
  if (h && Array.isArray(h.panes) && h.panes.length) adoptAll(h);
  else api.windowClose(); // reloaded: its panes are gone
});
// Panes dragged here from other windows.
api.onPaneAdopt(adoptAll);

// Puts a modal's dialog next to an element: under it, its right edge lined up
// with the element's (or its left edge, when the element is on the left side),
// always fully inside the window. Without an element: centred, as usual.
function placeNear(modal, near) {
  const box = modal.querySelector('.dialog');
  const r = near && near.isConnected ? near.getBoundingClientRect() : null;
  modal.classList.toggle('anchored', !!r);
  if (!r) { box.style.left = box.style.top = ''; return; }
  const b = box.getBoundingClientRect(), pad = 8;
  let left = r.left + r.width / 2 > innerWidth / 2 ? r.right - b.width : r.left;
  let top = r.bottom + 6;
  if (top + b.height > innerHeight - pad) top = r.top - b.height - 6; // no room below: above it
  left = Math.max(pad, Math.min(left, innerWidth - b.width - pad));
  top = Math.max(pad, Math.min(top, innerHeight - b.height - pad));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

// ---------- In-app confirm box (Enter and Esc cancel; confirming must be a click) ----------
// near: an element (the button clicked). The box then opens next to it, not in
// the middle of the window, so the mouse has only a short way to go.
// option: the label of a checkbox (unticked at first). Then the answer is
// false, or { checked } when confirmed.
function confirmBox({ title, text, code, note, ok, cancel = 'Cancel', danger = false, near = null, option = '' }) {
  return new Promise((resolve) => {
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmCode').hidden = !code;
    $('confirmCode').textContent = code || '';
    $('confirmNote').textContent = note || '';
    $('confirmOptWrap').hidden = !option;
    $('confirmOptLabel').textContent = option;
    $('confirmOpt').checked = false;
    $('confirmOk').textContent = ok;
    $('confirmOk').hidden = !ok;
    $('confirmOk').classList.toggle('danger', danger);
    $('confirmCancel').textContent = cancel;
    $('confirmModal').hidden = false;
    placeNear($('confirmModal'), near);
    $('confirmCancel').focus();
    const done = (v) => {
      $('confirmModal').hidden = true;
      $('confirmOk').onclick = $('confirmCancel').onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && document.activeElement !== $('confirmOk'))) {
        e.preventDefault(); e.stopPropagation(); done(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    $('confirmOk').onclick = () => done(option ? { checked: $('confirmOpt').checked } : true);
    $('confirmCancel').onclick = () => done(false);
  });
}

// ---------- In-app text prompt (new folder, rename) ----------
function promptBox({ title, label, value = '', ok = 'OK', selectStem = false, allowEmpty = false }) {
  return new Promise((resolve) => {
    $('promptTitle').textContent = title;
    $('promptLabel').textContent = label;
    $('promptOk').textContent = ok;
    const input = $('promptInput');
    input.value = value;
    $('promptModal').hidden = false;
    input.focus();
    // When renaming a file, select the name without its extension.
    const dot = selectStem ? value.lastIndexOf('.') : -1;
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
    const done = (v) => {
      $('promptModal').hidden = true;
      $('promptForm').onsubmit = $('promptCancel').onclick = null;
      const active = panes.get(activeId);
      if (active) active.focus();
      resolve(v);
    };
    $('promptForm').onsubmit = (e) => { e.preventDefault(); if (input.value.trim() || allowEmpty) done(input.value); };
    $('promptCancel').onclick = () => done(null);
  });
}

// Server key check, asked by the Rust side while a pane connects.
api.onHostKeyPrompt(async (p) => {
  // Every window hears this; only the one connecting that pane answers.
  if (!connecting || connecting.id !== p.id) return;
  if (p.kind === 'changed') {
    await confirmBox({
      title: 'Host key changed',
      text: `The server key for ${p.hostId} has changed. Connection refused.`,
      code: `Saved: ${p.saved}\nNow:   ${p.fingerprint}`,
      note: 'If you reinstalled the server, use "Forget saved key" and connect again.',
      ok: '',
      cancel: 'Close',
    });
    return;
  }
  const trust = await confirmBox({
    title: 'New server',
    text: `First connection to ${p.hostId}. Key fingerprint:`,
    code: p.fingerprint,
    note: 'You can compare it on the server with: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub',
    ok: 'Trust and connect',
  });
  api.answerHostKey(p.id, trust);
});
