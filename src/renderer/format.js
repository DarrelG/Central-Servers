'use strict';
// Display helpers, shared with the tests (works in browser and Node).
(function (root) {
  function bytes(n) {
    if (n == null || !Number.isFinite(n)) return '–';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${u[i]}`;
  }
  function pct(n) {
    return n == null || !Number.isFinite(n) ? '–' : `${Math.round(n)}%`;
  }
  function duration(sec) {
    if (sec == null || !Number.isFinite(sec)) return '–';
    sec = Math.floor(sec);
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
  }
  function temp(c) {
    return c == null || !Number.isFinite(c) ? '–' : `${Math.round(c)}°C`;
  }
  const api = { bytes, pct, duration, temp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.fmt = api;
})(this);
