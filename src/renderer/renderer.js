'use strict';
/* global Terminal, FitAddon, fmt, api */

const $ = (id) => document.getElementById(id);

// ---------- Terminal ----------
const term = new Terminal({
  cursorBlink: true,
  fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
  fontSize: 14,
  scrollback: 5000,
  theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', selectionBackground: '#264f78' },
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('terminal'));
fit.fit();

let connected = false;
term.onData((d) => { if (connected) api.input(d); });
term.onResize(({ cols, rows }) => { if (connected) api.resize(cols, rows); });
new ResizeObserver(() => { try { fit.fit(); } catch { /* hidden */ } }).observe($('terminal'));

// Copy and paste like Windows Command Prompt / Windows Terminal:
//   Ctrl+V, Ctrl+Shift+V, Shift+Insert  -> paste
//   Ctrl+C, Ctrl+Shift+C, Ctrl+Insert   -> copy when text is selected
//                                          (plain Ctrl+C with no selection still sends ^C)
//   Right-click                         -> copy if selected, otherwise paste
function copySelection() {
  const s = term.getSelection();
  if (!s) return false;
  navigator.clipboard.writeText(s);
  term.clearSelection();
  return true;
}
function pasteClipboard() {
  navigator.clipboard.readText().then((t) => {
    if (connected && t) term.paste(t); // goes through term.onData -> server
  });
}
term.attachCustomKeyEventHandler((e) => {
  const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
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
$('terminal').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!copySelection()) pasteClipboard();
});

api.onData((d) => term.write(d));

// ---------- Sparklines ----------
const HISTORY = 60;
class Spark {
  constructor(canvas, color) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.color = color;
    this.data = [];
  }
  push(v) {
    this.data.push(v == null ? null : Math.max(0, Math.min(100, v)));
    if (this.data.length > HISTORY) this.data.shift();
    this.draw();
  }
  reset() { this.data = []; this.draw(); }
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

// ---------- Stats ----------
function setBar(id, v) {
  const el = $(id);
  el.style.width = `${v == null ? 0 : Math.max(0, Math.min(100, v))}%`;
  el.classList.toggle('hot', v != null && v >= 85);
}

api.onStats((s) => {
  $('cpuPct').textContent = fmt.pct(s.cpu);
  setBar('cpuBar', s.cpu);
  if (s.cpu != null) sparks.cpu.push(s.cpu);
  $('cpuTemp').textContent = `Temp ${fmt.temp(s.cpuTemp)}`;
  $('cpuLoad').textContent = s.load ? `Load ${s.load.map((n) => n.toFixed(2)).join(' ')}` : 'Load –';

  const memPct = s.mem.total ? (100 * s.mem.used) / s.mem.total : null;
  $('memPct').textContent = fmt.pct(memPct);
  setBar('memBar', memPct);
  sparks.mem.push(memPct);
  $('memText').textContent = `${fmt.bytes(s.mem.used)} / ${fmt.bytes(s.mem.total)}`;
  $('swapText').textContent = s.swap.total ? `Swap ${fmt.bytes(s.swap.used)} / ${fmt.bytes(s.swap.total)}` : 'No swap';

  if (s.gpu) {
    $('gpuHint').hidden = true;
    $('gpuPct').textContent = fmt.pct(s.gpu.busy);
    setBar('gpuBar', s.gpu.busy);
    sparks.gpu.push(s.gpu.busy);
    $('gpuMem').textContent = s.gpu.vramTotal ? `VRAM ${fmt.bytes(s.gpu.vramUsed)} / ${fmt.bytes(s.gpu.vramTotal)}` : 'VRAM –';
    $('gpuTemp').textContent = `Temp ${fmt.temp(s.gpu.temp)}`;
  } else {
    $('gpuHint').hidden = false;
    $('gpuPct').textContent = 'n/a';
  }

  $('battery').textContent = s.battery ? `${s.battery.percent}% · ${s.battery.status}` : 'No battery';
  $('uptime').textContent = fmt.duration(s.uptime);
  $('cores').textContent = s.cores ?? '–';
});

function resetStats() {
  for (const id of ['cpuPct', 'memPct', 'gpuPct', 'battery', 'uptime', 'cores']) $(id).textContent = '–';
  for (const id of ['cpuBar', 'memBar', 'gpuBar']) setBar(id, null);
  Object.values(sparks).forEach((s) => s.reset());
  $('cpuTemp').textContent = 'Temp –';
  $('cpuLoad').textContent = 'Load –';
  $('memText').textContent = '–';
  $('swapText').textContent = 'Swap –';
  $('gpuMem').textContent = 'VRAM –';
  $('gpuTemp').textContent = 'Temp –';
  $('gpuHint').hidden = true;
}

// ---------- Connection UI ----------
function setStatus(state, text) {
  $('statusDot').className = `dot ${state}`;
  $('statusText').textContent = text;
}

function setConnected(on, label) {
  connected = on;
  $('btnDisconnect').hidden = !on;
  $('btnShowConnect').hidden = on;
  $('emptyState').hidden = on;
  if (on) {
    setStatus('ok', `Connected to ${label}`);
    term.focus();
  } else {
    resetStats();
  }
}

api.onStatus((st) => {
  if (st.state === 'closed' || st.state === 'error') {
    if (connected) term.write(`\r\n\x1b[33m[${st.message}]\x1b[0m\r\n`);
    setConnected(false);
    setStatus(st.state === 'error' ? 'err' : '', st.message);
  } else if (st.state === 'warn') {
    term.write(`\r\n\x1b[33m[${st.message}]\x1b[0m\r\n`);
  }
});

const authMethod = () => document.querySelector('input[name=auth]:checked').value;
function syncAuth() {
  $('authPassword').hidden = authMethod() !== 'password';
  $('authKey').hidden = authMethod() !== 'key';
}
document.querySelectorAll('input[name=auth]').forEach((r) => r.addEventListener('change', syncAuth));

function openModal() {
  $('connectError').hidden = true;
  $('connectModal').hidden = false;
  ($('fHost').value ? (authMethod() === 'password' ? $('fPassword') : $('fPassphrase')) : $('fHost')).focus();
}
function closeModal() { $('connectModal').hidden = true; }

$('btnShowConnect').onclick = openModal;
$('btnEmptyConnect').onclick = openModal;
$('btnCancel').onclick = closeModal;
$('btnPickKey').onclick = async () => { const p = await api.pickKeyFile(); if (p) $('fKeyPath').value = p; };
$('btnForget').onclick = async () => {
  const host = $('fHost').value.trim();
  if (!host) return;
  const removed = await api.forgetHost(`${host}:${Number($('fPort').value) || 22}`);
  if (!removed) return;
  $('connectError').hidden = false;
  $('connectError').textContent = `Saved key for ${host} removed. You will be asked to trust it again.`;
};
$('btnDisconnect').onclick = async () => {
  await api.disconnect();
  term.write('\r\n\x1b[90m[Disconnected]\x1b[0m\r\n');
  setConnected(false);
  setStatus('', 'Not connected');
};

$('connectForm').onsubmit = async (e) => {
  e.preventDefault();
  const opts = {
    host: $('fHost').value.trim(),
    port: Number($('fPort').value) || 22,
    username: $('fUser').value.trim(),
    authMethod: authMethod(),
    password: $('fPassword').value,
    keyPath: $('fKeyPath').value.trim(),
    passphrase: $('fPassphrase').value,
    cols: term.cols,
    rows: term.rows,
  };
  $('btnConnect').disabled = true;
  $('connectError').hidden = true;
  setStatus('busy', `Connecting to ${opts.host}…`);
  const r = await api.connect(opts);
  $('btnConnect').disabled = false;
  $('fPassword').value = '';
  $('fPassphrase').value = '';
  if (r.ok) {
    closeModal();
    term.reset();
    setConnected(true, `${opts.username}@${opts.host}`);
    fit.fit();
    api.resize(term.cols, term.rows);
  } else {
    setStatus('err', 'Connection failed');
    $('connectError').textContent = r.error;
    $('connectError').hidden = false;
  }
};

// Prefill the last server used.
api.loadSettings().then(({ profile }) => {
  if (profile) {
    $('fHost').value = profile.host || '';
    $('fPort').value = profile.port || 22;
    $('fUser').value = profile.username || '';
    $('fKeyPath').value = profile.keyPath || '';
    const r = document.querySelector(`input[name=auth][value=${profile.authMethod === 'key' ? 'key' : 'password'}]`);
    if (r) r.checked = true;
    syncAuth();
  }
  openModal();
});
