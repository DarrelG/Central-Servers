'use strict';
/* global api, fmt, Prefs, WALLPAPERS, ACCENTS, memPctOf, labelOf, desktopHooks, Sorter, sortHeader, sortButton, SERVER_SORT */
// The apps that live only on the Desktop: Monitor, Logs, Servers, Settings.
// Each is App(pane, box): it fills `box` and returns
// { show, hide, focus?, onStats?, dispose? }. show/hide follow its window
// being on screen; nothing asks the server for anything while it is hidden.

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Monitor ----------
// The pane's live numbers, large, with the last minutes as charts (hover for
// the value at a moment), the busiest programs and how full each disk is.
// Programs and disks are read every few seconds, only while it is on screen.

const MONITOR_REFRESH_MS = 5000;
const RANGES = [[60, '1 min'], [300, '5 min'], [600, '10 min']];

// A line chart of percentages, 0-100, newest on the right; `slots` readings wide.
// at: a reading to mark (under the mouse), or null.
function drawChart(canvas, data, color, slots, at) {
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(240, 246, 252, .07)';
  ctx.lineWidth = 1;
  for (const v of [25, 50, 75]) {
    const y = Math.round(h - (v / 100) * h) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
  }
  data = data.slice(-slots);
  if (data.length < 2) return;
  const step = w / (slots - 1);
  const x0 = w - (data.length - 1) * step;
  const y = (v) => h - 1 - (v / 100) * (h - 2);
  ctx.beginPath();
  let first = null, last = null;
  data.forEach((v, i) => {
    if (v == null) return;
    const px = x0 + i * step;
    if (first == null) { ctx.moveTo(px, y(v)); first = px; } else ctx.lineTo(px, y(v));
    last = px;
  });
  if (first == null) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.lineTo(last, h); ctx.lineTo(first, h); ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, `${color}55`);
  g.addColorStop(1, `${color}05`);
  ctx.fillStyle = g;
  ctx.fill();
  if (at != null && data[at] != null) {
    const px = x0 + at * step;
    ctx.strokeStyle = 'rgba(240, 246, 252, .35)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(Math.round(px) + 0.5, 0); ctx.lineTo(Math.round(px) + 0.5, h); ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(px, y(data[at]), 4, 0, Math.PI * 2); ctx.fill();
  }
}

function MonitorApp(pane, box) {
  const root = getComputedStyle(document.documentElement);
  const color = (v) => root.getPropertyValue(v).trim();
  const card = (key, name) => `
    <section class="mo-card" data-k="${key}">
      <div class="mo-head"><span class="mo-name">${name}</span><span class="mo-big">–</span></div>
      <div class="mo-plot"><canvas class="mo-chart"></canvas><span class="mo-tip" hidden></span></div>
      <div class="mo-sub"></div>
    </section>`;
  box.innerHTML = `
    <div class="mo-top"><span class="dot"></span><span class="mo-server"></span><span class="mo-up"></span><span class="grow"></span>
      <span class="mo-range">${RANGES.map(([n, l]) => `<button data-n="${n}">${l}</button>`).join('')}</span></div>
    <div class="mo-grid">${card('cpu', 'CPU')}${card('mem', 'Memory')}${card('gpu', 'GPU')}</div>
    <div class="mo-lower">
      <section class="mo-panel mo-procs"><div class="mo-head"><span class="mo-name">Busiest programs</span><span class="mo-hint"></span></div>
        <table><thead><tr><th data-k="name">Program</th><th class="num" data-k="cpu">CPU</th><th class="num" data-k="mem">Memory</th><th class="mo-col-user" data-k="user">User</th></tr></thead><tbody></tbody></table></section>
      <section class="mo-panel mo-disks"><div class="mo-head"><span class="mo-name">Disks</span><button class="mo-disk-sort"></button></div><div class="mo-disk-list"></div>
        <dl class="mo-facts"></dl></section>
    </div>`;
  const q = (s) => box.querySelector(s);
  const part = (k, s) => box.querySelector(`.mo-card[data-k="${k}"] ${s}`);
  let visible = false;
  let slots = Number(localStorage.getItem('sc.monitorRange')) || 60;
  let hover = null; // { k, at }
  const over = { report: null, error: null, timer: 0, loading: false };

  const procSort = Sorter('programs', 'cpu', -1), diskSort = Sorter('disks', 'name');
  sortHeader(q('.mo-procs thead'), () => procSort, (th) => th.dataset.k, () => renderOverview())();
  sortButton(q('.mo-disk-sort'), diskSort, [['name', 'Name'], ['free', 'Free space'], ['full', 'How full'], ['total', 'Size']], () => renderOverview());
  // The server sends the busiest by CPU and by memory: the ten to show depend
  // on which one matters, then they are put in the chosen order.
  function busiest(procs) {
    const by = procSort.get().key === 'mem' ? 'rss' : 'cpu';
    const top = [...procs].sort((a, b) => b[by] - a[by]).slice(0, 10);
    return procSort.order(top, { name: (p) => p.name, cpu: (p) => p.cpu, mem: (p) => p.rss, user: (p) => p.user });
  }

  const series = (k) => pane.long[k];
  const COLORS = { cpu: '--cpu', mem: '--mem', gpu: '--gpu' };
  function charts() {
    for (const k of ['cpu', 'mem', 'gpu']) drawChart(part(k, '.mo-chart'), series(k), color(COLORS[k]), slots, hover && hover.k === k ? hover.at : null);
  }

  function render() {
    if (!visible) return;
    const s = pane.connected ? pane.stats : null;
    q('.dot').className = `dot ${pane.connected ? 'ok' : ''}`;
    q('.mo-server').textContent = labelOf(pane.profile);
    q('.mo-up').textContent = s ? `· up ${fmt.duration(s.uptime)}` : pane.connected ? '· waiting for numbers…' : '· not connected';
    for (const b of box.querySelectorAll('.mo-range button')) b.classList.toggle('on', Number(b.dataset.n) === slots);
    const set = (k, v, sub) => {
      const big = part(k, '.mo-big');
      big.textContent = v == null ? '–' : fmt.pct(v);
      big.classList.toggle('hot', v != null && v >= 85);
      part(k, '.mo-sub').textContent = sub;
    };
    set('cpu', s && s.cpu, s ? `${s.cores ?? '–'} cores · Temp ${fmt.temp(s.cpuTemp)}${s.load ? ` · Load ${s.load[0].toFixed(2)}` : ''}` : '');
    set('mem', s && memPctOf(s), s ? `${fmt.bytes(s.mem.used)} of ${fmt.bytes(s.mem.total)}${s.swap.total ? ` · Swap ${fmt.bytes(s.swap.used)}` : ''}` : '');
    const g = s && s.gpu;
    set('gpu', g ? g.busy : null, g ? (g.vramTotal ? `VRAM ${fmt.bytes(g.vramUsed)} of ${fmt.bytes(g.vramTotal)} · Temp ${fmt.temp(g.temp)}` : `Temp ${fmt.temp(g.temp)}`)
      : s ? 'No graphics card found' : '');
    box.classList.toggle('no-gpu', !!s && !g);
    charts();
    renderOverview();
  }

  function renderOverview() {
    const r = over.report;
    const tb = q('.mo-procs tbody');
    q('.mo-hint').textContent = over.error ? 'Could not read' : r ? '' : pane.connected ? 'Reading…' : '';
    tb.innerHTML = (r ? busiest(r.procs) : []).map((p) => `<tr title="Process ${p.pid}">
      <td class="mo-pname">${esc(p.name)}</td>
      <td class="num"><span class="mo-bar"><i style="width:${Math.min(100, p.cpu)}%"></i></span>${p.cpu.toFixed(1)}%</td>
      <td class="num">${esc(fmt.bytes(p.rss))}</td><td class="mo-col-user dk-dim">${esc(p.user)}</td></tr>`).join('');
    q('.mo-disk-list').innerHTML = (r ? diskSort.order(r.disks, { name: (d) => d.mount, free: (d) => d.free, full: (d) => (d.total ? d.used / d.total : 0), total: (d) => d.total }) : []).map((d) => {
      const pct = d.total ? (100 * d.used) / d.total : 0;
      return `<div class="mo-disk ${pct >= 90 ? 'hot' : pct >= 75 ? 'warm' : ''}" title="${esc(d.device)} (${esc(d.kind)})">
        <div class="mo-disk-top"><b>${esc(d.mount)}</b><span>${esc(fmt.bytes(d.free))} free of ${esc(fmt.bytes(d.total))}</span></div>
        <div class="mo-disk-bar"><i style="width:${pct.toFixed(1)}%"></i></div></div>`;
    }).join('') || `<div class="dk-dim">${r ? 'No disks found.' : ''}</div>`;
    const s = pane.connected ? pane.stats : null;
    const facts = s ? [
      ['Running for', fmt.duration(s.uptime)],
      ['Load (1 · 5 · 15 min)', s.load ? s.load.map((n) => n.toFixed(2)).join(' · ') : '–'],
      ['Battery', s.battery ? `${s.battery.percent}% · ${s.battery.status}` : 'None'],
    ] : [];
    q('.mo-facts').innerHTML = facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  }

  async function readOverview() {
    if (!visible || !pane.connected || over.loading) return;
    over.loading = true;
    try { over.report = await api.sysOverview(pane.id); over.error = null; } catch (e) { over.error = String(e); }
    over.loading = false;
    renderOverview();
  }
  function schedule() {
    clearTimeout(over.timer);
    if (!visible) return;
    over.timer = setTimeout(async () => { await readOverview(); schedule(); }, MONITOR_REFRESH_MS);
  }

  // Hover a chart: the value at that moment, and how long ago.
  for (const k of ['cpu', 'mem', 'gpu']) {
    const cv = part(k, '.mo-chart'), tip = part(k, '.mo-tip');
    cv.addEventListener('mousemove', (e) => {
      const data = series(k).slice(-slots);
      const r = cv.getBoundingClientRect();
      const step = r.width / (slots - 1);
      const x0 = r.width - (data.length - 1) * step;
      const at = Math.round((e.clientX - r.left - x0) / step);
      if (at < 0 || at >= data.length || data[at] == null) { hover = null; tip.hidden = true; charts(); return; }
      hover = { k, at };
      const ago = data.length - 1 - at;
      tip.textContent = `${fmt.pct(data[at])} · ${!ago ? 'now' : ago < 60 ? `${ago}s ago` : `${fmt.duration(ago)} ago`}`;
      tip.hidden = false;
      const px = x0 + at * step;
      tip.style.left = `${Math.min(Math.max(px, 40), r.width - 40)}px`;
      charts();
    });
    cv.addEventListener('mouseleave', () => { hover = null; tip.hidden = true; charts(); });
  }
  q('.mo-range').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    slots = Number(b.dataset.n);
    localStorage.setItem('sc.monitorRange', String(slots));
    render();
  });

  const ro = new ResizeObserver(() => charts());
  ro.observe(box);
  return {
    show() { visible = true; render(); readOverview().then(schedule); },
    hide() { visible = false; clearTimeout(over.timer); },
    onStats: render,
    dispose() { visible = false; clearTimeout(over.timer); ro.disconnect(); },
  };
}

// ---------- Logs ----------
// The last lines of one of the server's logs. While Live is ticked and the
// window is on screen it reads again every few seconds; otherwise only on demand.

const LOGS_REFRESH_MS = 8000;
const LOGS = [
  ['system', 'System', 'Everything the server and its programs wrote down'],
  ['errors', 'Errors', 'Only problems'],
  ['logins', 'Logins', 'Who signed in over SSH, and failed attempts'],
  ['kernel', 'Kernel', 'Hardware, drivers and the core of the system'],
];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// "2024-05-01T10:00:00+0000" -> "May 1 10:00:00"; other forms stay as they are.
function logTime(t) {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d:\d\d)/.exec(t);
  return m ? `${MONTH[+m[2] - 1]} ${+m[3]} ${m[4]}` : t;
}
const BAD = /\b(error|errors|fail|failed|failure|fatal|panic|critical|denied|invalid)\b/i;
const WARN = /\b(warn|warning|timeout|timed out|refused|unable)\b/i;

function LogsApp(pane, box) {
  box.innerHTML = `
    <div class="dk-bar">
      <span class="dk-tabs">${LOGS.map(([k, n, t]) => `<button class="dk-tab" data-kind="${k}" title="${t}">${n}</button>`).join('')}</span>
      <span class="lg-counts"></span>
      <span class="grow"></span>
      <button class="lg-unitchip" hidden title="Show every program again"></button>
      <label class="dk-opt" title="Only errors and warnings"><input type="checkbox" class="lg-problems" /> Problems only</label>
      <label class="dk-opt" title="Read the log again every few seconds"><input type="checkbox" class="lg-live" checked /> Live</label>
      <input class="dk-filter" spellcheck="false" placeholder="Filter" />
      <button class="fx-btn" data-act="refresh" title="Read again now">
        <svg viewBox="0 0 16 16"><path d="M13.6 6A6 6 0 1 0 14 9h-2a4 4 0 1 1-.9-3.1L9 8h5V3z"/></svg></button>
    </div>
    <div class="lg-note" hidden>Some lines are hidden: your user may not read the whole log.
      To see everything, an admin can run <code>sudo usermod -aG adm,systemd-journal $USER</code> on the server, then reconnect.</div>
    <div class="lg-cols"><span class="th lg-time" data-k="time">Time</span><span class="th lg-unit" data-k="unit">Program</span><span class="th lg-text" data-k="text">Message</span></div>
    <div class="lg-body" tabindex="0"></div>
    <div class="dk-msg" hidden></div>
    <div class="fx-status"><span class="fx-msg"></span><span class="dk-updated"></span></div>`;
  const q = (s) => box.querySelector(s);
  const body = q('.lg-body');
  const st = {
    kind: localStorage.getItem('sc.logsKind') || 'system',
    live: true, visible: false, timer: 0, loading: false, again: false,
    report: null, error: null, updated: 0, filter: '', seq: 0,
    problems: false, unit: '', // only problem lines; only one program's lines
  };
  const sorter = Sorter('logs', 'time');
  sortHeader(q('.lg-cols'), () => sorter, (th) => th.dataset.k, () => {
    render();
    // Go to where the newest line is, or the top of any other order.
    const s = sorter.get();
    body.scrollTop = s.key === 'time' && s.dir > 0 ? body.scrollHeight : 0;
  })();
  const levelOf = (e) => (!e.time && !e.unit && e.text === 'The server restarted' ? 'boot'
    : st.kind === 'errors' || BAD.test(e.text) ? 'bad' : WARN.test(e.text) ? 'warn' : '');

  async function refresh() {
    if (!pane.connected) { render(); return; }
    if (st.loading) { st.again = true; return; }
    st.loading = true;
    st.again = false;
    box.classList.add('busy');
    const kind = st.kind, seq = ++st.seq;
    try {
      const r = await api.logsRead(pane.id, kind);
      if (seq !== st.seq) return;
      st.report = r;
      st.error = null;
      st.updated = Date.now();
    } catch (e) {
      if (seq !== st.seq) return;
      st.error = String(e);
    } finally {
      st.loading = false;
      box.classList.remove('busy');
    }
    render();
    if (st.again) refresh();
  }

  function schedule() {
    clearTimeout(st.timer);
    if (!st.visible || !st.live) return;
    st.timer = setTimeout(async () => { await refresh(); schedule(); }, LOGS_REFRESH_MS);
  }

  function msg(text) {
    q('.dk-msg').hidden = !text;
    q('.dk-msg').textContent = text || '';
    body.hidden = !!text;
    q('.lg-cols').hidden = !!text;
  }

  function render() {
    for (const b of box.querySelectorAll('.dk-tab')) b.classList.toggle('active', b.dataset.kind === st.kind);
    q('.dk-updated').textContent = st.updated ? `Updated ${new Date(st.updated).toLocaleTimeString()}` : '';
    const r = st.report;
    q('.lg-note').hidden = !(r && r.limited);
    if (!pane.connected) { msg('Not connected.'); q('.fx-msg').textContent = ''; return; }
    if (st.error && !r) { msg(`Could not read the log: ${st.error}`); return; }
    if (!r) { msg('Reading…'); return; }
    const f = st.filter.toLowerCase();
    const levels = r.entries.map(levelOf);
    const bad = levels.filter((l) => l === 'bad').length, warn = levels.filter((l) => l === 'warn').length;
    q('.lg-counts').innerHTML = `${bad ? `<span class="lg-count bad" title="Errors">${bad} errors</span>` : ''}${warn ? `<span class="lg-count warn" title="Warnings">${warn} warnings</span>` : ''}`;
    const chip = q('.lg-unitchip');
    chip.hidden = !st.unit;
    chip.textContent = st.unit ? `${st.unit} \u2715` : '';
    let list = r.entries.filter((e, i) => (!f || `${e.unit} ${e.text}`.toLowerCase().includes(f))
      && (!st.problems || levels[i] === 'bad' || levels[i] === 'warn') && (!st.unit || e.unit === st.unit));
    // The log is in order of time already; some lines carry no time of their own.
    const s = sorter.get();
    const at = new Map(r.entries.map((e, i) => [e, i]));
    list = sorter.order(list, { time: (e) => at.get(e), unit: (e) => e.unit, text: (e) => e.text });
    const narrowed = f || st.problems || st.unit;
    if (!list.length) { msg(narrowed ? 'Nothing matches.' : 'This log is empty.'); } else msg('');
    // Follow the newest lines, unless the reader has scrolled up.
    const follow = s.key === 'time' && s.dir > 0;
    const was = body.scrollTop;
    const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 30;
    const frag = document.createDocumentFragment();
    for (const e of list) {
      const row = document.createElement('div');
      row.className = 'lg-row';
      const level = levelOf(e);
      if (level) row.classList.add(level);
      const t = document.createElement('span'); t.className = 'lg-time'; t.textContent = logTime(e.time);
      const u = document.createElement('span'); u.className = 'lg-unit'; u.textContent = e.unit;
      if (e.unit) u.title = `Only show ${e.unit}`;
      const x = document.createElement('span'); x.className = 'lg-text'; x.textContent = e.text;
      const c = document.createElement('button'); c.className = 'lg-copy'; c.title = 'Copy this line'; c.textContent = 'Copy';
      row._line = `${e.time} ${e.unit ? `${e.unit}: ` : ''}${e.text}`.trim();
      row.append(t, u, x, c);
      frag.appendChild(row);
    }
    body.textContent = '';
    body.appendChild(frag);
    if (follow && (atEnd || !st.shownOnce)) body.scrollTop = body.scrollHeight; else body.scrollTop = st.shownOnce ? was : 0;
    st.shownOnce = true;
    q('.fx-msg').textContent = `${f ? `${list.length} of ` : ''}${r.entries.length} lines · ${r.from === 'journal' ? 'from the system journal' : 'from /var/log'}`
      + (st.error ? ` · last read failed: ${st.error}` : '');
  }

  q('.dk-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.dk-tab');
    if (!b || b.dataset.kind === st.kind) return;
    st.kind = b.dataset.kind;
    localStorage.setItem('sc.logsKind', st.kind);
    st.report = null; st.error = null; st.shownOnce = false;
    render();
    refresh().then(schedule);
  });
  q('.lg-problems').addEventListener('change', (e) => { st.problems = e.target.checked; render(); });
  q('.lg-unitchip').onclick = () => { st.unit = ''; render(); };
  body.addEventListener('click', (e) => {
    const row = e.target.closest('.lg-row');
    if (!row) return;
    if (e.target.closest('.lg-copy')) {
      api.clipboardWrite(row._line);
      e.target.textContent = 'Copied';
      setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
      return;
    }
    const u = e.target.closest('.lg-unit');
    if (u && u.textContent) { st.unit = u.textContent; render(); }
  });
  q('.lg-live').addEventListener('change', (e) => { st.live = e.target.checked; if (st.live) refresh().then(schedule); else clearTimeout(st.timer); });
  q('.dk-filter').addEventListener('input', (e) => { st.filter = e.target.value; render(); });
  q('[data-act=refresh]').onclick = () => refresh();

  return {
    show() { st.visible = true; render(); refresh().then(schedule); },
    hide() { st.visible = false; clearTimeout(st.timer); },
    focus() { body.focus(); },
    onStats() { if (!pane.connected) render(); },
    dispose() { st.visible = false; clearTimeout(st.timer); },
  };
}

// ---------- Servers ----------
// This server at a glance, and every saved server one click away.
function ServersApp(pane, box) {
  box.innerHTML = `
    <section class="sv-this"></section>
    <div class="sv-head"><span>Saved servers</span><button class="sv-sort"></button><span class="grow"></span>
      <button class="fx-btn sv-add" title="Connect to a new server">+ Add server</button></div>
    <div class="sv-list"></div>
    <div class="sv-empty" hidden>No saved servers yet. Use “Add server”: servers are saved there.</div>`;
  const q = (s) => box.querySelector(s);
  let visible = false;

  function render() {
    if (!visible) return;
    const s = pane.connected ? pane.stats : null;
    q('.sv-this').innerHTML = `
      <span class="dot ${pane.connected ? 'ok' : ''}"></span>
      <div class="sv-this-text"><div class="sv-name">${esc(labelOf(pane.profile))}</div>
      <div class="sv-sub">${pane.connected ? `Connected${s ? ` · up ${esc(fmt.duration(s.uptime))} · ${esc(s.cores ?? '–')} cores` : ''}` : 'Not connected'}</div></div>
      <span class="sv-tag">This window</span>`;
    markSort();
    const list = desktopHooks.servers();
    q('.sv-empty').hidden = list.length > 0;
    const box2 = q('.sv-list');
    box2.textContent = '';
    for (const it of list) {
      const card = document.createElement('div');
      card.className = 'sv-card';
      card.innerHTML = `<span class="dot ${it.busy ? 'busy' : it.count ? 'ok' : 'off'}"></span>
        <div class="sv-card-text"><div class="sv-name"></div><div class="sv-sub"></div></div>
        <span class="sv-acts"></span>`;
      card.querySelector('.sv-name').textContent = it.label;
      card.querySelector('.sv-sub').textContent = it.busy ? 'Connecting…' : it.count > 1 ? `${it.count} connections` : it.count ? 'Connected' : 'Not connected';
      // Live load of a connected server, at a glance.
      if (it.stats) {
        const st2 = it.stats;
        const m = document.createElement('div');
        m.className = 'sv-meters';
        const bar = (label, v, cls) => `<span class="sv-m ${cls} ${v != null && v >= 85 ? 'hot' : ''}" title="${label} ${fmt.pct(v)}"><b>${label}</b><i><u style="width:${v == null ? 0 : Math.min(100, v)}%"></u></i><em>${fmt.pct(v)}</em></span>`;
        m.innerHTML = bar('CPU', st2.cpu, 'cpu') + bar('RAM', memPctOf(st2), 'mem');
        card.querySelector('.sv-card-text').appendChild(m);
      }
      const acts = card.querySelector('.sv-acts');
      const btn = (text, title, run, primary) => {
        const b = document.createElement('button');
        b.className = `fx-btn${primary ? ' primary' : ''}`;
        b.textContent = text;
        b.title = title;
        b.onclick = run;
        acts.appendChild(b);
      };
      if (it.count) {
        btn('Show', 'Go to its window', () => desktopHooks.connect(it.server, false));
        btn('Open another', 'A second connection to the same server', () => desktopHooks.connect(it.server, true));
      } else {
        btn('Connect', `Connect to ${it.label}`, () => desktopHooks.connect(it.server, false), true);
      }
      box2.appendChild(card);
    }
  }
  const markSort = sortButton(q('.sv-sort'), SERVER_SORT, SERVER_SORT.options, () => desktopHooks.sorted());
  q('.sv-add').onclick = () => desktopHooks.add();
  document.addEventListener('sc-servers', render);
  // Other servers' numbers arrive in their own panes: look again every few seconds.
  let timer = 0;
  return {
    show() { visible = true; render(); clearInterval(timer); timer = setInterval(render, 3000); },
    hide() { visible = false; clearInterval(timer); },
    onStats() {},
    dispose() { clearInterval(timer); document.removeEventListener('sc-servers', render); },
  };
}

// ---------- Settings ----------
// How the app looks and behaves, kept on this PC.
function SettingsApp(pane, box) {
  box.innerHTML = `
    <section class="se-group"><h3>Wallpaper</h3>
      <div class="se-walls">${WALLPAPERS.map((w) => `
        <button class="se-wall" data-wall="${w.id}"><span class="se-wall-pic wall-${w.id}">
          <span class="dt-blob one"></span><span class="dt-blob two"></span></span><span>${w.name}</span></button>`).join('')}</div>
    </section>
    <section class="se-group"><h3>Accent colour</h3>
      <div class="se-accents">${ACCENTS.map((a) => `<button class="se-accent" data-accent="${a.id}" title="${a.name}" style="--c:${a.color}"></button>`).join('')}</div>
    </section>
    <section class="se-group"><h3>Desktop</h3>
      <label class="se-row"><input type="checkbox" class="se-magnify" /> Make dock icons grow under the mouse</label>
      <label class="se-row"><input type="checkbox" class="se-snap" /> Snap windows to a half when dragged to the side, or fill when dragged to the top</label>
      <label class="se-row"><input type="checkbox" class="se-topbar" /> Show the top bar (server, CPU, RAM and the time)</label>
    </section>
    <section class="se-group"><h3>Terminal</h3>
      <label class="se-row">Text size <select class="se-font">${[11, 12, 13, 14, 15, 16, 18, 20].map((n) => `<option value="${n}">${n}</option>`).join('')}</select></label>
    </section>
    <section class="se-group"><h3>When a server opens, show</h3>
      <label class="se-row"><input type="radio" name="se-start-${pane.id}" value="term" /> The terminal</label>
      <label class="se-row"><input type="radio" name="se-start-${pane.id}" value="desktop" /> The desktop</label>
    </section>
    <p class="se-note">Settings are kept on this PC and apply to every server window.</p>`;
  const q = (s) => box.querySelector(s);

  function render() {
    const p = Prefs.get();
    for (const b of box.querySelectorAll('.se-wall')) b.classList.toggle('active', b.dataset.wall === p.wallpaper);
    q('.se-magnify').checked = !!p.magnify;
    q('.se-snap').checked = !!p.snap;
    q('.se-topbar').checked = !!p.topbar;
    for (const b of box.querySelectorAll('.se-accent')) b.classList.toggle('active', b.dataset.accent === p.accent);
    q('.se-font').value = String(p.fontSize);
    for (const r of box.querySelectorAll('input[type=radio]')) r.checked = r.value === p.startApp;
  }
  q('.se-walls').addEventListener('click', (e) => {
    const b = e.target.closest('.se-wall');
    if (b) Prefs.set('wallpaper', b.dataset.wall);
  });
  q('.se-magnify').onchange = (e) => Prefs.set('magnify', e.target.checked);
  q('.se-snap').onchange = (e) => Prefs.set('snap', e.target.checked);
  q('.se-topbar').onchange = (e) => Prefs.set('topbar', e.target.checked);
  q('.se-accents').addEventListener('click', (e) => { const b = e.target.closest('.se-accent'); if (b) Prefs.set('accent', b.dataset.accent); });
  q('.se-font').onchange = (e) => Prefs.set('fontSize', Number(e.target.value));
  for (const r of box.querySelectorAll('input[type=radio]')) r.onchange = () => Prefs.set('startApp', r.value);
  window.addEventListener('sc-prefs', render);
  render();
  return {
    show: render,
    hide() {},
    focus() { const b = q('.se-wall.active'); if (b) b.focus(); },
    dispose() { window.removeEventListener('sc-prefs', render); },
  };
}
