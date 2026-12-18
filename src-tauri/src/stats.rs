//! Live server stats. A small shell loop runs on the server over one SSH
//! exec channel and prints one block of `#KEY value` lines per second, ended
//! by `#END`. It only reads /proc and /sys, so it needs no extra packages and
//! no root.

use serde::Serialize;
use std::collections::HashMap;

pub const REMOTE_STATS_SCRIPT: &str = r##"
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
"##;

/// One parsed block, before CPU % is worked out.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Sample {
    pub cpu_times: Option<Vec<u64>>,
    pub mem: HashMap<String, u64>,
    pub gpu: Option<HashMap<String, f64>>,
    pub cpu_temp: Option<f64>,
    pub battery: Option<Battery>,
    pub load: Option<[f64; 3]>,
    pub uptime: Option<f64>,
    pub nproc: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Battery {
    pub percent: f64,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Used {
    pub used: u64,
    pub total: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuView {
    pub busy: Option<f64>,
    pub vram_used: Option<u64>,
    pub vram_total: Option<u64>,
    pub gtt_used: Option<u64>,
    pub gtt_total: Option<u64>,
    pub temp: Option<f64>,
}

/// What the window shows. Field names match the old JavaScript version.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsView {
    pub cpu: Option<f64>,
    pub cpu_temp: Option<f64>,
    pub cores: Option<u32>,
    pub load: Option<[f64; 3]>,
    pub mem: Used,
    pub swap: Used,
    pub gpu: Option<GpuView>,
    pub battery: Option<Battery>,
    pub uptime: Option<f64>,
}

pub fn parse_block(text: &str) -> Sample {
    let mut s = Sample::default();
    for line in text.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix('#') else { continue };
        let (key, val) = match rest.split_once(char::is_whitespace) {
            Some((k, v)) => (k, v.trim()),
            None => (rest, ""),
        };
        let parts: Vec<&str> = val.split_whitespace().collect();
        match key {
            "CPU" => {
                // "cpu  user nice system idle iowait irq softirq steal ..."
                if parts.first() == Some(&"cpu") {
                    s.cpu_times = Some(parts[1..].iter().map(|p| p.parse().unwrap_or(0)).collect());
                }
            }
            "MEM" if parts.len() >= 2 => {
                if let Ok(kb) = parts[1].parse::<u64>() {
                    s.mem.insert(parts[0].trim_end_matches(':').to_string(), kb * 1024);
                }
            }
            "GPU" if parts.len() >= 2 => {
                if let Ok(v) = parts[1].parse::<f64>() {
                    s.gpu.get_or_insert_with(HashMap::new).insert(parts[0].to_string(), v);
                }
            }
            "CPUTEMP" => s.cpu_temp = parts.first().and_then(|p| p.parse::<f64>().ok()).map(|v| v / 1000.0),
            "BAT" => {
                if let Some(Ok(p)) = parts.first().map(|p| p.parse::<f64>()) {
                    let status = parts[1..].join(" ");
                    s.battery = Some(Battery {
                        percent: p,
                        status: if status.is_empty() { "Unknown".into() } else { status },
                    });
                }
            }
            "LOAD" if parts.len() >= 3 => {
                let n: Vec<f64> = parts[..3].iter().filter_map(|p| p.parse().ok()).collect();
                if n.len() == 3 {
                    s.load = Some([n[0], n[1], n[2]]);
                }
            }
            "UP" => s.uptime = parts.first().and_then(|p| p.parse().ok()),
            "NPROC" => s.nproc = parts.first().and_then(|p| p.parse().ok()).filter(|n| *n > 0),
            _ => {}
        }
    }
    s
}

/// CPU % from the difference between two /proc/stat samples.
pub fn cpu_percent(prev: Option<&[u64]>, cur: Option<&[u64]>) -> Option<f64> {
    let (prev, cur) = (prev?, cur?);
    let at = |t: &[u64], i: usize| t.get(i).copied().unwrap_or(0);
    let idle = |t: &[u64]| at(t, 3) + at(t, 4); // idle + iowait
    let total = |t: &[u64]| (0..8).map(|i| at(t, i)).sum::<u64>(); // exclude guest columns
    let dt = total(cur) as i128 - total(prev) as i128;
    if dt <= 0 {
        return None;
    }
    let didle = idle(cur) as i128 - idle(prev) as i128;
    Some((100.0 * (dt - didle) as f64 / dt as f64).clamp(0.0, 100.0))
}

pub fn to_view(sample: &Sample, prev: Option<&Sample>) -> StatsView {
    let m = |k: &str| sample.mem.get(k).copied().unwrap_or(0);
    let gpu = sample.gpu.as_ref().map(|g| {
        let int = |k: &str| g.get(k).map(|v| *v as u64);
        GpuView {
            busy: g.get("busy").copied(),
            vram_used: int("vram_used"),
            vram_total: int("vram_total"),
            gtt_used: int("gtt_used"),
            gtt_total: int("gtt_total"),
            temp: g.get("temp").map(|t| t / 1000.0),
        }
    });
    StatsView {
        cpu: cpu_percent(prev.and_then(|p| p.cpu_times.as_deref()), sample.cpu_times.as_deref()),
        cpu_temp: sample.cpu_temp,
        cores: sample.nproc,
        load: sample.load,
        mem: Used { used: m("MemTotal").saturating_sub(m("MemAvailable")), total: m("MemTotal") },
        swap: Used { used: m("SwapTotal").saturating_sub(m("SwapFree")), total: m("SwapTotal") },
        gpu,
        battery: sample.battery.clone(),
        uptime: sample.uptime,
    }
}

/// Streaming splitter: feed raw stdout chunks, get every complete block back.
#[derive(Default)]
pub struct BlockReader {
    buf: String,
}

impl BlockReader {
    pub fn feed(&mut self, chunk: &[u8]) -> Vec<String> {
        self.buf.push_str(&String::from_utf8_lossy(chunk));
        let mut out = Vec::new();
        while let Some(i) = self.buf.find("#END") {
            out.push(self.buf[..i].to_string());
            self.buf.drain(..i + 4);
        }
        if self.buf.len() > 1 << 16 {
            // Guard against junk without a marker.
            let cut = self.buf.len() - 4096;
            let cut = (cut..self.buf.len()).find(|i| self.buf.is_char_boundary(*i)).unwrap_or(0);
            self.buf.drain(..cut);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Shape of what a Ryzen 5 4500U laptop prints.
    const BLOCK_A: &str = "
#CPU cpu  1000 0 500 8000 100 0 0 0 0 0
#MEM MemTotal: 7445000
#MEM MemAvailable: 6900000
#MEM SwapTotal: 4194300
#MEM SwapFree: 4194300
#GPU busy 12
#GPU vram_used 134217728
#GPU vram_total 536870912
#GPU temp 41000
#CPUTEMP 47250
#BAT 100 Full
#LOAD 0.12 0.30 0.25 1/300 999
#UP 12345.67 40000.00
#NPROC 6
";

    fn block_b() -> String {
        BLOCK_A.replace("cpu  1000 0 500 8000 100", "cpu  1300 0 600 8550 150")
    }

    #[test]
    fn parses_a_block() {
        let s = parse_block(BLOCK_A);
        assert_eq!(&s.cpu_times.as_ref().unwrap()[..4], &[1000, 0, 500, 8000]);
        assert_eq!(s.mem["MemTotal"], 7445000 * 1024);
        assert_eq!(s.gpu.as_ref().unwrap()["busy"], 12.0);
        assert_eq!(s.cpu_temp, Some(47.25));
        assert_eq!(s.battery, Some(Battery { percent: 100.0, status: "Full".into() }));
        assert_eq!(s.nproc, Some(6));
        assert_eq!(s.load, Some([0.12, 0.30, 0.25]));
    }

    #[test]
    fn cpu_percent_from_deltas() {
        // busy delta = 300+100 = 400, idle delta = 550+50 = 600 -> 40%
        let a = parse_block(BLOCK_A);
        let v = to_view(&parse_block(&block_b()), Some(&a));
        assert_eq!(v.cpu.unwrap().round(), 40.0);
        assert_eq!(to_view(&a, None).cpu, None);
        assert_eq!(cpu_percent(Some(&[1, 1, 1, 1]), Some(&[1, 1, 1, 1])), None);
    }

    #[test]
    fn view_numbers() {
        let v = to_view(&parse_block(BLOCK_A), None);
        assert_eq!(v.mem.used, (7445000 - 6900000) * 1024);
        assert_eq!(v.swap.used, 0);
        let g = v.gpu.unwrap();
        assert_eq!(g.vram_total, Some(536870912));
        assert_eq!(g.temp, Some(41.0));
        assert_eq!(v.cores, Some(6));
    }

    #[test]
    fn no_gpu_and_no_battery() {
        let text: String = BLOCK_A
            .lines()
            .filter(|l| !l.starts_with("#GPU") && !l.starts_with("#BAT"))
            .map(|l| format!("{l}\n"))
            .collect();
        let v = to_view(&parse_block(&text), None);
        assert!(v.gpu.is_none());
        assert!(v.battery.is_none());
    }

    #[test]
    fn json_shape_matches_ui() {
        let v = to_view(&parse_block(BLOCK_A), None);
        let j = serde_json::to_value(&v).unwrap();
        assert!(j["gpu"]["vramTotal"].is_number());
        assert!(j["cpuTemp"].is_number());
        assert!(j["mem"]["used"].is_number());
        assert!(j["cpu"].is_null());
    }

    #[test]
    fn block_reader_handles_split_chunks() {
        let all = format!("{BLOCK_A}#END\n{}#END\n", block_b());
        let mut r = BlockReader::default();
        let mut got = Vec::new();
        for chunk in all.as_bytes().chunks(7) {
            got.extend(r.feed(chunk).into_iter().map(|b| parse_block(&b)));
        }
        assert_eq!(got.len(), 2);
        assert_eq!(got[1].cpu_times.as_ref().unwrap()[0], 1300);
    }
}
