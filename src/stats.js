'use strict';

// Shell loop run on the server over one SSH exec channel. It prints one
// block of "#KEY value" lines per second, ended by "#END". Only reads
// /proc and /sys, so it needs no extra packages and no root.
const REMOTE_STATS_SCRIPT = String.raw`
while :; do
  echo "#CPU $(head -n1 /proc/stat)"
  awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {print "#MEM " $1 " " $2}' /proc/meminfo
  for d in /sys/class/drm/card[0-9]*/device; do
    [ -r "$d/gpu_busy_percent" ] || continue
    echo "#GPU busy $(cat "$d/gpu_busy_percent")"
    [ -r "$d/mem_info_vram_used" ] && echo "#GPU vram_used $(cat "$d/mem_info_vram_used")"
    [ -r "$d/mem_info_vram_total" ] && echo "#GPU vram_total $(cat "$d/mem_info_vram_total")"
    [ -r "$d/mem_info_gtt_used" ] && echo "#GPU gtt_used $(cat "$d/mem_info_gtt_used")"
    [ -r "$d/mem_info_gtt_total" ] && echo "#GPU gtt_total $(cat "$d/mem_info_gtt_total")"
    for h in "$d"/hwmon/hwmon*; do
      [ -r "$h/temp1_input" ] && echo "#GPU temp $(cat "$h/temp1_input")" && break
    done
    break
  done
  for h in /sys/class/hwmon/hwmon*; do
    case "$(cat "$h/name" 2>/dev/null)" in
      k10temp|coretemp|zenpower) [ -r "$h/temp1_input" ] && echo "#CPUTEMP $(cat "$h/temp1_input")" && break ;;
    esac
  done
  for b in /sys/class/power_supply/BAT*; do
    [ -r "$b/capacity" ] && echo "#BAT $(cat "$b/capacity") $(cat "$b/status" 2>/dev/null)" && break
  done
  echo "#LOAD $(cat /proc/loadavg)"
  echo "#UP $(cut -d' ' -f1 /proc/uptime)"
  echo "#NPROC $(nproc 2>/dev/null || echo 0)"
  echo "#END"
  sleep 1
done
`;

// Parse one block (lines between two #END markers) into a raw sample.
function parseBlock(text) {
  const s = { mem: {}, gpu: null, cpuTemp: null, battery: null, load: null, uptime: null, nproc: null, cpuTimes: null };
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^#(\w+)\s*(.*)$/);
    if (!m) continue;
    const [, key, rest] = m;
    const parts = rest.split(/\s+/);
    switch (key) {
      case 'CPU':
        // "cpu  user nice system idle iowait irq softirq steal ..."
        if (parts[0] === 'cpu') s.cpuTimes = parts.slice(1).map(Number);
        break;
      case 'MEM':
        s.mem[parts[0].replace(':', '')] = Number(parts[1]) * 1024; // kB -> bytes
        break;
      case 'GPU':
        s.gpu = s.gpu || {};
        s.gpu[parts[0]] = Number(parts[1]);
        break;
      case 'CPUTEMP':
        s.cpuTemp = Number(parts[0]) / 1000;
        break;
      case 'BAT':
        s.battery = { percent: Number(parts[0]), status: parts.slice(1).join(' ') || 'Unknown' };
        break;
      case 'LOAD':
        s.load = parts.slice(0, 3).map(Number);
        break;
      case 'UP':
        s.uptime = Number(parts[0]);
        break;
      case 'NPROC':
        s.nproc = Number(parts[0]) || null;
        break;
    }
  }
  return s;
}

// CPU % from the difference between two /proc/stat samples.
function cpuPercent(prev, cur) {
  if (!prev || !cur) return null;
  const idle = (t) => (t[3] || 0) + (t[4] || 0); // idle + iowait
  const total = (t) => t.slice(0, 8).reduce((a, b) => a + (b || 0), 0); // exclude guest columns
  const dt = total(cur) - total(prev);
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, (100 * (dt - (idle(cur) - idle(prev)))) / dt));
}

// Turn a raw sample (plus the previous one) into what the UI shows.
function toView(sample, prevSample) {
  const m = sample.mem;
  const memTotal = m.MemTotal || 0;
  const memUsed = memTotal - (m.MemAvailable || 0);
  const swapTotal = m.SwapTotal || 0;
  const swapUsed = swapTotal - (m.SwapFree || 0);
  let gpu = null;
  if (sample.gpu) {
    const g = sample.gpu;
    gpu = {
      busy: Number.isFinite(g.busy) ? g.busy : null,
      vramUsed: g.vram_used ?? null,
      vramTotal: g.vram_total ?? null,
      gttUsed: g.gtt_used ?? null,
      gttTotal: g.gtt_total ?? null,
      temp: Number.isFinite(g.temp) ? g.temp / 1000 : null,
    };
  }
  return {
    cpu: cpuPercent(prevSample && prevSample.cpuTimes, sample.cpuTimes),
    cpuTemp: sample.cpuTemp,
    cores: sample.nproc,
    load: sample.load,
    mem: { used: memUsed, total: memTotal },
    swap: { used: swapUsed, total: swapTotal },
    gpu,
    battery: sample.battery,
    uptime: sample.uptime,
  };
}

// Streaming splitter: feed raw stdout chunks, get a callback per block.
function createBlockReader(onBlock) {
  let buf = '';
  return (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('#END')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 4);
      onBlock(block);
    }
    if (buf.length > 1 << 16) buf = buf.slice(-4096); // guard against junk
  };
}

module.exports = { REMOTE_STATS_SCRIPT, parseBlock, cpuPercent, toView, createBlockReader };
