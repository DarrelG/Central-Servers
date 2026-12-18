'use strict';
/* global api, fmt, confirmBox */
// The Docker app: what runs on one pane's server, and what it uses.
// DockerApp(pane, host) fills `host` and returns { show, hide, reset }.
// Lists refresh every few seconds only while this app is on screen.

const REFRESH_MS = 5000;

// "0.0.0.0:8080->80/tcp, :::8080->80/tcp, 443/tcp" -> ["8080→80", "443"]
function dkPorts(s) {
  if (!s) return [];
  const seen = new Set();
  const out = [];
  for (const part of s.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = part.match(/^(?:(.*):)?(\d+(?:-\d+)?)->(\d+(?:-\d+)?)\/(\w+)$/);
    let label;
    if (m) {
      const host = m[1] && !['0.0.0.0', '::', '[::]', ''].includes(m[1]) ? `${m[1]}:` : '';
      label = `${host}${m[2]}→${m[3]}${m[4] === 'tcp' ? '' : `/${m[4]}`}`;
    } else {
      label = part.replace(/\/tcp$/, ''); // exposed only, not published
    }
    if (!seen.has(label)) { seen.add(label); out.push(label); }
  }
  return out;
}

// "12.5MiB / 1.944GiB" -> 12.5 * 2^20; docker uses both kB/MB and KiB/MiB.
function dkBytes(s) {
  const m = String(s || '').trim().match(/^([\d.]+)\s*([kKMGTP]?i?B)?$/);
  if (!m) return null;
  const units = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
  return Number(m[1]) * (units[m[2] || 'B'] || 1);
}
const dkPct = (s) => { const n = parseFloat(String(s || '').replace('%', '')); return Number.isFinite(n) ? n : null; };
const dkName = (c) => String(c.Names || '').split(',')[0];
const dkShortId = (id) => String(id || '').replace(/^sha256:/, '').slice(0, 12);

function DockerApp(pane, host) {
  host.innerHTML = `
    <div class="dk-bar">
      <div class="dk-tabs">
        <button class="dk-tab active" data-view="containers">Containers <span class="dk-count"></span></button>
        <button class="dk-tab" data-view="images">Images <span class="dk-count"></span></button>
        <button class="dk-tab" data-view="volumes">Volumes <span class="dk-count"></span></button>
        <button class="dk-tab" data-view="networks">Networks <span class="dk-count"></span></button>
      </div>
      <span class="grow"></span>
      <label class="dk-opt" data-only="containers" title="Also show containers that are not running"><input type="checkbox" class="dk-all" /> Stopped</label>
      <input class="dk-filter" spellcheck="false" placeholder="Filter" />
      <button class="fx-btn danger-hover" data-act="prune">
        <svg viewBox="0 0 16 16"><path d="M6 1.5h4M2.5 4h11M4 4l.7 9.2a1.5 1.5 0 0 0 1.5 1.3h3.6a1.5 1.5 0 0 0 1.5-1.3L12 4M6.6 7v4.5M9.4 7v4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
        <span>Clean up</span></button>
      <button class="fx-btn" data-act="refresh" title="Refresh now">
        <svg viewBox="0 0 16 16"><path d="M13.6 6A6 6 0 1 0 14 9h-2a4 4 0 1 1-.9-3.1L9 8h5V3z"/></svg></button>
    </div>
    <div class="dk-summary"></div>
    <div class="dk-body fx-list"><table><thead></thead><tbody></tbody></table></div>
    <div class="dk-msg" hidden></div>
    <div class="fx-status"><span class="fx-msg"></span><span class="dk-updated"></span></div>`;
  const q = (s) => host.querySelector(s);
  const thead = q('thead'), tbody = q('tbody');
  const st = {
    view: 'containers', visible: false, timer: 0, loading: false,
    containers: null, stats: {}, images: null, volumes: null, networks: null,
    error: null, updated: 0, showAll: localStorage.getItem('sc.dockerAll') === '1',
    pruning: false, notice: '', noticeTimer: 0,
  };
  q('.dk-all').checked = st.showAll;

  const setStatus = (t) => { q('.fx-msg').textContent = t; };

  // ---------- Loading ----------
  async function fetchList(kind) {
    return api.dockerList(pane.id, kind);
  }

  async function refresh() {
    if (!pane.connected) return;
    // Asked again while loading (a click during an auto refresh): run once more after.
    if (st.loading) { st.again = true; return; }
    st.loading = true;
    st.again = false;
    host.classList.add('busy');
    try {
      if (st.view === 'containers') {
        st.containers = await fetchList('containers');
        st.error = null;
        render();
        // Resource use takes docker about two seconds to measure.
        if (st.containers.some((c) => c.State === 'running')) {
          const stats = await fetchList('stats');
          st.stats = {};
          for (const s of stats) st.stats[s.Name] = s;
        } else st.stats = {};
        // Images are needed to show which ones are in use.
        if (!st.images) st.images = await fetchList('images').catch(() => null);
      } else {
        st[st.view] = await fetchList(st.view);
        if (st.view === 'images' && !st.containers) st.containers = await fetchList('containers').catch(() => null);
      }
      st.error = null;
      st.updated = Date.now();
    } catch (e) {
      st.error = String(e);
    } finally {
      st.loading = false;
      host.classList.remove('busy');
      render();
    }
    if (st.again) await refresh();
  }

  function schedule() {
    clearTimeout(st.timer);
    if (!st.visible) return;
    st.timer = setTimeout(async () => { await refresh(); schedule(); }, REFRESH_MS);
  }

  // ---------- Rendering ----------
  function header(cols) {
    thead.innerHTML = `<tr>${cols.map(([label, cls]) => `<th class="${cls || ''}">${label}</th>`).join('')}</tr>`;
  }
  function td(text, cls, title) {
    const el = document.createElement('td');
    if (text instanceof Node) el.appendChild(text); else el.textContent = text ?? '';
    if (cls) el.className = cls;
    if (title) el.title = title;
    return el;
  }
  // A number with a thin bar under it, for CPU and memory.
  function meter(text, pct, kind) {
    const wrap = document.createElement('div');
    wrap.className = 'dk-meter';
    const label = document.createElement('span');
    label.textContent = text;
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('div');
    fill.className = `fill ${kind}`;
    const v = pct == null ? 0 : Math.max(0, Math.min(100, pct));
    fill.style.width = `${v}%`;
    if (v >= 85) fill.classList.add('hot');
    bar.appendChild(fill);
    wrap.append(label, bar);
    return wrap;
  }
  const filterText = () => q('.dk-filter').value.trim().toLowerCase();
  const matches = (...fields) => { const f = filterText(); return !f || fields.some((x) => String(x || '').toLowerCase().includes(f)); };

  function stateOf(c) {
    const s = String(c.State || '').toLowerCase();
    if (s === 'running' && /unhealthy/i.test(c.Status)) return 'warn';
    if (s === 'running') return 'ok';
    if (s === 'paused' || s === 'restarting') return 'warn';
    if (s === 'dead' || (s === 'exited' && !/Exited \(0\)/.test(c.Status))) return 'err';
    return '';
  }

  function renderContainers() {
    const all = st.containers || [];
    const running = all.filter((c) => c.State === 'running');
    const list = all.filter((c) => (st.showAll || c.State === 'running') && matches(dkName(c), c.Image, c.Ports, c.Status));
    // Running first, then by name.
    list.sort((a, b) => (a.State === 'running' ? 0 : 1) - (b.State === 'running' ? 0 : 1) || dkName(a).localeCompare(dkName(b)));

    let cpu = 0, mem = 0, memLimit = 0;
    for (const c of running) {
      const s = st.stats[dkName(c)];
      if (!s) continue;
      cpu += dkPct(s.CPUPerc) || 0;
      const [used, limit] = String(s.MemUsage || '').split('/').map(dkBytes);
      mem += used || 0;
      memLimit = Math.max(memLimit, limit || 0);
    }
    const haveStats = Object.keys(st.stats).length > 0;
    const stopped = all.length - running.length;
    q('.dk-summary').innerHTML = '';
    const chip = (label, value, cls) => {
      const el = document.createElement('div');
      el.className = `dk-chip ${cls || ''}`;
      el.innerHTML = '<span></span><b></b>';
      el.firstChild.textContent = label;
      el.lastChild.textContent = value;
      q('.dk-summary').appendChild(el);
    };
    chip('Running', String(running.length), 'ok');
    chip('Stopped', String(stopped));
    chip('CPU (all)', haveStats ? `${cpu.toFixed(1)}%` : '…');
    chip('Memory (all)', haveStats ? `${fmt.bytes(mem)}${memLimit ? ` of ${fmt.bytes(memLimit)}` : ''}` : '…');

    header([['Name'], ['Image', 'dk-col-image'], ['Status'], ['Ports', 'dk-col-ports'], ['CPU', 'dk-col-num'], ['Memory', 'dk-col-mem'], ['Network in / out', 'dk-col-io'], ['Disk read / write', 'dk-col-io dk-col-disk']]);
    tbody.textContent = '';
    for (const c of list) {
      const s = st.stats[dkName(c)];
      const tr = document.createElement('tr');
      if (c.State !== 'running') tr.className = 'dk-stopped';
      const name = document.createElement('div');
      name.className = 'dk-name';
      name.innerHTML = '<span class="dot"></span><span></span>';
      name.firstChild.classList.add(stateOf(c) || 'off');
      name.lastChild.textContent = dkName(c);
      const ports = document.createElement('div');
      ports.className = 'dk-ports';
      for (const p of dkPorts(c.Ports)) { const b = document.createElement('span'); b.textContent = p; ports.appendChild(b); }
      const memPct = s ? dkPct(s.MemPerc) : null;
      const [memUsed, memLim] = s ? String(s.MemUsage).split('/').map(dkBytes) : [];
      tr.append(
        td(name, 'col-name', `ID ${dkShortId(c.ID)}\nCommand ${c.Command || ''}\nCreated ${c.RunningFor || c.CreatedAt || ''}`),
        td(c.Image, 'dk-col-image dk-dim', c.Image),
        td(c.Status, 'dk-status'),
        td(ports, 'dk-col-ports', c.Ports || ''),
        td(s ? meter(s.CPUPerc, dkPct(s.CPUPerc), 'cpu') : (c.State === 'running' ? '…' : ''), 'dk-col-num'),
        td(s ? meter(`${fmt.bytes(memUsed)}${memLim ? ` / ${fmt.bytes(memLim)}` : ''}`, memPct, 'mem') : (c.State === 'running' ? '…' : ''), 'dk-col-mem', s ? `${s.MemUsage} (${s.MemPerc})` : ''),
        td(s ? s.NetIO : '', 'dk-col-io dk-dim'),
        td(s ? s.BlockIO : '', 'dk-col-io dk-col-disk dk-dim'),
      );
      tbody.appendChild(tr);
    }
    if (st.containers && !list.length) {
      showMsg(all.length ? (filterText() ? 'Nothing matches the filter.' : 'No container is running. Tick "Stopped" to see the others.') : 'No containers on this server.');
    }
    setStatus(`${running.length} running${stopped ? `, ${stopped} stopped` : ''}`);
  }

  function renderImages() {
    const used = new Set((st.containers || []).flatMap((c) => [c.Image, `${c.Image}:latest`]));
    const list = (st.images || []).filter((i) => matches(i.Repository, i.Tag, i.ID));
    let total = 0;
    for (const i of st.images || []) total += dkBytes(i.Size) || 0;
    q('.dk-summary').innerHTML = '';
    header([['Image'], ['Tag'], ['ID', 'dk-col-id'], ['Created', 'dk-col-created'], ['Size', 'num'], ['Used by a container']]);
    tbody.textContent = '';
    for (const i of list) {
      const ref = `${i.Repository}:${i.Tag}`;
      const inUse = used.has(ref) || used.has(i.Repository) || used.has(i.ID) || used.has(dkShortId(i.ID));
      const tr = document.createElement('tr');
      tr.append(td(i.Repository === '<none>' ? '(untagged)' : i.Repository, 'col-name'), td(i.Tag, 'dk-dim'),
        td(dkShortId(i.ID), 'dk-col-id mono dk-dim'), td(i.CreatedSince, 'dk-col-created dk-dim'), td(i.Size, 'num'),
        td(inUse ? 'Yes' : '', inUse ? 'dk-yes' : ''));
      tbody.appendChild(tr);
    }
    if (st.images && !list.length) showMsg(st.images.length ? 'Nothing matches the filter.' : 'No images on this server.');
    setStatus(`${(st.images || []).length} images · ${fmt.bytes(total)} in total`);
  }

  function renderSimple(items, cols, empty, noun) {
    q('.dk-summary').innerHTML = '';
    header(cols.map(([label, , cls]) => [label, cls]));
    tbody.textContent = '';
    const list = (items || []).filter((x) => matches(...cols.map(([, key]) => x[key])));
    for (const x of list) {
      const tr = document.createElement('tr');
      cols.forEach(([, key, cls], i) => tr.appendChild(td(key === 'ID' ? dkShortId(x[key]) : x[key], `${i === 0 ? 'col-name' : 'dk-dim'} ${cls || ''}`, x[key])));
      tbody.appendChild(tr);
    }
    if (items && !list.length) showMsg(items.length ? 'Nothing matches the filter.' : empty);
    setStatus(`${(items || []).length} ${noun}`);
  }

  function showMsg(text, kind) {
    const m = q('.dk-msg');
    m.hidden = false;
    m.className = `dk-msg ${kind || ''}`;
    m.textContent = text;
  }

  function render() {
    q('.dk-msg').hidden = true;
    for (const b of host.querySelectorAll('.dk-tab')) {
      const v = b.dataset.view;
      b.classList.toggle('active', v === st.view);
      const items = st[v];
      const n = v === 'containers' && items ? items.filter((c) => c.State === 'running').length : items ? items.length : null;
      b.querySelector('.dk-count').textContent = n == null ? '' : n;
    }
    for (const el of host.querySelectorAll('[data-only]')) el.hidden = el.dataset.only !== st.view;
    if (st.view === 'containers') renderContainers();
    else if (st.view === 'images') renderImages();
    else if (st.view === 'volumes') renderSimple(st.volumes, [['Name', 'Name'], ['Driver', 'Driver'], ['Scope', 'Scope']], 'No volumes on this server.', 'volumes');
    else renderSimple(st.networks, [['Name', 'Name'], ['Driver', 'Driver'], ['Scope', 'Scope'], ['ID', 'ID', 'mono']], 'No networks.', 'networks');
    if (st.error) {
      // Keep the last good list on screen; say what went wrong.
      showMsg(st.error, 'err');
      setStatus('Could not read Docker');
    } else if (!st[st.view]) {
      showMsg('Loading…');
    }
    // A clean-up's result stays in the status line for a while.
    if (st.notice) setStatus(st.notice);
    const pb = q('[data-act=prune]');
    pb.disabled = st.pruning || !pane.connected;
    pb.title = PRUNE[st.view].tip;
    pb.querySelector('span').textContent = st.pruning ? 'Cleaning…' : 'Clean up';
    q('.dk-updated').textContent = st.updated ? `Updated ${new Date(st.updated).toLocaleTimeString()}` : '';
  }

  // ---------- Clean up (docker ... prune) ----------
  const PRUNE = {
    containers: {
      tip: 'Remove all stopped containers',
      title: 'Remove stopped containers',
      text: () => {
        const n = (st.containers || []).filter((c) => c.State !== 'running').length;
        return st.containers ? `Remove ${n === 1 ? 'the 1 stopped container' : `all ${n} stopped containers`}?` : 'Remove all stopped containers?';
      },
      note: 'Running containers are not touched. What was saved inside a stopped container is lost; its image and volumes stay.',
      noun: ['container', 'containers'],
    },
    images: {
      tip: 'Remove images that are not needed',
      title: 'Remove unused images',
      text: () => 'Remove leftover images without a name ("untagged", usually from old builds)?',
      note: 'Images a container uses are never removed.',
      option: 'Also remove every image no container uses (it is downloaded again when needed)',
      noun: ['image', 'images'],
    },
    volumes: {
      tip: 'Remove volumes no container uses',
      title: 'Remove unused volumes',
      text: () => 'Remove unnamed volumes that no container uses?',
      note: 'Volumes hold data such as databases. Volumes a container uses (even a stopped one) are never removed.',
      option: 'Also remove named volumes no container uses: their data is deleted for good',
      noun: ['volume', 'volumes'],
    },
    networks: {
      tip: 'Remove networks no container uses',
      title: 'Remove unused networks',
      text: () => 'Remove networks that no container uses?',
      note: "Docker's own networks (bridge, host, none) always stay.",
      noun: ['network', 'networks'],
    },
  };

  async function prune(button) {
    if (st.pruning || !pane.connected) return;
    const kind = st.view;
    const p = PRUNE[kind];
    const answer = await confirmBox({ title: p.title, text: p.text(), note: p.note, option: p.option || '', ok: 'Remove', danger: true, near: button });
    if (!answer) return;
    const more = !!(answer && answer.checked);
    st.pruning = true;
    render();
    let notice;
    try {
      const r = await api.dockerPrune(pane.id, kind, more);
      const noun = p.noun[r.removed === 1 ? 0 : 1];
      notice = r.removed ? `Removed ${r.removed} ${noun}${r.reclaimed && r.reclaimed !== '0B' ? ` · ${r.reclaimed} freed` : ''}` : `Nothing to clean up${r.reclaimed && r.reclaimed !== '0B' ? ` · ${r.reclaimed} freed` : ''}`;
      // Which images are in use, and the lists of the others, may have changed.
      Object.assign(st, { images: kind === 'images' ? st.images : null, volumes: null, networks: null });
    } catch (e) {
      notice = `Clean up failed: ${e}`;
    }
    st.pruning = false;
    clearTimeout(st.noticeTimer);
    st.notice = notice;
    st.noticeTimer = setTimeout(() => { st.notice = ''; render(); }, 10000);
    render();
    await refresh();
    schedule();
  }

  // ---------- Events ----------
  host.querySelector('.dk-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.dk-tab');
    if (!b || b.dataset.view === st.view) return;
    st.view = b.dataset.view;
    render();
    refresh().then(schedule);
  });
  q('[data-act=refresh]').onclick = () => refresh().then(schedule);
  q('[data-act=prune]').onclick = (e) => prune(e.currentTarget);
  q('.dk-all').onchange = () => {
    st.showAll = q('.dk-all').checked;
    localStorage.setItem('sc.dockerAll', st.showAll ? '1' : '0');
    render();
  };
  q('.dk-filter').addEventListener('input', render);
  q('.dk-filter').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.target.value = ''; render(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(st.timer);
    else if (st.visible) refresh().then(schedule);
  });

  render();

  return {
    show() {
      st.visible = true;
      refresh().then(schedule);
    },
    hide() {
      st.visible = false;
      clearTimeout(st.timer);
    },
    // After a reconnect: start over.
    reset() {
      Object.assign(st, { containers: null, stats: {}, images: null, volumes: null, networks: null, error: null, updated: 0 });
      render();
      if (st.visible) refresh().then(schedule);
    },
  };
}
