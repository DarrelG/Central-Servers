'use strict';
/* global api, fmt, confirmBox, promptBox, showMenu, Sorter, sortHeader, textOrder */
// The Files app: a file explorer for one pane's server, over SFTP, with
// instant search in the file index kept on this PC.
// FilesApp(pane, host) fills `host` and returns its controls (see the end).

const ICON = {
  up: '<svg viewBox="0 0 16 16"><path d="M8 3l-5 5h3v5h4V8h3z"/></svg>',
  home: '<svg viewBox="0 0 16 16"><path d="M8 2L1.5 7.5H3.5V14h3.5v-4h2v4h3.5V7.5h2z"/></svg>',
  refresh: '<svg viewBox="0 0 16 16"><path d="M13.6 6A6 6 0 1 0 14 9h-2a4 4 0 1 1-.9-3.1L9 8h5V3z"/></svg>',
  terminal: '<svg viewBox="0 0 16 16"><path d="M2 3h12v10H2zM3.5 5.5L6 8l-2.5 2.5M7.5 11h4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  folderPlus: '<svg viewBox="0 0 16 16"><path d="M1.5 3.5h5l1.5 1.5h6.5v8.5h-13z" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 7v5M5.5 9.5h5" stroke="currentColor" stroke-width="1.4"/></svg>',
  upload: '<svg viewBox="0 0 16 16"><path d="M8 1.5l4 4H9.5v5h-3v-5H4zM2 12h12v2.5H2z"/></svg>',
  download: '<svg viewBox="0 0 16 16"><path d="M6.5 1.5h3v5H12l-4 4-4-4h2.5zM2 12h12v2.5H2z"/></svg>',
  copy: '<svg viewBox="0 0 16 16"><path d="M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
  rename: '<svg viewBox="0 0 16 16"><path d="M11 2l3 3-8 8H3v-3z" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  trash: '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6 4.5V2.5h4v2M4.5 4.5l.7 9h5.6l.7-9" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  folder: '<svg viewBox="0 0 16 16" class="ico-folder"><path d="M1 3h5l1.5 1.5H15V13H1z"/></svg>',
  eye: '<svg viewBox="0 0 16 16"><path d="M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="2"/></svg>',
  tree: '<svg viewBox="0 0 16 16"><path d="M2 2.5h4v3H2zM6 4h2.5v7.5H10M8.5 7.5H10" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10 6h4v3h-4zM10 10h4v3h-4z"/></svg>',
  pin: '<svg viewBox="0 0 16 16" class="ico-pin"><path d="M9.8 1.5l4.7 4.7-1.6.4-2.6 2.6.2 3.3-1.4 1.4-2.9-2.9-3.6 3.6-.6-.6 3.6-3.6-2.9-2.9L4.1 6l3.3.2L10 3.6z"/></svg>',
  chev: '<svg viewBox="0 0 16 16" class="chev"><path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  server: '<svg viewBox="0 0 16 16" class="ico-root"><path d="M2 2.5h12v4H2zM2 9.5h12v4H2z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="11.5" cy="4.5" r=".9"/><circle cx="11.5" cy="11.5" r=".9"/></svg>',
  file: '<svg viewBox="0 0 16 16" class="ico-file"><path d="M3 1h6.5L13 4.5V15H3z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M9.5 1v3.5H13" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
};

// A colour and a letter for each kind of file, so a folder reads at a glance.
const FILE_KINDS = [
  ['code', '#58a6ff', /\.(js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cc|cpp|hpp|cs|php|swift|lua|pl|r|scala|vue|svelte)$/i],
  ['web', '#f0883e', /\.(html?|css|scss|sass|less)$/i],
  ['conf', '#a371f7', /(\.(json|ya?ml|toml|ini|conf|cfg|env|xml|properties|service|timer)|^dockerfile|^makefile|^\.[a-z0-9_.-]+rc)$/i],
  ['script', '#3fb950', /\.(sh|bash|zsh|fish|ps1|bat|cmd)$/i],
  ['text', '#8b949e', /\.(txt|md|rst|log|csv|tsv|out|err)$/i],
  ['image', '#db61a2', /\.(png|jpe?g|gif|svg|webp|ico|bmp|tiff?|avif)$/i],
  ['archive', '#d29922', /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst|deb|rpm|jar|war|iso|img)$/i],
  ['data', '#39c5cf', /\.(sql|db|sqlite3?|dump|bak|parquet|pem|crt|key|pub|p12)$/i],
  ['media', '#f85149', /\.(mp3|wav|flac|ogg|mp4|mkv|mov|avi|webm|pdf)$/i],
];
function fileIcon(name) {
  const k = FILE_KINDS.find(([, , re]) => re.test(name));
  if (!k) return ICON.file;
  return `<svg viewBox="0 0 16 16" class="ico-file ico-${k[0]}"><path d="M3 1h6.5L13 4.5V15H3z" fill="${k[1]}" fill-opacity=".18" stroke="${k[1]}" stroke-width="1.2"/><path d="M9.5 1v3.5H13" fill="none" stroke="${k[1]}" stroke-width="1.2"/></svg>`;
}

const fxJoin = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);
const fxParent = (p) => p.replace(/\/[^/]+\/?$/, '') || '/';
const fxBase = (p) => p.split('/').pop() || '/';
const shQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const fxNum = new Intl.NumberFormat();

function fxDate(sec) {
  if (sec == null || !sec) return '';
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// What each column sorts by. Folders have no size of their own.
const SORT_BY = {
  name: (e) => e.base ?? e.name,
  folder: (e) => fxParent(e.path),
  size: (e) => (e.kind === 'dir' ? null : e.size),
  mtime: (e) => e.mtime || null,
  perms: (e) => e.perms,
};
const foldersFirst = (e) => (e.kind === 'dir' ? 0 : 1);

// Puts `text` into `el`, with every search word marked.
function highlight(el, text, words) {
  const lower = text.toLowerCase();
  const marks = [];
  for (const w of words) {
    for (let i = lower.indexOf(w); w && i >= 0; i = lower.indexOf(w, i + w.length)) marks.push([i, i + w.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  let at = 0;
  for (const [s, e] of marks) {
    if (s < at) continue;
    el.append(text.slice(at, s));
    const m = document.createElement('mark');
    m.textContent = text.slice(s, e);
    el.append(m);
    at = e;
  }
  el.append(text.slice(at));
}

// ---------- Folder tree ----------
// The folders of the server as a tree beside the file list, like a computer's
// file explorer. A folder is read only when it is opened in the tree (or shown
// in the list, which teaches the tree its subfolders for free).
// o: { list(path), go(path), move(dest), dragging(), showHidden(), canDrop(dest), pins(), pin(path) }
function FolderTree(el, o) {
  const kids = new Map(); // path -> names of its subfolders, or 'err'
  const open = new Set(); // folders shown opened
  const loading = new Set();
  let home = null;
  let current = '';
  let focus = null; // the row the keyboard is on
  let shown = []; // paths of the rows on screen, top to bottom

  const roots = () => (home && home !== '/'
    ? [{ path: home, label: 'Home', icon: ICON.home }, { path: '/', label: 'Server ( / )', icon: ICON.server }]
    : [{ path: '/', label: 'Server ( / )', icon: ICON.server }]);
  const rootOf = (path) => (home && home !== '/' && (path === home || path.startsWith(`${home}/`)) ? home : '/');
  // The folders from a root down to (not including) a path.
  function chain(root, path) {
    const out = [root];
    let at = root;
    const rest = path.slice(root === '/' ? 1 : root.length + 1);
    if (path === root || !rest) return out.slice(0, path === root ? 0 : 1);
    const parts = rest.split('/').filter(Boolean);
    for (const part of parts.slice(0, -1)) { at = fxJoin(at, part); out.push(at); }
    return out;
  }

  function learn(path, entries) {
    kids.set(path, entries.filter((e) => e.kind === 'dir').map((e) => e.name).sort(textOrder));
  }
  let drawing = 0;
  const redraw = () => { if (!drawing) drawing = requestAnimationFrame(() => { drawing = 0; render(); }); };
  async function fetch(path) {
    if (kids.has(path) || loading.has(path)) return;
    loading.add(path);
    redraw();
    try {
      const r = await o.list(path);
      learn(path, r.entries);
    } catch {
      kids.set(path, 'err');
    }
    loading.delete(path);
    redraw();
  }
  function toggle(path) {
    if (open.has(path)) open.delete(path); else { open.add(path); fetch(path); }
    render();
  }

  const visibleKids = (path) => {
    const k = kids.get(path);
    if (!Array.isArray(k)) return k;
    return o.showHidden() ? k : k.filter((n) => !n.startsWith('.'));
  };

  function row(path, label, depth, icon) {
    const k = visibleKids(path);
    const leaf = Array.isArray(k) && !k.length;
    const r = document.createElement('div');
    r.className = 'fx-tn';
    r.dataset.path = path;
    r.style.paddingLeft = `${6 + depth * 14}px`;
    r.title = path;
    r.classList.toggle('root', depth === 0);
    r.classList.toggle('open', open.has(path) && !leaf);
    r.classList.toggle('current', path === current);
    r.classList.toggle('focus', path === focus);
    r.innerHTML = `<span class="tw">${leaf ? '' : ICON.chev}</span>${icon || ICON.folder}<span class="lbl"></span>`;
    r.querySelector('.lbl').textContent = label;
    return r;
  }
  function note(text, depth) {
    const r = document.createElement('div');
    r.className = 'fx-tn note';
    r.style.paddingLeft = `${20 + depth * 14}px`;
    r.textContent = text;
    return r;
  }
  function render() {
    const frag = document.createDocumentFragment();
    shown = [];
    // Pinned folders first: one click away, whatever is open below.
    const pins = o.pins();
    if (pins.length) {
      const h = document.createElement('div');
      h.className = 'fx-tn-head';
      h.textContent = 'Pinned';
      frag.appendChild(h);
      for (const p of pins) {
        const r = row(p, fxBase(p) || '/', 0, ICON.pin);
        r.classList.add('pinned');
        r.classList.remove('root', 'open');
        r.querySelector('.tw').innerHTML = '';
        frag.appendChild(r);
      }
      const h2 = document.createElement('div');
      h2.className = 'fx-tn-head';
      h2.textContent = 'Folders';
      frag.appendChild(h2);
    }
    const walk = (path, label, depth, icon) => {
      frag.appendChild(row(path, label, depth, icon));
      shown.push(path);
      if (!open.has(path)) return;
      const k = visibleKids(path);
      if (k === 'err') frag.appendChild(note('Cannot open', depth + 1));
      else if (!k) { frag.appendChild(note('Loading…', depth + 1)); fetch(path); } else for (const n of k) walk(fxJoin(path, n), n, depth + 1);
    };
    for (const r of roots()) walk(r.path, r.label, 0, r.icon);
    const top = el.scrollTop;
    el.textContent = '';
    el.appendChild(frag);
    el.scrollTop = top;
  }
  const rowOf = (path) => [...el.children].find((r) => r.dataset.path === path && !r.classList.contains('note') && !r.classList.contains('pinned'));

  // Shows a folder in the tree: it and its parents opened (like Windows
  // Explorer), its row marked and in view.
  function reveal(path) {
    current = path;
    focus = path;
    for (const p of [...chain(rootOf(path), path), path]) { open.add(p); fetch(p); }
    render();
    const r = rowOf(path);
    if (r) r.scrollIntoView({ block: 'nearest' });
  }

  el.addEventListener('click', (ev) => {
    const r = ev.target.closest('.fx-tn');
    if (!r || r.classList.contains('note')) return;
    const path = r.dataset.path;
    focus = path;
    if (ev.target.closest('.tw') && !r.classList.contains('pinned')) { toggle(path); return; }
    o.go(path);
  });
  // Right click: pin a folder to the top of the tree, or take it off.
  el.addEventListener('contextmenu', (ev) => {
    const r = ev.target.closest('.fx-tn');
    if (!r || r.classList.contains('note')) return;
    ev.preventDefault();
    const path = r.dataset.path;
    const pinned = o.pins().includes(path);
    showMenu(ev.clientX, ev.clientY, [
      { label: 'Open', run: () => o.go(path) },
      { label: pinned ? 'Unpin' : 'Pin to the top', run: () => { o.pin(path); render(); } },
    ]);
  });
  el.addEventListener('dblclick', (ev) => {
    const r = ev.target.closest('.fx-tn');
    if (r && !r.classList.contains('note') && !r.classList.contains('pinned') && !ev.target.closest('.tw')) toggle(r.dataset.path);
  });
  el.addEventListener('keydown', (ev) => {
    const k = ev.key;
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Home', 'End'].includes(k)) return;
    ev.preventDefault();
    ev.stopPropagation();
    let i = shown.indexOf(focus);
    if (i < 0) i = Math.max(0, shown.indexOf(current));
    const path = shown[i];
    if (k === 'ArrowDown') focus = shown[Math.min(shown.length - 1, i + 1)];
    else if (k === 'ArrowUp') focus = shown[Math.max(0, i - 1)];
    else if (k === 'Home') focus = shown[0];
    else if (k === 'End') focus = shown[shown.length - 1];
    else if (k === 'ArrowRight') {
      if (!open.has(path)) { toggle(path); return; }
      if (shown[i + 1] && shown[i + 1].startsWith(path === '/' ? '/' : `${path}/`)) focus = shown[i + 1];
    } else if (k === 'ArrowLeft') {
      if (open.has(path) && Array.isArray(visibleKids(path)) && visibleKids(path).length) { toggle(path); return; }
      const up = roots().some((r) => r.path === path) ? path : fxParent(path);
      if (shown.includes(up)) focus = up;
    } else if (k === 'Enter') { o.go(path); return; }
    render();
    const r = rowOf(focus);
    if (r) r.scrollIntoView({ block: 'nearest' });
  });

  // Rows of the list dropped on a folder of the tree move there.
  const markDrop = (r) => { for (const x of el.children) x.classList.toggle('drop-into', x === r); };
  el.addEventListener('dragover', (ev) => {
    const r = ev.target.closest('.fx-tn');
    const ok = r && !r.classList.contains('note') && o.dragging() && o.canDrop(r.dataset.path);
    markDrop(ok ? r : null);
    if (ok) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; }
  });
  el.addEventListener('dragleave', (ev) => { if (!el.contains(ev.relatedTarget)) markDrop(null); });
  el.addEventListener('drop', (ev) => {
    const r = ev.target.closest('.fx-tn');
    markDrop(null);
    if (!r || !o.dragging() || !o.canDrop(r.dataset.path)) return;
    ev.preventDefault();
    o.move(r.dataset.path);
  });

  return {
    learn,
    reveal,
    render,
    setHome(h) { if (home !== h) { home = h; render(); } },
    hasHome: () => home != null,
    // Read these folders again next time (they changed, or Refresh).
    forget(...paths) { for (const p of paths) kids.delete(p); },
    forgetAll() { kids.clear(); },
  };
}

function FilesApp(pane, host) {
  host.innerHTML = `
    <div class="fx-bar">
      <button class="fx-btn" data-act="up" title="Up one folder (Backspace)">${ICON.up}</button>
      <button class="fx-btn" data-act="home" title="Home folder">${ICON.home}</button>
      <button class="fx-btn" data-act="refresh" title="Refresh (F5)">${ICON.refresh}</button>
      <button class="fx-btn fx-toggle" data-act="tree" title="Show the folder tree">${ICON.tree}</button>
      <span class="fx-pathbox"><input class="fx-path" spellcheck="false" title="Type a path and press Enter" /><span class="fx-crumbs" title="Click a folder to go there, or the empty space to type a path"></span></span>
      <label class="fx-search-wrap"><svg viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 10.5l3.5 3.5" stroke="currentColor" stroke-width="1.5"/></svg><input class="fx-search" spellcheck="false" placeholder="Search server" title="Search file names on this server (Ctrl+F). Uses the index on this PC: instant, no load on the server." /></label>
      <label class="fx-scope" title="Only search inside the open folder"><input type="checkbox" class="fx-under" />This folder</label>
      <label class="fx-hid-opt" title="Also show hidden files and folders: names that start with a dot, such as .bashrc (Ctrl+H)"><input type="checkbox" class="fx-hid" />Hidden files</label>
      <button class="fx-btn" data-act="terminal" title="Open this folder in the terminal">${ICON.terminal}<span class="fx-label">Terminal here</span></button>
      <span class="fx-sep"></span>
      <button class="fx-btn" data-act="mkdir" title="New folder">${ICON.folderPlus}<span class="fx-label">New folder</span></button>
      <button class="fx-btn" data-act="upload" title="Upload files here. Or copy files in Windows Explorer (Ctrl+C) and press Ctrl+V here.">${ICON.upload}<span class="fx-label">Upload</span></button>
      <button class="fx-btn" data-act="download" title="Download (double-click a file)" disabled>${ICON.download}<span class="fx-label">Download</span></button>
      <button class="fx-btn" data-act="copy" title="Copy (Ctrl+C), then paste in a folder on this PC, such as in Windows Explorer" disabled>${ICON.copy}<span class="fx-label">Copy</span></button>
      <button class="fx-btn" data-act="rename" title="Rename (F2)" disabled>${ICON.rename}</button>
      <button class="fx-btn danger-hover" data-act="delete" title="Delete (Del)" disabled>${ICON.trash}</button>
    </div>
    <div class="fx-main">
      <nav class="fx-tree" tabindex="0" aria-label="Folders"></nav>
      <span class="fx-split" title="Drag to resize"></span>
      <div class="fx-list" tabindex="0">
        <table class="fx-table"><thead></thead><tbody></tbody></table>
      </div>
    </div>
    <div class="fx-status">
      <span class="fx-msg"></span>
      <button class="fx-link" data-act="stopcopy" title="Stop copying to this PC" hidden>Stop copying</button>
      <span class="fx-index"></span>
      <button class="fx-link" data-act="roots" title="Choose which folders are indexed">Folders</button>
      <button class="fx-link" data-act="rescan" title="Scan the server again at the lowest priority">Rescan</button>
      <button class="fx-link" data-act="stopscan" hidden>Stop</button>
    </div>`;
  const q = (s) => host.querySelector(s);
  const pathInput = q('.fx-path'), searchInput = q('.fx-search'), underBox = q('.fx-under');
  const list = q('.fx-list'), thead = q('thead'), tbody = q('tbody'), status = q('.fx-status');
  const btn = (act) => host.querySelector(`[data-act=${act}]`);

  // mode: 'dir' shows the open folder; 'search' shows search results.
  // In both, rows[i].name is the row's key: a name in a folder, a full path in results.
  const st = {
    mode: 'dir', path: '', entries: [], results: [], words: [], sel: null,
    loaded: false, busy: 0,
    index: null, indexCached: false, scanning: false, scanCount: 0,
    // Like `ls`: hidden files stay out of sight unless asked for. Remembered.
    showHidden: localStorage.getItem('sc.showHiddenFiles') === '1',
    // Cut with Ctrl+X, waiting for Ctrl+V in another folder: { dir, name }.
    cut: null,
    copying: false, // being brought to this PC for its clipboard
  };
  // Search results come best match first, until a column is picked.
  const sorters = { dir: Sorter('files', 'name'), search: Sorter('search', '') };
  const isHidden = (e) => e.name.startsWith('.');
  const visible = () => (st.showHidden ? st.entries : st.entries.filter((e) => !isHidden(e)));
  let rows = [];

  function setStatus(text, kind = '') {
    q('.fx-msg').textContent = text;
    status.className = `fx-status ${kind}`;
  }
  function summary() {
    if (st.mode === 'search') return;
    const shown = visible();
    const dirs = shown.filter((e) => e.kind === 'dir').length;
    const hidden = st.entries.length - shown.length;
    setStatus(`${shown.length} items · ${dirs} folders, ${shown.length - dirs} files${hidden ? ` · ${hidden} hidden` : ''}`);
  }
  const selected = () => rows.find((e) => e.name === st.sel) || null;

  function syncButtons() {
    const e = selected();
    const inDir = st.mode === 'dir';
    btn('download').disabled = !e || e.kind !== 'file';
    btn('copy').disabled = !e || e.kind === 'other' || st.copying;
    btn('stopcopy').hidden = !st.copying;
    btn('rename').disabled = !e || !inDir;
    btn('delete').disabled = !e || !inDir;
    btn('up').disabled = inDir && st.path === '/';
  }

  // ---------- Index status (bottom right) ----------
  function renderIndex() {
    const el = q('.fx-index');
    btn('stopscan').hidden = !st.scanning;
    btn('rescan').hidden = st.scanning;
    btn('roots').hidden = st.scanning;
    el.className = 'fx-index';
    el.title = '';
    // Search needs an index; while the first one is being built, it waits.
    const none = !st.index || !st.index.indexedAt;
    searchInput.disabled = none;
    searchInput.placeholder = none ? (st.scanning ? 'Indexing…' : 'Search is off') : 'Search server';
    searchInput.title = none
      ? 'Search needs the file index. Click "Scan now" below to build it.'
      : 'Search file names on this server (Ctrl+F). Uses the index on this PC: instant, no load on the server.';
    if (st.scanning) { el.textContent = `Indexing in the background… ${fxNum.format(st.scanCount)} items`; return; }
    const ix = st.index;
    if (none) {
      el.textContent = 'Not indexed';
      el.title = 'Indexing was off for this connection. Scan now builds the file list for instant search.';
      btn('rescan').textContent = 'Scan now';
      return;
    }
    btn('rescan').textContent = ix.complete ? 'Rescan' : 'Scan now';
    const when = fxDate(ix.indexedAt);
    if (!ix.complete) {
      el.classList.add('warn');
      el.textContent = `Index incomplete · ${fxNum.format(ix.count)} items`;
      el.title = 'The scan was skipped or stopped. Search only finds what was indexed and the folders you opened.';
    } else {
      el.textContent = `Index: ${fxNum.format(ix.count)} items · ${when}`;
      el.title = `${st.indexCached ? 'Saved index loaded from this PC. ' : ''}Folders you open here keep it up to date. Rescan to pick up changes made elsewhere.`;
    }
  }

  async function rescan() {
    if (st.scanning || !pane.connected) return;
    st.scanning = true;
    st.scanCount = 0;
    renderIndex();
    try {
      const info = await api.indexRescan(pane.id);
      st.index = info;
      st.indexCached = false;
      if (st.mode === 'search') search();
    } catch (e) {
      setStatus(String(e), 'err');
    } finally {
      st.scanning = false;
      renderIndex();
    }
  }

  // ---------- Table ----------
  // Column widths: Name takes what is left; the others can be dragged wider
  // or narrower by the line between headers, and are remembered per view.
  const COL_DEFAULT = { folder: '40%', size: '90px', mtime: '150px', perms: '110px' };
  const COL_MIN = 50;
  const widthsKey = () => `sc.fxCols.${st.mode}`;
  const savedWidths = () => { try { return JSON.parse(localStorage.getItem(widthsKey())) || {}; } catch { return {}; } };

  function header(cols) {
    const w = savedWidths();
    thead.innerHTML = `<tr>${cols.map(([key, label, cls]) => {
      const width = key === 'name' ? '' : ` style="width:${w[key] ? `${w[key]}px` : COL_DEFAULT[key]}"`;
      return `<th data-sort="${key}" class="${cls || ''}"${width}>${label}<span class="fx-resize" title="Drag to resize. Double-click to reset."></span></th>`;
    }).join('')}</tr>`;
  }

  thead.addEventListener('pointerdown', (ev) => {
    const handle = ev.target.closest('.fx-resize');
    if (!handle || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    // The line moves with the pointer: the columns on both sides of it trade width.
    const a = handle.parentElement;
    let b = a.nextElementSibling;
    while (b && getComputedStyle(b).display === 'none') b = b.nextElementSibling;
    if (!b) return;
    const x0 = ev.clientX, wa = a.offsetWidth, wb = b.offsetWidth;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    try { handle.setPointerCapture(ev.pointerId); } catch { /* not a live pointer */ }
    host.classList.add('resizing');
    const move = (e) => {
      const dx = e.clientX - x0;
      if (a.dataset.sort === 'name') {
        b.style.width = `${Math.round(clamp(wb - dx, COL_MIN, wb + wa - 120))}px`;
      } else {
        const na = Math.round(clamp(wa + dx, COL_MIN, wa + wb - COL_MIN));
        a.style.width = `${na}px`;
        b.style.width = `${wa + wb - na}px`;
      }
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      host.classList.remove('resizing');
      const w = savedWidths();
      for (const th of thead.querySelectorAll('th')) {
        if (th.dataset.sort !== 'name' && getComputedStyle(th).display !== 'none') w[th.dataset.sort] = th.offsetWidth;
      }
      localStorage.setItem(widthsKey(), JSON.stringify(w));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  thead.addEventListener('dblclick', (ev) => {
    if (!ev.target.closest('.fx-resize')) return;
    localStorage.removeItem(widthsKey());
    render();
  });

  const markSort = sortHeader(thead, () => sorters[st.mode], (th) => th.dataset.sort, () => render());

  function nameCell(kind, text, link, words) {
    const td = document.createElement('td');
    td.className = 'col-name';
    const wrap = document.createElement('div');
    wrap.innerHTML = kind === 'dir' ? ICON.folder : fileIcon(text);
    const label = document.createElement('span');
    if (words) highlight(label, text, words); else label.textContent = text;
    if (link) label.append(' ↪');
    wrap.appendChild(label);
    td.appendChild(wrap);
    return td;
  }
  const cell = (text, cls) => { const td = document.createElement('td'); td.textContent = text; td.className = cls; return td; };

  function render() {
    tbody.textContent = '';
    if (st.mode === 'search') {
      header([['name', 'Name'], ['folder', 'Folder', 'col-folder'], ['size', 'Size', 'num'], ['mtime', 'Modified', 'col-date']]);
      rows = sorters.search.get().key ? sorters.search.order(st.results, SORT_BY) : st.results;
      for (const h of rows) {
        const tr = document.createElement('tr');
        tr.dataset.name = h.name;
        if (h.name === st.sel) tr.className = 'sel';
        // Long folders keep their end visible: "…/dist-packages/pkg".
        const folder = cell('', 'col-folder');
        const inner = document.createElement('span');
        inner.dir = 'ltr';
        inner.textContent = fxParent(h.path);
        folder.appendChild(inner);
        folder.title = h.path;
        tr.append(nameCell(h.kind, h.base, h.kind === 'link', st.words), folder,
          cell(h.kind === 'dir' ? '' : fmt.bytes(h.size), 'num'), cell(fxDate(h.mtime), 'col-date'));
        tbody.appendChild(tr);
      }
    } else {
      header([['name', 'Name'], ['size', 'Size', 'num'], ['mtime', 'Modified', 'col-date'], ['perms', 'Permissions', 'col-perm']]);
      rows = sorters.dir.order(visible(), SORT_BY, foldersFirst);
      for (const e of rows) {
        const tr = document.createElement('tr');
        tr.dataset.name = e.name;
        if (e.name === st.sel) tr.className = 'sel';
        if (isHidden(e)) tr.classList.add('hidden-file');
        if (st.cut && st.cut.dir === st.path && st.cut.name === e.name) tr.classList.add('cut');
        tr.draggable = true;
        tr.append(nameCell(e.kind, e.name, e.link), cell(e.kind === 'dir' ? '' : fmt.bytes(e.size), 'num'),
          cell(fxDate(e.mtime), 'col-date'), cell(e.perms, 'col-perm mono'));
        tbody.appendChild(tr);
      }
    }
    markSort();
    syncButtons();
  }

  function select(name, scroll) {
    st.sel = name;
    for (const tr of tbody.children) tr.classList.toggle('sel', tr.dataset.name === name);
    if (scroll) { const tr = [...tbody.children].find((t) => t.dataset.name === name); if (tr) tr.scrollIntoView({ block: 'nearest' }); }
    syncButtons();
  }

  async function run(label, fn) {
    st.busy++;
    host.classList.add('busy');
    if (label) setStatus(label);
    try { return await fn(); } catch (e) { setStatus(String(e), 'err'); return undefined; } finally {
      st.busy--;
      if (!st.busy) host.classList.remove('busy');
    }
  }

  // ---------- Folder view ----------
  async function load(path, keepSel) {
    const r = await run('Loading…', () => api.fsList(pane.id, path));
    if (!r) { pathInput.value = st.path; return false; }
    const prev = st.path;
    st.mode = 'dir';
    searchInput.value = '';
    st.path = r.path;
    st.entries = r.entries;
    st.loaded = true;
    if (path === '') { st.home = r.path; tree.setHome(r.path); }
    tree.learn(r.path, r.entries);
    if (treeOn()) { if (tree.hasHome()) tree.reveal(r.path); else syncTree(); }
    // Going up selects the folder we came from, like a file manager.
    st.sel = keepSel != null ? keepSel : (prev && fxParent(prev) === r.path ? fxBase(prev) : null);
    if (!visible().some((e) => e.name === st.sel)) st.sel = null;
    pathInput.value = r.path;
    renderCrumbs();
    render();
    summary();
    if (st.sel) select(st.sel, true);
    return true;
  }

  const reload = () => (st.mode === 'search' ? search() : load(st.path, st.sel));

  // ---------- Search (in the index on this PC) ----------
  let searchSeq = 0;
  async function search() {
    const text = searchInput.value.trim();
    if (!text) { if (st.mode === 'search') exitSearch(); return; }
    const seq = ++searchSeq;
    let r;
    try {
      r = await api.fsSearch(pane.id, text, underBox.checked ? st.path : null);
    } catch (e) { setStatus(String(e), 'err'); return; }
    if (seq !== searchSeq) return; // a newer search is on its way
    st.mode = 'search';
    st.words = text.toLowerCase().split(/\s+/).filter(Boolean);
    // A new search shows its best matches first again.
    if (st.searched !== text) { st.searched = text; localStorage.removeItem('sc.sort.search'); }
    // Hidden files (or anything inside a hidden folder) only when ticked.
    const hits = st.showHidden ? r.hits : r.hits.filter((h) => !/\/\./.test(h.path));
    const unseen = r.hits.length - hits.length;
    st.results = hits.map((h) => ({ ...h, name: h.path, base: fxBase(h.path) }));
    if (!st.results.some((h) => h.name === st.sel)) st.sel = st.results.length ? st.results[0].name : null;
    render();
    list.scrollTop = 0;
    const ms = r.micros < 1000 ? '<1 ms' : `${Math.round(r.micros / 1000)} ms`;
    const shown = r.total > r.hits.length ? ` (showing the best ${fxNum.format(r.hits.length)})` : '';
    const where = underBox.checked ? ` in ${st.path}` : '';
    const hid = unseen ? ` · ${fxNum.format(unseen)} hidden left out` : '';
    setStatus(`${fxNum.format(r.total - unseen)} found${where} in ${ms}${shown}${hid}`);
  }
  function exitSearch() {
    st.mode = 'dir';
    st.sel = null;
    searchInput.value = '';
    render();
    summary();
  }

  async function open(e) {
    if (!e) return;
    if (st.mode === 'search') {
      // A folder opens; anything else opens its folder with it selected.
      if (e.kind === 'dir') await load(e.path);
      else await load(fxParent(e.path), e.base);
      list.focus();
      return;
    }
    if (e.kind === 'dir') { if (await load(fxJoin(st.path, e.name))) list.scrollTop = 0; } else if (e.kind === 'file') download(e);
  }

  // ---------- Actions ----------
  async function download(e) {
    const path = st.mode === 'search' ? e.path : fxJoin(st.path, e.name);
    const name = fxBase(path);
    const saved = await run(`Downloading ${name}…`, () => api.fsDownload(pane.id, path));
    if (saved) setStatus(`Downloaded ${name}`, 'ok');
    else if (saved === null) summary();
  }

  async function upload() {
    const pick = await run('', () => api.fsUploadPick());
    if (!pick) { summary(); return; }
    await sendUp(pick, st.path);
  }

  // "3 files", "1 folder", "2 files and 1 folder"
  function itemsLabel(n, folders = 0) {
    const files = n - folders;
    const part = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    return [files && part(files, 'file'), folders && part(folders, 'folder')].filter(Boolean).join(' and ') || '0 files';
  }

  // Sends picked or pasted things into `dir`, asking first about names already there.
  async function sendUp(pick, dir) {
    const existing = pick.names.filter((n) => st.entries.some((e) => e.name === n));
    let overwrite = false;
    if (existing.length) {
      overwrite = await confirmBox({
        title: 'Replace?',
        text: `${existing.length === 1 ? `"${existing[0]}" already exists` : `${existing.length} of them already exist`} in ${dir}.`,
        note: 'Replace overwrites them on the server (a folder is merged: files with the same name are replaced). Cancel sends only the new ones.',
        ok: 'Replace',
        danger: true,
      });
    }
    const what = itemsLabel(pick.names.length, pick.folders || 0);
    const r = await run(`Uploading ${what}…`, () => api.fsUpload(pane.id, pick.token, dir, overwrite));
    if (!r) return;
    tree.forget(dir);
    await load(dir, pick.names[0]);
    const skipped = r.skipped.length ? ` · skipped ${r.skipped.length} already there` : '';
    setStatus(`Uploaded ${r.uploaded} of ${what} to ${dir}${skipped}`, 'ok');
  }

  // Ctrl+V: what was cut here moves; otherwise files copied in Windows
  // Explorer (Ctrl+C there) are uploaded into the open folder.
  async function paste() {
    if (st.cut) { pasteCut(); return; }
    if (st.mode !== 'dir' || !st.loaded) return;
    const dir = st.path;
    const pick = await run('', () => api.fsPastePick());
    if (!pick) {
      setStatus('No files to paste. Select files or folders in Windows Explorer, press Ctrl+C, then press Ctrl+V here.');
      return;
    }
    await sendUp(pick, dir);
  }

  // Ctrl+C: brings the file or folder to this PC and onto its clipboard, so
  // Ctrl+V works in Windows Explorer (and in Files of another server).
  async function copySelected() {
    const e = selected();
    if (!e || e.kind === 'other') return;
    if (st.copying) { setStatus('Still copying. Wait for it, or press Stop copying.'); return; }
    const path = st.mode === 'search' ? e.path : fxJoin(st.path, e.name);
    const name = fxBase(path);
    if (st.cut) { st.cut = null; render(); }
    st.copying = true;
    syncButtons();
    const r = await run(`Copying ${name}…`, () => api.fsCopy(pane.id, path));
    st.copying = false;
    syncButtons();
    if (r === null) setStatus('Copy stopped. Nothing was put on the clipboard.');
    if (!r) return;
    const left = r.skipped ? ` · left out ${fxNum.format(r.skipped)} (links or no permission)` : '';
    setStatus(`"${name}" is ready. Open a folder on this PC and press Ctrl+V to paste it${left}`, 'ok');
  }

  async function mkdir() {
    const name = await promptBox({ title: 'New folder', label: `Create a folder in ${st.path}`, value: 'New folder', ok: 'Create' });
    if (name == null) return;
    if ((await run('Creating folder…', () => api.fsMkdir(pane.id, st.path, name).then(() => true))) === true) await load(st.path, name.trim());
  }

  async function rename() {
    const e = selected();
    if (!e || st.mode !== 'dir') return;
    const to = await promptBox({ title: 'Rename', label: `New name for "${e.name}"`, value: e.name, ok: 'Rename', selectStem: e.kind !== 'dir' });
    if (to == null || to.trim() === e.name) return;
    if ((await run('Renaming…', () => api.fsRename(pane.id, st.path, e.name, to).then(() => true))) === true) await load(st.path, to.trim());
  }

  async function remove() {
    const e = selected();
    if (!e || st.mode !== 'dir') return;
    const sure = await confirmBox({
      title: e.kind === 'dir' ? 'Delete folder' : 'Delete file',
      text: `Delete "${e.name}"${e.kind === 'dir' && !e.link ? ' and everything inside it' : ''}?`,
      code: fxJoin(st.path, e.name),
      note: 'This deletes it on the server. There is no recycle bin.',
      ok: 'Delete',
      danger: true,
    });
    if (!sure) return;
    const idx = rows.indexOf(e);
    if ((await run(`Deleting ${e.name}…`, () => api.fsDelete(pane.id, st.path, e.name).then(() => true))) !== true) return;
    const next = rows[idx + 1] || rows[idx - 1];
    await load(st.path, next ? next.name : null);
  }

  // ---------- Move (cut): drag onto a folder, or Ctrl+X then Ctrl+V ----------
  async function moveItem(dir, name, dest) {
    const to = await run(`Moving ${name}…`, () => api.fsMove(pane.id, dir, name, dest));
    if (!to) return false;
    tree.forget(dest, fxJoin(dir, name));
    if (st.cut && st.cut.dir === dir && st.cut.name === name) st.cut = null;
    if (dir === st.path) {
      // Stay put, selecting the row next to where it was.
      const idx = rows.findIndex((e) => e.name === name);
      const next = rows[idx + 1] || rows[idx - 1];
      await load(st.path, next && next.name !== name ? next.name : null);
    } else {
      await load(st.path, name);
    }
    setStatus(`Moved "${name}" to ${to}`, 'ok');
    return true;
  }

  function cutSelected() {
    const e = selected();
    if (!e || st.mode !== 'dir') return;
    st.cut = { dir: st.path, name: e.name };
    for (const tr of tbody.children) tr.classList.toggle('cut', tr.dataset.name === e.name);
    setStatus(`Cut "${e.name}". Open another folder and press Ctrl+V to move it there.`);
  }

  function pasteCut() {
    if (!st.cut || st.mode !== 'dir') return;
    const { dir, name } = st.cut;
    if (dir === st.path) { st.cut = null; render(); summary(); return; }
    moveItem(dir, name, st.path);
  }

  let dragName = null; // a row of this folder being dragged
  const folderRow = (target) => {
    const tr = target.closest && target.closest('tbody tr');
    const e = tr && rows.find((r) => r.name === tr.dataset.name);
    return e && e.kind === 'dir' && e.name !== dragName ? { tr, e } : null;
  };
  const markDrop = (tr) => { for (const r of tbody.children) r.classList.toggle('drop-into', r === tr); };
  tbody.addEventListener('dragstart', (ev) => {
    const tr = ev.target.closest('tr');
    if (!tr || st.mode !== 'dir') { ev.preventDefault(); return; }
    dragName = tr.dataset.name;
    select(dragName);
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', fxJoin(st.path, dragName));
    tr.classList.add('dragging');
  });
  tbody.addEventListener('dragend', () => {
    dragName = null;
    markDrop(null);
    btn('up').classList.remove('drop-into');
    for (const r of tbody.children) r.classList.remove('dragging');
  });
  list.addEventListener('dragover', (ev) => {
    if (!dragName) return;
    const t = folderRow(ev.target);
    markDrop(t && t.tr);
    if (t) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; }
  });
  list.addEventListener('dragleave', (ev) => { if (!list.contains(ev.relatedTarget)) markDrop(null); });
  list.addEventListener('drop', (ev) => {
    const t = dragName && folderRow(ev.target);
    if (!t) return;
    ev.preventDefault();
    moveItem(st.path, dragName, fxJoin(st.path, t.e.name));
  });
  // Onto the Up button: into the parent folder.
  btn('up').addEventListener('dragover', (ev) => {
    if (!dragName || st.path === '/') return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
    btn('up').classList.add('drop-into');
  });
  btn('up').addEventListener('dragleave', () => btn('up').classList.remove('drop-into'));
  btn('up').addEventListener('drop', (ev) => {
    if (!dragName || st.path === '/') return;
    ev.preventDefault();
    btn('up').classList.remove('drop-into');
    moveItem(st.path, dragName, fxParent(st.path));
  });

  function toggleHidden() {
    st.showHidden = !st.showHidden;
    localStorage.setItem('sc.showHiddenFiles', st.showHidden ? '1' : '0');
    syncHidden();
    tree.render();
    if (st.mode === 'dir') {
      if (!visible().some((e) => e.name === st.sel)) st.sel = null;
      render();
      summary();
    } else if (st.mode === 'search') search();
  }
  function syncHidden() {
    q('.fx-hid').checked = st.showHidden;
  }

  async function editRoots() {
    let roots;
    try { roots = await api.indexRootsGet(pane.id); } catch (e) { setStatus(String(e), 'err'); return; }
    const text = await promptBox({
      title: 'Folders to index',
      label: 'Folders scanned for search, separated by commas (~ is your home folder). Hidden folders and node_modules are always skipped. Folders you open in Files are added anyway. Leave empty for the defaults.',
      value: roots.join(', '),
      ok: 'Save and rescan',
      allowEmpty: true,
    });
    if (text == null) return;
    try {
      await api.indexRootsSet(pane.id, text.split(',').map((s) => s.trim()).filter(Boolean));
    } catch (e) { setStatus(String(e), 'err'); return; }
    rescan();
  }

  function terminalHere() {
    if (!pane.connected) return;
    api.input(pane.id, `cd ${shQuote(st.path)}\r`);
    pane.showApp('term');
  }

  // ---------- Folder tree ----------
  // Shown or not is remembered apart for the Desktop window and the pane tab
  // (on by default in the window, where there is room for it).
  const tree = FolderTree(q('.fx-tree'), {
    list: (path) => api.fsList(pane.id, path),
    go: (path) => { if (path !== st.path || st.mode !== 'dir') load(path); },
    move: (dest) => moveItem(st.path, dragName, dest),
    dragging: () => !!dragName,
    // Not into its own folder, nor into itself or anything inside it.
    canDrop: (dest) => {
      const self = fxJoin(st.path, dragName);
      return dest !== st.path && dest !== self && !dest.startsWith(`${self}/`);
    },
    showHidden: () => st.showHidden,
    // Kept on this PC, per server.
    pins: () => { try { return JSON.parse(localStorage.getItem(pinKey()) || '[]'); } catch { return []; } },
    pin: (path) => {
      let list; try { list = JSON.parse(localStorage.getItem(pinKey()) || '[]'); } catch { list = []; }
      list = list.includes(path) ? list.filter((p) => p !== path) : [...list, path].slice(-12);
      localStorage.setItem(pinKey(), JSON.stringify(list));
    },
  });
  function pinKey() { return `sc.pins.${pane.profile.username}@${pane.profile.host}:${pane.profile.port || 22}`; }

  // ---------- Breadcrumb: the path as folders to click ----------
  const crumbs = q('.fx-crumbs');
  function renderCrumbs() {
    crumbs.textContent = '';
    const path = st.path;
    if (!path) return;
    const home = st.home && st.home !== '/' && (path === st.home || path.startsWith(`${st.home}/`)) ? st.home : null;
    const parts = [];
    if (home) parts.push([home, 'Home', ICON.home]); else parts.push(['/', 'Server', ICON.server]);
    let at = home || '/';
    for (const seg of path.slice(at === '/' ? 1 : at.length + 1).split('/').filter(Boolean)) { at = fxJoin(at, seg); parts.push([at, seg]); }
    parts.forEach(([p, label, icon], i) => {
      if (i) { const sep = document.createElement('span'); sep.className = 'fx-crumb-sep'; sep.innerHTML = ICON.chev; crumbs.appendChild(sep); }
      const b = document.createElement('button');
      b.className = `fx-crumb${i === parts.length - 1 ? ' last' : ''}`;
      b.dataset.path = p;
      b.innerHTML = icon || '';
      b.append(label);
      crumbs.appendChild(b);
    });
    crumbs.scrollLeft = crumbs.scrollWidth;
  }
  crumbs.addEventListener('click', (ev) => {
    const b = ev.target.closest('.fx-crumb');
    if (b) { if (b.dataset.path !== st.path || st.mode !== 'dir') load(b.dataset.path); return; }
    host.classList.add('typing-path');
    pathInput.focus();
    pathInput.select();
  });
  pathInput.addEventListener('blur', () => { host.classList.remove('typing-path'); pathInput.value = st.path; });
  pathInput.addEventListener('focus', () => host.classList.add('typing-path'));
  // Drop a row on a folder of the path: it moves there.
  crumbs.addEventListener('dragover', (ev) => {
    const b = ev.target.closest('.fx-crumb');
    const ok = b && dragName && b.dataset.path !== st.path;
    for (const c of crumbs.querySelectorAll('.fx-crumb')) c.classList.toggle('drop-into', ok && c === b);
    if (ok) { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; }
  });
  crumbs.addEventListener('dragleave', () => { for (const c of crumbs.querySelectorAll('.fx-crumb')) c.classList.remove('drop-into'); });
  crumbs.addEventListener('drop', (ev) => {
    const b = ev.target.closest('.fx-crumb');
    for (const c of crumbs.querySelectorAll('.fx-crumb')) c.classList.remove('drop-into');
    if (!b || !dragName || b.dataset.path === st.path) return;
    ev.preventDefault();
    moveItem(st.path, dragName, b.dataset.path);
  });
  let where = 'tab'; // 'tab' or 'desk'
  const treeKey = () => (where === 'desk' ? 'sc.treeDesk' : 'sc.treeTab');
  const treeOn = () => (localStorage.getItem(treeKey()) ?? (where === 'desk' ? '1' : '0')) === '1';
  function syncTree() {
    const on = treeOn();
    host.classList.toggle('tree-on', on);
    btn('tree').classList.toggle('on', on);
    btn('tree').title = on ? 'Hide the folder tree' : 'Show the folder tree';
    if (!on || !st.loaded) return;
    if (tree.hasHome()) { tree.reveal(st.path); return; }
    // Where "Home" is: asked once (the list itself may show another folder).
    api.fsList(pane.id, '').then((r) => { st.home = r.path; tree.setHome(r.path); tree.learn(r.path, r.entries); tree.reveal(st.path); renderCrumbs(); }).catch(() => tree.reveal(st.path));
  }
  // The line between the tree and the list: drag to resize. Remembered.
  const treeW = Number(localStorage.getItem('sc.treeW')) || 230;
  host.style.setProperty('--tree-w', `${treeW}px`);
  q('.fx-split').addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const split = ev.currentTarget;
    const x0 = ev.clientX, w0 = q('.fx-tree').offsetWidth;
    let w = w0;
    try { split.setPointerCapture(ev.pointerId); } catch { /* the pointer is gone */ }
    host.classList.add('resizing');
    const move = (e) => { w = Math.max(140, Math.min(520, w0 + e.clientX - x0)); host.style.setProperty('--tree-w', `${w}px`); };
    const up = () => {
      split.removeEventListener('pointermove', move);
      host.classList.remove('resizing');
      localStorage.setItem('sc.treeW', String(Math.round(w)));
    };
    split.addEventListener('pointermove', move);
    split.addEventListener('pointerup', up, { once: true });
    split.addEventListener('lostpointercapture', up, { once: true });
  });

  const actions = {
    tree: () => { localStorage.setItem(treeKey(), treeOn() ? '0' : '1'); syncTree(); },
    up: () => load(st.mode === 'search' ? st.path : fxParent(st.path)),
    home: () => load(''),
    refresh: () => { tree.forgetAll(); return reload(); },
    terminal: terminalHere,
    mkdir, upload, rename,
    download: () => { const e = selected(); if (e && e.kind === 'file') download(e); },
    delete: remove,
    copy: copySelected,
    stopcopy: () => api.fsCopyStop(pane.id),
    rescan,
    roots: editRoots,
    stopscan: () => api.indexSkip(pane.id),
  };
  host.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-act]');
    if (b && !b.disabled) actions[b.dataset.act]();
  });
  pathInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); load(pathInput.value.trim() || '/').then((ok) => ok && list.focus()); }
    if (ev.key === 'Escape') { pathInput.value = st.path; list.focus(); }
  });
  // Search as you type: the index is on this PC, so it is instant.
  let typing = 0;
  searchInput.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(search, 60); });
  searchInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); exitSearch(); list.focus(); }
    if (ev.key === 'Enter' || ev.key === 'ArrowDown') { ev.preventDefault(); clearTimeout(typing); search().then(() => list.focus()); }
  });
  q('.fx-hid').addEventListener('change', () => { if (q('.fx-hid').checked !== st.showHidden) toggleHidden(); });
  underBox.addEventListener('change', () => { if (searchInput.value.trim()) search(); });
  tbody.addEventListener('click', (ev) => { const tr = ev.target.closest('tr'); if (tr) select(tr.dataset.name); });
  tbody.addEventListener('dblclick', (ev) => { const tr = ev.target.closest('tr'); if (tr) open(rows.find((e) => e.name === tr.dataset.name)); });
  list.addEventListener('mousedown', (ev) => { if (ev.target.closest('tbody tr')) list.focus(); });
  // Right click on the list: paste from this PC, and the usual actions.
  list.addEventListener('contextmenu', (ev) => {
    if (st.mode !== 'dir' || !st.loaded) return;
    ev.preventDefault();
    const tr = ev.target.closest('tbody tr');
    if (tr) select(tr.dataset.name);
    const e = tr && selected();
    showMenu(ev.clientX, ev.clientY, [
      { label: e && e.kind === 'dir' ? 'Open' : 'Download', hidden: !e, run: () => (e.kind === 'dir' ? open(e) : download(e)) },
      { label: 'Rename…', hidden: !e, run: rename },
      { label: 'Copy (to paste on this PC)', hidden: !e || e.kind === 'other', run: copySelected },
      { label: 'Cut (to move it)', hidden: !e, run: cutSelected },
      { label: 'Delete…', hidden: !e, danger: true, run: remove },
      e ? null : { hidden: true },
      { label: st.cut ? `Move "${st.cut.name}" here` : 'Paste files copied on this PC', run: paste },
      { label: 'Upload files…', run: upload },
      { label: 'New folder…', run: mkdir },
    ]);
  });
  host.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyF') { ev.preventDefault(); searchInput.focus(); searchInput.select(); }
    if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyH') { ev.preventDefault(); toggleHidden(); }
    // Paste: anywhere in Files but a text box (those paste text as usual).
    if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.code === 'KeyV' && !ev.target.closest('input, textarea')) { ev.preventDefault(); paste(); }
  });
  list.addEventListener('keydown', (ev) => {
    const k = ev.key;
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Home' || k === 'End') {
      ev.preventDefault();
      if (!rows.length) return;
      let i = rows.findIndex((e) => e.name === st.sel);
      if (k === 'ArrowDown') i = Math.min(rows.length - 1, i + 1);
      else if (k === 'ArrowUp') i = Math.max(0, i < 0 ? 0 : i - 1);
      else i = k === 'Home' ? 0 : rows.length - 1;
      select(rows[i].name, true);
    } else if (k === 'Enter') { ev.preventDefault(); open(selected()); }
    else if (k === 'Backspace') { ev.preventDefault(); actions.up(); }
    else if (k === 'Escape' && st.mode === 'search') { ev.preventDefault(); exitSearch(); }
    else if (k === 'Escape' && st.cut) { ev.preventDefault(); st.cut = null; render(); summary(); }
    // With text marked (such as the status line), Ctrl+C copies the text.
    else if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && ev.code === 'KeyC' && !String(window.getSelection())) { ev.preventDefault(); copySelected(); }
    else if ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyX') { ev.preventDefault(); cutSelected(); }
    else if (k === 'Delete') { ev.preventDefault(); remove(); }
    else if (k === 'F2') { ev.preventDefault(); rename(); }
    else if (k === 'F5') { ev.preventDefault(); reload(); }
    else if (k.length === 1 && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      // Type a letter to jump to the next name starting with it.
      const label = (e) => (e.base ?? e.name).toLowerCase();
      const start = rows.findIndex((e) => e.name === st.sel);
      const hit = [...rows.slice(start + 1), ...rows.slice(0, start + 1)].find((e) => label(e).startsWith(k.toLowerCase()));
      if (hit) select(hit.name, true);
    }
  });

  render();
  renderIndex();
  syncHidden();
  syncTree();

  return {
    show() {
      if (!st.loaded && pane.connected) load(st.path || '');
      list.focus();
    },
    // Where the app is shown: 'desk' (a Desktop window) or 'tab' (the pane).
    place(w) { if (where !== w) { where = w; syncTree(); } },
    reload() { if (st.loaded) reload(); },
    setIndex(info, cached, pending) {
      st.index = info || null;
      st.indexCached = !!cached;
      st.scanning = !!pending;
      st.scanCount = 0;
      renderIndex();
    },
    // For moving the pane to another window.
    indexState: () => ({ info: st.index, cached: st.indexCached, pending: st.scanning }),
    // A background scan finished.
    indexDone(info) {
      st.scanning = false;
      st.index = info;
      st.indexCached = false;
      renderIndex();
      if (st.mode === 'search') search();
    },
    onIndexProgress({ count }) {
      if (!st.scanning) return;
      st.scanCount = count;
      renderIndex();
    },
    onProgress({ name, done, total }) {
      const pct = total ? ` ${Math.floor((100 * done) / total)}%` : '';
      setStatus(`${name}${pct} · ${fmt.bytes(done)}${total ? ` / ${fmt.bytes(total)}` : ''}`);
    },
  };
}
