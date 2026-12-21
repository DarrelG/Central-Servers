//! Extra numbers for the Monitor app: the programs using the most CPU
//! or memory, and how full each disk is. One fixed command (`ps` and `df`), run as the
//! logged-in user, only while the Monitor window is on screen.

use crate::ssh::SshSession;
use serde::Serialize;
use std::time::Duration;

const SEP: &str = "@@SC-SYS@@";

pub fn command() -> String {
    format!(
        "for by in pcpu rss; do LC_ALL=C ps -eo pid=,user=,pcpu=,pmem=,rss=,comm= --sort=-$by 2>/dev/null | head -n 12; done; echo '{SEP}'; \
         LC_ALL=C df -PkT -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null; true"
    )
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub user: String,
    pub cpu: f64,
    pub mem: f64,
    /// Memory in use, in bytes.
    pub rss: u64,
    pub name: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Disk {
    pub mount: String,
    pub device: String,
    pub kind: String,
    /// Sizes in bytes.
    pub total: u64,
    pub used: u64,
    pub free: u64,
}

#[derive(Debug, Serialize, Default)]
pub struct Overview {
    pub procs: Vec<Proc>,
    pub disks: Vec<Disk>,
}

fn parse_proc(line: &str) -> Option<Proc> {
    let mut w = line.split_whitespace();
    let pid = w.next()?.parse().ok()?;
    let user = w.next()?.to_string();
    let cpu = w.next()?.parse().ok()?;
    let mem = w.next()?.parse().ok()?;
    let rss: u64 = w.next()?.parse().ok()?;
    let name = w.collect::<Vec<_>>().join(" ");
    (!name.is_empty()).then(|| Proc { pid, user, cpu, mem, rss: rss * 1024, name })
}

fn parse_disk(line: &str) -> Option<Disk> {
    let w: Vec<&str> = line.split_whitespace().collect();
    if w.len() < 7 {
        return None;
    }
    let total: u64 = w[2].parse().ok()?;
    let used: u64 = w[3].parse().ok()?;
    let free: u64 = w[4].parse().ok()?;
    if total == 0 {
        return None;
    }
    Some(Disk { mount: w[6..].join(" "), device: w[0].into(), kind: w[1].into(), total: total * 1024, used: used * 1024, free: free * 1024 })
}

pub fn parse(out: &str) -> Overview {
    let (procs, disks) = out.split_once(SEP).unwrap_or((out, ""));
    let mut disks: Vec<Disk> = disks.lines().skip_while(|l| l.trim().is_empty()).skip(1).filter_map(parse_disk).collect();
    // The same disk mounted twice (bind mounts) shows once.
    let mut seen = std::collections::HashSet::new();
    disks.retain(|d| !d.mount.starts_with("/snap/") && (d.device == "none" || seen.insert(d.device.clone())));
    // A program that is busy in both ways is listed twice: once is enough.
    let mut pids = std::collections::HashSet::new();
    let procs = procs.lines().filter_map(parse_proc).filter(|p| pids.insert(p.pid)).collect();
    Overview { procs, disks }
}

pub async fn read(session: &SshSession) -> Result<Overview, String> {
    let out = session.run(&command(), Duration::from_secs(15), 1 << 20).await?;
    Ok(parse(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_programs_and_disks() {
        let out = "\
  901 root      12.5  1.2  20480 sshd
 4242 ubuntu     3.0 10.5 1048576 node server
    1 root       0.0  0.1   9000 systemd
 4242 ubuntu     3.0 10.5 1048576 node server
@@SC-SYS@@
Filesystem     Type 1024-blocks     Used Available Capacity Mounted on
/dev/sda1      ext4    41152736 20576368  18476752      53% /
/dev/sda1      ext4    41152736 20576368  18476752      53% /var/lib/docker/x
/dev/sdb1      xfs    104857600 10485760  94371840      10% /mnt/my data
/dev/loop0  squashfs      1000     1000         0     100% /snap/core/1
";
        let o = parse(out);
        assert_eq!(o.procs.len(), 3);
        assert_eq!(o.procs[0], Proc { pid: 901, user: "root".into(), cpu: 12.5, mem: 1.2, rss: 20480 * 1024, name: "sshd".into() });
        assert_eq!(o.procs[1].name, "node server");
        assert_eq!(o.disks.len(), 2);
        assert_eq!(o.disks[0].mount, "/");
        assert_eq!(o.disks[0].total, 41152736 * 1024);
        assert_eq!(o.disks[1].mount, "/mnt/my data");
        assert_eq!(o.disks[1].kind, "xfs");
    }

    #[test]
    fn command_is_fixed() {
        let c = command();
        assert!(c.contains("ps -eo pid=,user=,pcpu=,pmem=,rss=,comm= --sort=-$by") && c.starts_with("for by in pcpu rss; do ") && c.contains("df -PkT"));
    }
}
