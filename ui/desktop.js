'use strict';
/* global MonitorApp, LogsApp, ServersApp, SettingsApp, showMenu, promptBox, fmt, memPctOf, labelOf */
// The Desktop app: a home screen for one pane's server. App icons down the
// left, a dock along the bottom that grows under the mouse, and each app opens
// in its own window that can be moved, resized, maximised and minimised to the
// dock, like a computer desktop.
//
// DesktopApp(pane, host, ctx) fills `host`. ctx lends it the pane's own apps:
//   ctx.slot(app)   the element of Terminal / Files / Docker / Ports
//   ctx.home(el)    puts such an element back in the pane (hidden)
//   ctx.start(app)  the app is on screen: refresh, fit…
//   ctx.stop(app)   the app is out of sight: stop refreshing
//   ctx.focus(app)  give it the keyboard
// It returns { enter, leave, focus, onStats, dispose }: enter/leave when the
// pane switches to or away from the Desktop tab.

// ---------- Preferences (Settings app) ----------
// Kept on this PC. Every window hears a change, even other app windows.
const Prefs = (() => {
  const KEY = 'sc.prefs';
  const defaults = { wallpaper: 'night', magnify: true, fontSize: 14, startApp: 'term', accent: 'blue', snap: true, topbar: true };
  const get = () => {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...defaults }; }
  };
  const tell = () => window.dispatchEvent(new CustomEvent('sc-prefs', { detail: get() }));
  window.addEventListener('storage', (e) => { if (e.key === KEY) tell(); });
  return {
    get,
    set(key, value) {
      const p = get();
      p[key] = value;
      localStorage.setItem(KEY, JSON.stringify(p));
      tell();
    },
  };
})();

// The colour of buttons, links and marks across the whole app (Settings).
const ACCENTS = [
  { id: 'blue', name: 'Blue', color: '#58a6ff' },
  { id: 'purple', name: 'Purple', color: '#a371f7' },
  { id: 'green', name: 'Green', color: '#3fb950' },
  { id: 'orange', name: 'Orange', color: '#f0883e' },
  { id: 'pink', name: 'Pink', color: '#f778ba' },
];
function applyAccent(p) {
  const a = ACCENTS.find((x) => x.id === p.accent) || ACCENTS[0];
  document.documentElement.style.setProperty('--accent', a.color);
}
applyAccent(Prefs.get());
window.addEventListener('sc-prefs', (e) => applyAccent(e.detail));

// Ready-made commands for the Terminal window: clicking one types it (the
// user still presses Enter). The user's own are kept on this PC.
const SNIPPETS_KEY = 'sc.snippets';
const DEFAULT_SNIPPETS = [
  { name: 'Disk space', text: 'df -h' },
  { name: 'Memory', text: 'free -h' },
  { name: 'Busiest programs', text: 'top -o %CPU' },
  { name: 'Who is signed in', text: 'w' },
  { name: 'Services that failed', text: 'systemctl --failed' },
  { name: 'Docker containers', text: 'docker ps' },
];
const Snippets = {
  get() { try { return JSON.parse(localStorage.getItem(SNIPPETS_KEY)) || DEFAULT_SNIPPETS; } catch { return DEFAULT_SNIPPETS; } },
  set(list) { localStorage.setItem(SNIPPETS_KEY, JSON.stringify(list)); window.dispatchEvent(new Event('sc-snippets')); },
};

const WALLPAPERS = [
  { id: 'night', name: 'Night' },
  { id: 'ocean', name: 'Ocean' },
  { id: 'dusk', name: 'Dusk' },
  { id: 'forest', name: 'Forest' },
  { id: 'plain', name: 'Plain' },
];

// ---------- The apps ----------
// own: made by the desktop (Monitor, Logs…); the rest belong to the pane.
// size: the first size of its window, [width, height].
const DESKTOP_APPS = [
  {
    app: 'term', name: 'Terminal', tip: 'Type commands on the server', size: [760, 460],
    art: `<rect x="1" y="1" width="46" height="46" rx="12" fill="#161b22" stroke="#30363d" stroke-width="1.5"/>
      <path d="M11 15l7 6-7 6" fill="none" stroke="#58a6ff" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
      <rect x="21" y="30" width="13" height="4" rx="2" fill="#a371f7"/>`,
  },
  {
    app: 'files', name: 'Files', tip: 'Browse and move files', size: [860, 520],
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-files)"/>
      <path d="M10 15.5c0-1.4 1.1-2.5 2.5-2.5h8l3.5 3.5h11.5c1.4 0 2.5 1.1 2.5 2.5v14.5c0 1.4-1.1 2.5-2.5 2.5h-23c-1.4 0-2.5-1.1-2.5-2.5z" fill="#fff" opacity=".95"/>
      <path d="M10 21h28" stroke="#3b82d6" stroke-width="1.6" opacity=".55"/>`,
  },
  {
    app: 'docker', name: 'Docker', tip: 'See and manage containers', size: [900, 520],
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-docker)"/>
      <g fill="#fff"><rect x="10" y="21" width="6" height="5" rx="1"/><rect x="17" y="21" width="6" height="5" rx="1"/>
      <rect x="24" y="21" width="6" height="5" rx="1"/><rect x="17" y="15" width="6" height="5" rx="1"/>
      <rect x="24" y="15" width="6" height="5" rx="1"/><rect x="31" y="21" width="6" height="5" rx="1"/></g>
      <path d="M8 28h31c1.5 0 2.8-.6 3.5-1.7.6.5 1 1.1 1.1 1.7-1.2 5.6-6.4 9.5-15 9.5C15.5 37.5 10 34 8 28z" fill="#fff"/>`,
  },
  {
    app: 'ports', name: 'Ports', tip: 'See which ports are open', size: [860, 500],
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-ports)"/>
      <rect x="10" y="13" width="28" height="22" rx="4" fill="none" stroke="#fff" stroke-width="3"/>
      <g fill="#fff"><rect x="16" y="19" width="5" height="10" rx="1.5"/><rect x="27" y="19" width="5" height="10" rx="1.5"/></g>`,
  },
  {
    app: 'monitor', name: 'Monitor', tip: 'CPU, memory and GPU over time', size: [720, 500], own: () => MonitorApp,
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-monitor)"/>
      <g fill="#fff"><rect x="12" y="25" width="5" height="11" rx="2.5"/><rect x="19.5" y="18" width="5" height="18" rx="2.5"/>
      <rect x="27" y="12" width="5" height="24" rx="2.5"/><rect x="34.5" y="21" width="5" height="15" rx="2.5"/></g>`,
  },
  {
    app: 'logs', name: 'Logs', tip: 'What the server has been writing down', size: [860, 520], own: () => LogsApp,
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-logs)"/>
      <g fill="#fff"><rect x="12" y="14" width="24" height="4" rx="2"/><rect x="12" y="22" width="18" height="4" rx="2"/>
      <rect x="12" y="30" width="21" height="4" rx="2"/></g>`,
  },
  {
    app: 'servers', name: 'Servers', tip: 'Your saved servers', size: [640, 440], own: () => ServersApp,
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-servers)"/>
      <g fill="#fff"><rect x="11" y="12" width="26" height="7" rx="2.5"/><rect x="11" y="21" width="26" height="7" rx="2.5"/>
      <rect x="11" y="30" width="26" height="7" rx="2.5"/></g>
      <g fill="#e8833a"><circle cx="31.5" cy="15.5" r="1.6"/><circle cx="31.5" cy="24.5" r="1.6"/><circle cx="31.5" cy="33.5" r="1.6"/></g>`,
  },
  {
    app: 'settings', name: 'Settings', tip: 'How this app looks and behaves', size: [560, 470], own: () => SettingsApp,
    art: `<rect width="48" height="48" rx="12" fill="url(#dt-g-settings)"/>
      <path d="M24 11l3 3.2 4.3-.9 1.1 4.2 4.2 1.4-.9 4.3L38 26l-3.3 2.9.9 4.3-4.2 1.3-1.1 4.3-4.3-.9L24 41l-3-3.1-4.3.9-1.1-4.3-4.2-1.3.9-4.3L9 26l3.3-2.8-.9-4.3 4.2-1.4 1.1-4.2 4.3.9z" fill="#fff"/>
      <circle cx="24" cy="26" r="5" fill="#8b92a8"/>`,
  },
];
const appInfo = (app) => DESKTOP_APPS.find((a) => a.app === app);

// Colour fills shared by every icon on the page (defined once, used by id).
function desktopDefs() {
  if (document.getElementById('dt-defs')) return;
  const grad = (id, a, b) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient>`;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.id = 'dt-defs';
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.style.position = 'absolute';
  svg.innerHTML = `<defs>${grad('dt-g-files', '#6cb6ff', '#3b82d6')}${grad('dt-g-docker', '#4fc3f7', '#1d8fd8')}`
    + `${grad('dt-g-ports', '#56d364', '#2ea043')}${grad('dt-g-monitor', '#4cd17a', '#23964a')}`
    + `${grad('dt-g-logs', '#b98cff', '#8957e5')}${grad('dt-g-servers', '#ffab5e', '#e8833a')}${grad('dt-g-settings', '#a5abbd', '#717892')}</defs>`;
  document.body.appendChild(svg);
}

const dtIcon = (a) => `<svg viewBox="0 0 48 48" aria-hidden="true">${a.art}</svg>`;

const DOCK_ROOM = 84; // px at the bottom kept for the dock when a window is maximised
const MIN_W = 340, MIN_H = 220;

function DesktopApp(pane, host, ctx) {
  desktopDefs();
  host.innerHTML = `
    <div class="dt-wall"><span class="dt-blob one"></span><span class="dt-blob two"></span></div>
    <div class="dt-topbar">
      <span class="dot"></span><b class="dt-tb-name"></b>
      <span class="grow"></span>
      <span class="dt-tb-pill cpu" title="CPU in use"><i></i><span>CPU –</span></span>
      <span class="dt-tb-pill mem" title="Memory in use"><i></i><span>RAM –</span></span>
      <span class="dt-tb-clock" title="The time on this PC"></span>
    </div>
    <div class="dt-snap" hidden></div>
    <div class="dt-icons" tabindex="0">${DESKTOP_APPS.map((a) => `
      <button class="dt-icon" data-app="${a.app}" title="${a.tip}">${dtIcon(a)}<span>${a.name}</span></button>`).join('')}
    </div>
    <div class="dt-windows"></div>
    <div class="dt-dock-wrap"><div class="dt-dock">
      <button class="dt-dock-item home" data-app="desktop"><span class="dt-tile">
        <svg viewBox="0 0 48 48" aria-hidden="true"><g fill="#58a6ff"><rect x="9" y="9" width="13" height="13" rx="3"/><rect x="26" y="9" width="13" height="13" rx="3"/>
        <rect x="9" y="26" width="13" height="13" rx="3"/><rect x="26" y="26" width="13" height="13" rx="3"/></g></svg></span>
        <span class="dt-tip">Show desktop</span></button>
      <span class="dt-sep"></span>
      ${DESKTOP_APPS.map((a) => `
      <button class="dt-dock-item" data-app="${a.app}"><span class="dt-tile">${dtIcon(a)}</span>
        <span class="dt-tip">${a.name}</span><span class="dt-run"></span></button>`).join('')}
    </div></div>`;
  const q = (s) => host.querySelector(s);
  const icons = q('.dt-icons');
  const layer = q('.dt-windows');
  const dock = q('.dt-dock');
  const items = [...dock.querySelectorAll('.dt-dock-item')];
  const dockItem = (app) => items.find((i) => i.dataset.app === app);
  const snapBox = q('.dt-snap');

  const wins = new Map(); // app -> window
  let active = false; // the Desktop tab is on screen
  let top = 0; // the highest z-index used
  let focused = null; // the window in front
  let peeked = []; // windows hidden by "Show desktop", to bring back

  // ---------- Look ----------
  function applyPrefs(p) {
    for (const w of WALLPAPERS) host.classList.toggle(`wall-${w.id}`, p.wallpaper === w.id);
    dock.classList.toggle('still', !p.magnify);
    host.classList.toggle('with-topbar', !!p.topbar);
    if (active) for (const w of wins.values()) place(w);
  }
  applyPrefs(Prefs.get());
  const onPrefs = (e) => applyPrefs(e.detail);
  window.addEventListener('sc-prefs', onPrefs);

  // ---------- Windows ----------
  const area = () => ({ w: host.clientWidth, h: host.clientHeight });
  const TOPBAR = 30;
  const topRoom = () => (Prefs.get().topbar ? TOPBAR : 0); // px under the top bar

  function firstRect(info) {
    const { w, h } = area();
    try {
      const saved = JSON.parse(localStorage.getItem(`sc.win.${info.app}`) || 'null');
      if (saved && saved.w && saved.h) return saved;
    } catch { /* none */ }
    const n = wins.size;
    const ww = Math.min(info.size[0], w - 140), hh = Math.min(info.size[1], h - DOCK_ROOM - 40);
    return { x: Math.max(120, (w - ww) / 2 + n * 26 - 40), y: Math.max(12 + topRoom(), (h - DOCK_ROOM - hh) / 2 + n * 26 - 30), w: ww, h: hh };
  }

  // Keeps a window inside the desktop: its title bar can always be grabbed.
  function place(win) {
    const { w, h } = area();
    const r = win.rect;
    const t = topRoom();
    const full = Math.max(MIN_H, h - DOCK_ROOM - t);
    if (win.max) {
      Object.assign(win.el.style, { left: '0px', top: `${t}px`, width: `${w}px`, height: `${full}px` });
      return;
    }
    // Snapped to one half of the desktop.
    if (win.snap) {
      const half = Math.floor(w / 2);
      Object.assign(win.el.style, { left: `${win.snap === 'left' ? 0 : w - half}px`, top: `${t}px`, width: `${half}px`, height: `${full}px` });
      return;
    }
    if (w && h) {
      r.w = Math.max(MIN_W, Math.min(r.w, w));
      r.h = Math.max(MIN_H, Math.min(r.h, h - 8 - t));
      r.x = Math.min(Math.max(r.x, 100 - r.w), w - 100);
      r.y = Math.min(Math.max(r.y, t), h - 36);
    }
    Object.assign(win.el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
  }

  const keep = (win) => localStorage.setItem(`sc.win.${win.app}`, JSON.stringify(win.rect));

  const shown = (win) => active && win.state === 'open';

  // The app inside starts or stops with what is on screen.
  function wake(win) {
    if (!shown(win)) return;
    if (win.own) win.own.show(); else ctx.start(win.app);
  }
  function sleep(win) {
    if (win.own) win.own.hide(); else ctx.stop(win.app);
  }

  // Puts the pane's own app (Terminal, Files…) inside its window.
  function adopt(win) {
    if (win.own) return;
    const el = ctx.slot(win.app);
    if (el.parentNode !== win.body) win.body.appendChild(el);
    el.hidden = false;
  }

  function raise(win) {
    if (focused !== win) {
      focused = win;
      win.el.style.zIndex = ++top;
      for (const w of wins.values()) w.el.classList.toggle('focused', w === win);
    }
  }

  function focusContent(win) {
    if (!shown(win)) return;
    if (win.own) { if (win.own.focus) win.own.focus(); } else ctx.focus(win.app);
  }

  function open(app) {
    const info = appInfo(app);
    if (!info) return;
    peeked = [];
    let win = wins.get(app);
    if (!win) win = make(info);
    else if (win.state === 'min') { restore(win); return; }
    raise(win);
    focusContent(win);
  }

  function make(info) {
    const el = document.createElement('div');
    el.className = 'dt-win opening';
    el.dataset.app = info.app;
    el.innerHTML = `
      <div class="dt-win-bar">
        <span class="dt-lights">
          <button class="dt-light close" title="Close"></button>
          <button class="dt-light min" title="Minimise to the dock"></button>
          <button class="dt-light max" title="Fill the desktop"></button>
        </span>
        <span class="dt-win-title"><svg viewBox="0 0 48 48" aria-hidden="true">${info.art}</svg></span>
      </div>
      <div class="dt-win-body"></div>
      <span class="dt-rs" data-edge="l"></span><span class="dt-rs" data-edge="r"></span><span class="dt-rs" data-edge="b"></span>
      <span class="dt-rs" data-edge="lb"></span><span class="dt-rs" data-edge="rb"></span>`;
    el.querySelector('.dt-win-title').append(document.createTextNode(info.name));
    const win = { app: info.app, el, body: el.querySelector('.dt-win-body'), state: 'open', max: false, rect: firstRect(info), own: null };
    wins.set(info.app, win);
    layer.appendChild(el);
    place(win);
    if (info.own) {
      const box = document.createElement('div');
      box.className = `dt-app dt-app-${info.app}`;
      win.body.appendChild(box);
      win.own = info.own()(pane, box);
    } else {
      if (info.app === 'term') win.body.appendChild(termBar());
      adopt(win);
    }
    hook(win);
    requestAnimationFrame(() => el.classList.remove('opening'));
    dockItem(info.app).classList.add('running');
    wake(win);
    return win;
  }

  function close(win) {
    sleep(win);
    if (win.own) { if (win.own.dispose) win.own.dispose(); } else ctx.home(ctx.slot(win.app));
    win.el.remove();
    wins.delete(win.app);
    dockItem(win.app).classList.remove('running', 'min');
    if (focused === win) {
      focused = null;
      const next = [...wins.values()].filter((w) => w.state === 'open').sort((a, b) => b.el.style.zIndex - a.el.style.zIndex)[0];
      if (next) { raise(next); focusContent(next); } else icons.focus();
    }
  }

  // The window flies into its dock icon, and back out of it.
  function toDock(win) {
    const d = dockItem(win.app).getBoundingClientRect();
    const r = win.el.getBoundingClientRect();
    const dx = d.left + d.width / 2 - (r.left + r.width / 2);
    const dy = d.top + d.height / 2 - (r.top + r.height / 2);
    return `translate(${dx}px, ${dy}px) scale(${Math.max(0.05, d.width / r.width)})`;
  }

  function minimise(win) {
    if (win.state !== 'open') return;
    win.state = 'min';
    sleep(win);
    dockItem(win.app).classList.add('min');
    win.el.classList.add('flying');
    win.el.style.transform = toDock(win);
    win.el.style.opacity = '0';
    const done = () => { if (win.state === 'min') win.el.hidden = true; win.el.classList.remove('flying'); };
    win.el.addEventListener('transitionend', done, { once: true });
    setTimeout(done, 400); // also when no transition ran (hidden tab)
    if (focused === win) {
      focused = null;
      for (const w of wins.values()) w.el.classList.remove('focused');
      icons.focus();
    }
  }

  function restore(win) {
    if (win.state === 'open') return;
    win.state = 'open';
    dockItem(win.app).classList.remove('min');
    win.el.hidden = false;
    win.el.style.transform = toDock(win);
    win.el.style.opacity = '0';
    void win.el.offsetWidth; // start from the dock
    win.el.classList.add('flying');
    win.el.style.transform = '';
    win.el.style.opacity = '';
    const done = () => win.el.classList.remove('flying');
    win.el.addEventListener('transitionend', done, { once: true });
    setTimeout(done, 400);
    raise(win);
    wake(win);
    focusContent(win);
  }

  function toggleMax(win) {
    win.max = !win.max;
    win.snap = null;
    win.el.classList.toggle('maxed', win.max);
    win.el.classList.remove('snapped');
    place(win);
  }
  function snapTo(win, side) {
    win.max = side === 'max';
    win.snap = side === 'left' || side === 'right' ? side : null;
    win.el.classList.toggle('maxed', win.max);
    win.el.classList.toggle('snapped', !!win.snap);
    place(win);
  }
  // Where a window would snap with the mouse here (near an edge), or null.
  function snapSide(ev) {
    if (!Prefs.get().snap) return null;
    const r = host.getBoundingClientRect();
    const x = ev.clientX - r.left, y = ev.clientY - r.top;
    if (y <= topRoom() + 4) return 'max';
    if (x <= 6) return 'left';
    if (x >= r.width - 6) return 'right';
    return null;
  }
  function showSnap(side) {
    snapBox.hidden = !side;
    if (!side) return;
    const { w, h } = area();
    const t = topRoom(), full = h - DOCK_ROOM - t, half = Math.floor(w / 2);
    Object.assign(snapBox.style, {
      left: `${side === 'right' ? w - half : 0}px`, top: `${t}px`,
      width: `${side === 'max' ? w : half}px`, height: `${full}px`,
    });
  }

  // Title bar: drag to move, double-click to fill. Edges: drag to resize.
  function hook(win) {
    const { el } = win;
    el.addEventListener('pointerdown', () => raise(win), true);
    el.querySelector('.close').onclick = (e) => { e.stopPropagation(); close(win); };
    el.querySelector('.min').onclick = (e) => { e.stopPropagation(); minimise(win); };
    el.querySelector('.max').onclick = (e) => { e.stopPropagation(); toggleMax(win); };
    const bar = el.querySelector('.dt-win-bar');
    bar.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: win.max ? 'Restore size' : 'Fill the desktop', run: () => toggleMax(win) },
        { label: 'Left half', run: () => snapTo(win, 'left') },
        { label: 'Right half', run: () => snapTo(win, 'right') },
        null,
        { label: 'Minimise', run: () => minimise(win) },
        { label: 'Close', danger: true, run: () => close(win) },
      ]);
    });
    bar.addEventListener('dblclick', (e) => { if (!e.target.closest('.dt-light')) toggleMax(win); });
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.dt-light')) return;
      e.preventDefault();
      const start = { x: e.clientX, y: e.clientY, rx: win.rect.x, ry: win.rect.y };
      let moved = false;
      let side = null; // the edge it would snap to
      track(bar, e, (ev) => {
        if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
        if (!moved) {
          moved = true;
          el.classList.add('moving');
          if (win.max || win.snap) {
            // A filled or snapped window comes loose under the mouse, at its own size.
            const fx = (start.x - el.getBoundingClientRect().left) / el.offsetWidth;
            win.max = false;
            win.snap = null;
            el.classList.remove('maxed', 'snapped');
            start.rx = start.x - host.getBoundingClientRect().left - fx * win.rect.w;
            start.ry = topRoom();
          }
        }
        win.rect.x = start.rx + ev.clientX - start.x;
        win.rect.y = start.ry + ev.clientY - start.y;
        place(win);
        side = snapSide(ev);
        showSnap(side);
      }, () => {
        el.classList.remove('moving');
        showSnap(null);
        if (moved) keep(win);
        if (moved && side) snapTo(win, side);
      });
    });
    for (const h of el.querySelectorAll('.dt-rs')) {
      h.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (win.max) toggleMax(win);
        if (win.snap) {
          // Resizing a snapped window keeps the size it has on screen.
          const b = win.el.getBoundingClientRect(), hr = host.getBoundingClientRect();
          Object.assign(win.rect, { x: b.left - hr.left, y: b.top - hr.top, w: b.width, h: b.height });
          win.snap = null;
          win.el.classList.remove('snapped');
        }
        const edge = h.dataset.edge;
        const s = { ...win.rect }; // where the window was
        const px = e.clientX, py = e.clientY; // where the mouse was
        el.classList.add('moving');
        track(h, e, (ev) => {
          const dx = ev.clientX - px, dy = ev.clientY - py;
          if (edge.includes('r')) win.rect.w = Math.max(MIN_W, s.w + dx);
          if (edge.includes('l')) {
            const w = Math.max(MIN_W, s.w - dx);
            win.rect.x = s.x + s.w - w;
            win.rect.w = w;
          }
          if (edge.includes('b')) win.rect.h = Math.max(MIN_H, s.h + dy);
          place(win);
        }, () => { el.classList.remove('moving'); keep(win); });
      });
    }
  }

  // Follows one press of the mouse until it is let go, wherever it goes.
  function track(target, down, move, end) {
    const id = down.pointerId;
    try { target.setPointerCapture(id); } catch { /* gone */ }
    const onMove = (ev) => { if (ev.pointerId !== id) return; if (ev.buttons === 0) { stop(); return; } move(ev); };
    const stop = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      try { target.releasePointerCapture(id); } catch { /* gone */ }
      end();
    };
    const onUp = (ev) => { if (ev.pointerId === id) stop(); };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  }

  // Belt and braces: the desktop itself never scrolls sideways.
  host.addEventListener('scroll', () => { if (host.scrollLeft || host.scrollTop) { host.scrollLeft = 0; host.scrollTop = 0; } });
  layer.addEventListener('scroll', () => { if (layer.scrollLeft || layer.scrollTop) { layer.scrollLeft = 0; layer.scrollTop = 0; } });

  // The desktop changed size: windows stay reachable.
  new ResizeObserver(() => { if (active) for (const w of wins.values()) place(w); }).observe(host);

  // ---------- Terminal window: ready-made commands and text size ----------
  function termBar() {
    const bar = document.createElement('div');
    bar.className = 'dt-snips';
    const draw = () => {
      bar.innerHTML = `<span class="dt-snips-list"></span>
        <button class="dt-snip add" title="Save a command of your own">+</button>
        <span class="dt-snips-sep"></span>
        <button class="dt-snip size" data-d="-1" title="Smaller text">A−</button>
        <button class="dt-snip size" data-d="1" title="Larger text">A+</button>`;
      const list = bar.querySelector('.dt-snips-list');
      Snippets.get().forEach((sn, i) => {
        const b = document.createElement('button');
        b.className = 'dt-snip';
        b.dataset.i = i;
        b.textContent = sn.name;
        b.title = `${sn.text}\nClick to type it, then press Enter to run it. Right-click to remove.`;
        list.appendChild(b);
      });
    };
    draw();
    window.addEventListener('sc-snippets', draw);
    bar.addEventListener('click', async (e) => {
      const b = e.target.closest('.dt-snip');
      if (!b) return;
      if (b.classList.contains('size')) {
        const sizes = [11, 12, 13, 14, 15, 16, 18, 20];
        const at = sizes.indexOf(Prefs.get().fontSize);
        const next = sizes[Math.min(sizes.length - 1, Math.max(0, (at < 0 ? 3 : at) + Number(b.dataset.d)))];
        Prefs.set('fontSize', next);
        ctx.focus('term');
        return;
      }
      if (b.classList.contains('add')) {
        const text = await promptBox({ title: 'Save a command', label: 'The command, as you would type it', value: '' });
        if (!text || !text.trim()) return;
        const name = await promptBox({ title: 'Save a command', label: 'A short name for the button', value: text.trim().split(/\s+/).slice(0, 2).join(' ') });
        if (!name || !name.trim()) return;
        Snippets.set([...Snippets.get(), { name: name.trim().slice(0, 30), text: text.trim() }]);
        return;
      }
      const sn = Snippets.get()[Number(b.dataset.i)];
      if (sn) ctx.type(sn.text);
    });
    bar.addEventListener('contextmenu', (e) => {
      const b = e.target.closest('.dt-snip[data-i]');
      if (!b) return;
      e.preventDefault();
      const i = Number(b.dataset.i);
      showMenu(e.clientX, e.clientY, [
        { label: 'Type it', run: () => ctx.type(Snippets.get()[i].text) },
        { label: 'Remove', danger: true, run: () => Snippets.set(Snippets.get().filter((_, k) => k !== i)) },
        null,
        { label: 'Bring back the starting set', run: () => Snippets.set(DEFAULT_SNIPPETS) },
      ]);
    });
    return bar;
  }

  // ---------- Top bar: the server, its load, the time ----------
  function renderTop() {
    const s = pane.connected ? pane.stats : null;
    q('.dt-topbar .dot').className = `dot ${pane.connected ? 'ok' : ''}`;
    q('.dt-tb-name').textContent = labelOf(pane.profile);
    const pill = (cls, label, v) => {
      const p = q(`.dt-tb-pill.${cls}`);
      p.querySelector('span').textContent = `${label} ${v == null ? '–' : fmt.pct(v)}`;
      p.querySelector('i').style.width = `${v == null ? 0 : Math.min(100, v)}%`;
      p.classList.toggle('hot', v != null && v >= 85);
    };
    pill('cpu', 'CPU', s && s.cpu);
    pill('mem', 'RAM', s && memPctOf(s));
  }
  function clock() {
    const d = new Date();
    q('.dt-tb-clock').textContent = d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  let clockTimer = 0;

  // ---------- Right click on the wallpaper ----------
  function arrange() {
    const list = [...wins.values()].filter((w) => w.state === 'open');
    const { w, h } = area();
    list.forEach((win, i) => {
      win.max = false; win.snap = null;
      win.el.classList.remove('maxed', 'snapped');
      win.rect.w = Math.min(win.rect.w, w - 240);
      win.rect.h = Math.min(win.rect.h, h - DOCK_ROOM - topRoom() - 60);
      win.rect.x = 120 + i * 32;
      win.rect.y = topRoom() + 14 + i * 32;
      place(win);
      raise(win);
      keep(win);
    });
  }
  host.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.dt-win, .dt-dock, .dt-icon')) return;
    e.preventDefault();
    const any = wins.size > 0;
    showMenu(e.clientX, e.clientY, [
      { label: 'Tidy up windows', hidden: !any, run: arrange },
      { label: 'Minimise all', hidden: !any, run: () => { for (const w of wins.values()) minimise(w); } },
      { label: 'Close all windows', hidden: !any, danger: true, run: () => { for (const w of [...wins.values()]) close(w); } },
      any ? null : { hidden: true },
      { label: 'Change wallpaper…', run: () => open('settings') },
    ]);
  });

  // ---------- Icons ----------
  // Click selects, double-click (or Enter) opens, like a computer desktop.
  const select = (b) => {
    for (const i of icons.querySelectorAll('.dt-icon')) i.classList.toggle('selected', i === b);
  };
  icons.addEventListener('click', (e) => {
    const b = e.target.closest('.dt-icon');
    select(b);
    if (b) b.focus();
  });
  icons.addEventListener('dblclick', (e) => {
    const b = e.target.closest('.dt-icon');
    if (b) open(b.dataset.app);
  });
  icons.addEventListener('keydown', (e) => {
    const list = [...icons.querySelectorAll('.dt-icon')];
    const at = list.findIndex((i) => i.classList.contains('selected'));
    if (e.key === 'Enter' && at >= 0) { e.preventDefault(); open(list[at].dataset.app); return; }
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = list[Math.min(list.length - 1, Math.max(0, at < 0 ? 0 : at + step))];
    select(next);
    next.focus();
  });
  // A click on the empty wallpaper clears the selection.
  host.addEventListener('mousedown', (e) => {
    if (e.target.closest('.dt-icon, .dt-dock, .dt-win')) return;
    select(null);
    if (focused) { focused = null; for (const w of wins.values()) w.el.classList.remove('focused'); }
  });

  // ---------- Dock ----------
  // One click: opens the app, brings it back from the dock, or to the front.
  // The first button hides every window to show the desktop, and back.
  dock.addEventListener('click', (e) => {
    const b = e.target.closest('.dt-dock-item');
    if (!b) return;
    if (b.dataset.app !== 'desktop') { open(b.dataset.app); return; }
    const up = [...wins.values()].filter((w) => w.state === 'open');
    if (up.length) { peeked = up; for (const w of up) minimise(w); return; }
    const back = peeked.filter((w) => wins.get(w.app) === w);
    peeked = [];
    for (const w of back) restore(w);
  });
  // Icons near the mouse grow, the closest the most, following the mouse at
  // once (no easing while it moves, so nothing trails behind). Distances are
  // measured on the dock at rest, so growing icons do not push the numbers
  // around; positions are read once, never between writes; at most one update
  // per screen frame.
  const REACH = 130; // px from the mouse at which an icon stops growing
  const GROW = 0.55; // extra size of the icon right under the mouse
  let rest = null; // { width, centers }: the dock at rest, relative to its left edge
  let mouseX = null;
  let frame = 0;
  const measure = () => {
    if (items.some((it) => it.style.getPropertyValue('--s'))) return null; // not at rest
    const d = dock.getBoundingClientRect();
    if (!d.width) return null;
    return { width: d.width, centers: items.map((it) => { const r = it.getBoundingClientRect(); return r.left + r.width / 2 - d.left; }) };
  };
  const grow = () => {
    frame = 0;
    if (mouseX == null || !rest) return;
    const d = dock.getBoundingClientRect(); // the only read: the dock stays centred
    const left = d.left + d.width / 2 - rest.width / 2;
    items.forEach((it, i) => {
      const dist = Math.abs(mouseX - (left + rest.centers[i]));
      // A smooth bump: full size under the mouse, easing to nothing at REACH.
      const k = dist >= REACH ? 0 : (1 + Math.cos(Math.PI * dist / REACH)) / 2;
      it.style.setProperty('--s', (1 + GROW * k).toFixed(3));
    });
  };
  dock.addEventListener('mouseenter', () => {
    if (dock.classList.contains('still')) return;
    if (!rest) rest = measure();
    dock.classList.add('live');
  });
  dock.addEventListener('mousemove', (e) => {
    if (dock.classList.contains('still')) return;
    if (!rest) { rest = measure(); if (!rest) return; }
    dock.classList.add('live');
    mouseX = e.clientX;
    if (!frame) frame = requestAnimationFrame(grow);
  });
  dock.addEventListener('mouseleave', () => {
    mouseX = null;
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    dock.classList.remove('live'); // eases back down
    for (const it of items) it.style.removeProperty('--s');
  });
  // The window changed size: measure the resting dock again next time.
  window.addEventListener('resize', () => { if (mouseX == null) rest = null; });

  // ---------- Life ----------
  return {
    enter() {
      active = true;
      renderTop();
      clock();
      clearInterval(clockTimer);
      clockTimer = setInterval(clock, 15000);
      for (const w of wins.values()) { adopt(w); place(w); wake(w); }
      if (!focused) icons.focus();
    },
    leave() {
      active = false;
      clearInterval(clockTimer);
      for (const w of wins.values()) {
        sleep(w);
        if (!w.own) ctx.home(ctx.slot(w.app));
      }
    },
    focus() {
      if (focused && focused.state === 'open') focusContent(focused); else icons.focus();
    },
    onStats() {
      if (active) renderTop();
      for (const w of wins.values()) if (w.own && w.own.onStats && shown(w)) w.own.onStats();
    },
    dispose() {
      clearInterval(clockTimer);
      for (const w of wins.values()) { sleep(w); if (w.own && w.own.dispose) w.own.dispose(); }
      window.removeEventListener('sc-prefs', onPrefs);
    },
    open, // for tests and the Servers app
    wins,
  };
}
