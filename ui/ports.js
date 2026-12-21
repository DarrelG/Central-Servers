'use strict';
/* global api, ColumnWidths, Sorter, sortHeader */
// The Ports app: which ports are open on one pane's server, which program or
// Docker container owns each, who can reach it, and how many are connected.
// PortsApp(pane, host) fills `host` and returns { show, hide, reset }.
// The list refreshes every few seconds only while this app is on screen.

const PORTS_REFRESH_MS = 5000;

// What usually listens on a port, so a number means something.
const WELL_KNOWN = {
  20: 'FTP data', 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'Mail (SMTP)', 53: 'DNS', 67: 'DHCP', 68: 'DHCP',
  80: 'Web (HTTP)', 110: 'Mail (POP3)', 111: 'RPC', 123: 'Time (NTP)', 137: 'Windows sharing', 138: 'Windows sharing',
  139: 'Windows sharing', 143: 'Mail (IMAP)', 161: 'SNMP', 323: 'Time (chrony)', 389: 'LDAP', 443: 'Web (HTTPS)',
  445: 'Windows sharing', 465: 'Mail (SMTPS)', 514: 'Syslog', 546: 'DHCPv6', 587: 'Mail (submission)', 631: 'Printing',
  853: 'DNS over TLS', 993: 'Mail (IMAPS)', 995: 'Mail (POP3S)', 1194: 'OpenVPN', 1433: 'SQL Server', 1883: 'MQTT',
  2049: 'NFS', 2375: 'Docker API', 2376: 'Docker API (TLS)', 3000: 'Web app', 3306: 'MySQL', 3389: 'Remote Desktop',
  5000: 'Web app', 5353: 'mDNS', 5432: 'PostgreSQL', 5672: 'RabbitMQ', 5900: 'VNC', 6379: 'Redis', 6443: 'Kubernetes API',
  8000: 'Web app', 8080: 'Web (alt)', 8443: 'Web (HTTPS alt)', 8888: 'Web app', 9000: 'Web app', 9090: 'Prometheus',
  9100: 'Node exporter', 9200: 'Elasticsearch', 9993: 'ZeroTier', 11211: 'Memcached', 15672: 'RabbitMQ admin',
  27017: 'MongoDB', 41641: 'Tailscale', 51820: 'WireGuard',
};

function PortsApp(pane, host) {
  host.innerHTML = `
    <div class="dk-bar">
      <span class="pt-title">Open ports</span>
      <span class="grow"></span>
      <label class="dk-opt" title="Also show ports that only programs on the server itself can use"><input type="checkbox" class="pt-local" /> Server-only</label>
      <input class="dk-filter" spellcheck="false" placeholder="Filter" />
      <button class="fx-btn" data-act="refresh" title="Refresh now">
        <svg viewBox="0 0 16 16"><path d="M13.6 6A6 6 0 1 0 14 9h-2a4 4 0 1 1-.9-3.1L9 8h5V3z"/></svg></button>
    </div>
    <div class="dk-summary"></div>
    <div class="dk-body fx-list" tabindex="0"><table><thead><tr>
      <th class="pt-col-port">Port</th><th>Used for</th><th>Program</th><th>Reachable from</th>
      <th class="pt-col-addr">Listening on</th><th class="pt-col-conn">Connected now</th>
    </tr></thead><tbody></tbody></table></div>
    <div class="dk-msg" hidden></div>
    <div class="fx-status"><span class="fx-msg"></span><span class="dk-updated"></span></div>`;
  const q = (s) => host.querySelector(s);
  const tbody = q('tbody');
  const st = {
    visible: false, timer: 0, loading: false, again: false,
    report: null, error: null, updated: 0,
    showLocal: localStorage.getItem('sc.portsLocal') !== '0',
    tested: {}, // port -> 'testing' | 'open' | 'closed': can this PC reach it?
  };
  q('.pt-local').checked = st.showLocal;
  const widths = ColumnWidths(q('table'), () => 'ports');
  const sorter = Sorter('ports', 'Port');
  const markSort = sortHeader(q('thead'), () => sorter, (th) => th.dataset.col || '', () => render());

  async function refresh() {
    if (!pane.connected) return;
    if (st.loading) { st.again = true; return; }
    st.loading = true;
    st.again = false;
    host.classList.add('busy');
    try {
      st.report = await api.portsList(pane.id);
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
    st.timer = setTimeout(async () => { await refresh(); schedule(); }, PORTS_REFRESH_MS);
  }

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const td = (child, cls, title) => {
    const e = el('td', cls);
    if (child instanceof Node) e.appendChild(child); else e.textContent = child ?? '';
    if (title) e.title = title;
    return e;
  };
  const addrLabel = (a) => (a === '0.0.0.0' || a === '::' || a === '*' ? 'all addresses' : a);
  const ownerText = (p) => [p.container ? `container ${p.container}` : '', ...p.processes.flatMap((x) => [x.name, x.app, x.service, x.cwd, x.command])].filter(Boolean).join(' ');

  function showMsg(text, kind) {
    const m = q('.dk-msg');
    m.hidden = false;
    m.className = `dk-msg ${kind || ''}`;
    m.textContent = text;
  }

  function render() {
    widths.apply();
    markSort();
    q('.dk-msg').hidden = true;
    const all = st.report ? st.report.ports : [];
    const f = q('.dk-filter').value.trim().toLowerCase();
    let list = all.filter((p) => (st.showLocal || p.public)
      && (!f || [p.port, p.proto, WELL_KNOWN[p.port], ownerText(p), ...p.addresses].some((x) => String(x || '').toLowerCase().includes(f))));
    const program = (p) => { const x = p.processes.find((y) => !(p.container && y.name === 'docker-proxy')); return p.container || (x && (x.app || x.name)); };
    list = sorter.order(list, {
      Port: (p) => p.port,
      'Used for': (p) => WELL_KNOWN[p.port],
      Program: program,
      'Reachable from': (p) => (p.public ? 'Network' : 'This server only'),
      'Listening on': (p) => p.addresses.map(addrLabel).join(', '),
      'Connected now': (p) => (p.proto === 'tcp' ? p.connections : null),
    });

    const open = all.filter((p) => p.public).length;
    const conns = all.reduce((n, p) => n + p.connections, 0);
    const sum = q('.dk-summary');
    sum.textContent = '';
    if (st.report) {
      for (const [label, value, cls, tip] of [
        ['Open ports', all.length, '', 'Every port a program is waiting on'],
        ['Open to the network', open, open ? 'warn' : '', 'Other computers can try to connect to these'],
        ['Server-only', all.length - open, '', 'Only programs on the server itself can use these'],
        ['Connected now', conns, 'ok', 'Open connections to these ports right now'],
      ]) {
        const c = el('div', `dk-chip ${cls}`);
        c.title = tip;
        c.append(el('span', '', label), el('b', '', String(value)));
        sum.appendChild(c);
      }
    }

    tbody.textContent = '';
    for (const p of list) {
      const tr = el('tr');
      const port = el('div', 'pt-port');
      port.append(el('b', '', String(p.port)));
      if (p.proto !== 'tcp') port.append(el('span', 'pt-proto', p.proto.toUpperCase()));

      // App name first (project folder or service), then the program, then its command line.
      const owner = el('div', 'pt-owner');
      const names = el('div', 'pt-names');
      if (p.container) {
        const b = el('span', 'pt-container', p.container);
        b.title = 'Docker container';
        names.append(b);
      }
      let command = '';
      for (const x of p.processes) {
        // docker-proxy just forwards to a container already named above.
        if (p.container && x.name === 'docker-proxy') continue;
        const s = el('span', 'pt-proc');
        s.append(el('b', '', x.app || x.name));
        if (x.app) s.append(el('span', 'pt-procname', x.name));
        s.title = [
          x.app && `App: ${x.app}`, `Program: ${x.name}`, x.service && `Service: ${x.service}`,
          x.cwd && `Folder: ${x.cwd}`, x.command && `Command: ${x.command}`, x.pids.length && `Process ID ${x.pids.join(', ')}`,
        ].filter(Boolean).join('\n');
        names.append(s);
        if (!command && x.command && x.command !== x.name) command = x.command;
      }
      if (!names.childNodes.length) {
        const s = el('span', 'dk-dim', '—');
        s.title = 'This program belongs to another user, so its name is hidden.';
        names.append(s);
      }
      owner.append(names);
      if (command) {
        const c = el('div', 'pt-cmd', command);
        c.title = command;
        owner.append(c);
      }

      const reach = el('div', 'pt-reachbox');
      reach.append(el('span', p.public ? 'pt-reach pub' : 'pt-reach', p.public ? 'Network' : 'This server only'));
      // Network ports: try to connect from this PC (firewalls in between show here).
      if (p.public && p.proto === 'tcp') {
        const t = st.tested[p.port];
        const b = el('button', `pt-test ${t || ''}`, t === 'testing' ? 'Testing…' : t === 'open' ? 'Reachable from this PC' : t === 'closed' ? 'Blocked from this PC' : 'Test from this PC');
        b.dataset.port = p.port;
        b.title = t === 'closed' ? 'This PC could not connect: a firewall may be in the way, or the program only accepts some addresses. Click to try again.'
          : 'Try to connect to this port from this PC. Nothing is sent once connected.';
        reach.append(b);
      }
      const conn = p.proto !== 'tcp' ? '' : p.connections
        ? `${p.connections}${p.clients > 1 || p.connections > 1 ? ` from ${p.clients} ${p.clients === 1 ? 'address' : 'addresses'}` : ''}`
        : '0';
      tr.append(
        td(port, 'pt-col-port'),
        td(WELL_KNOWN[p.port] || '', 'dk-dim'),
        td(owner, 'col-name'),
        td(reach, '', p.public ? 'Other computers can try to connect to this port' : 'Only programs on the server itself can connect'),
        td([...new Set(p.addresses.map(addrLabel))].join(', '), 'pt-col-addr dk-dim mono', p.addresses.join('\n')),
        td(conn, `pt-col-conn ${p.connections ? '' : 'dk-dim'}`),
      );
      tbody.appendChild(tr);
    }

    if (st.error) {
      showMsg(st.error, 'err');
      q('.fx-msg').textContent = 'Could not read the ports';
    } else if (!st.report) {
      showMsg('Loading…');
      q('.fx-msg').textContent = '';
    } else {
      if (!list.length) {
        showMsg(f ? 'Nothing matches the filter.' : all.length ? 'No port is open to the network. Tick "Server-only" to see the rest.' : 'No open ports.');
      }
      q('.fx-msg').textContent = st.report.hiddenOwners
        ? 'Programs shown as “—” belong to another user (often root), so their names are hidden.'
        : `${all.length} open ports`;
    }
    q('.dk-updated').textContent = st.updated ? `Updated ${new Date(st.updated).toLocaleTimeString()}` : '';
  }

  q('[data-act=refresh]').onclick = () => refresh().then(schedule);
  tbody.addEventListener('click', async (e) => {
    const b = e.target.closest('.pt-test');
    if (!b || st.tested[b.dataset.port] === 'testing') return;
    const port = Number(b.dataset.port);
    st.tested[port] = 'testing';
    render();
    let ok = false;
    try { ok = await api.portReach(pane.id, port); } catch { ok = false; }
    st.tested[port] = ok ? 'open' : 'closed';
    render();
  });
  q('.pt-local').onchange = () => {
    st.showLocal = q('.pt-local').checked;
    localStorage.setItem('sc.portsLocal', st.showLocal ? '1' : '0');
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
    show() { st.visible = true; widths.apply(); refresh().then(schedule); },
    hide() { st.visible = false; clearTimeout(st.timer); },
    reset() {
      Object.assign(st, { report: null, error: null, updated: 0, tested: {} });
      render();
      if (st.visible) refresh().then(schedule);
    },
  };
}
