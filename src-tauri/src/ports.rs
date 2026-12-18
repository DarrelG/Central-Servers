//! The Ports app: which ports on the server are open (listening), which
//! program or Docker container owns each, who can reach it, and how many
//! connections it has right now.
//!
//! One fixed command, run as the logged-in user (no sudo): `ss` for listening
//! sockets and for open TCP connections, then `docker ps` (if Docker is there)
//! to name the containers behind published ports. Without root, `ss` hides the
//! names of programs that belong to other users; that is reported, not forced.

use crate::ssh::SshSession;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::Duration;

const SEP: &str = "@@SC-PORTS@@";

pub fn command() -> String {
    format!(
        "command -v ss >/dev/null 2>&1 || {{ echo 'ss: command not found' >&2; exit 127; }}; \
         L=$(LC_ALL=C ss -tulnp); printf '%s\n' \"$L\"; echo '{SEP}'; LC_ALL=C ss -tn; echo '{SEP}'; \
         command -v docker >/dev/null 2>&1 && docker ps --format '{{{{.Names}}}}\t{{{{.Ports}}}}' 2>/dev/null; echo '{SEP}'; \
         for p in $(printf '%s\n' \"$L\" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -un | head -n 200); do \
         [ -r /proc/$p/cmdline ] || continue; \
         printf '%s\t%s\t%s\t%s\n' \"$p\" \"$(readlink /proc/$p/cwd 2>/dev/null)\" \
         \"$(tr '\\0\\t\\n' '   ' < /proc/$p/cmdline 2>/dev/null)\" \
         \"$(grep -o '[^/]*\\.service' /proc/$p/cgroup 2>/dev/null | tail -n 1)\"; \
         done; true"
    )
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Process {
    pub name: String,
    pub pids: Vec<u32>,
    /// What the program is: its service or project name, when it can be told.
    pub app: Option<String>,
    /// The full command line, its working folder and its systemd service.
    /// Read from /proc, so only for the user's own programs.
    pub command: Option<String>,
    pub cwd: Option<String>,
    pub service: Option<String>,
}

/// What /proc says about one process.
#[derive(Debug, Clone, Default, PartialEq)]
struct ProcInfo {
    cwd: String,
    command: String,
    service: String,
}

/// Lines of "pid TAB cwd TAB command TAB service".
fn parse_procs(text: &str) -> HashMap<u32, ProcInfo> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let f: Vec<&str> = line.split('\t').collect();
        let Some(Ok(pid)) = f.first().map(|p| p.trim().parse::<u32>()) else { continue };
        let get = |i: usize| f.get(i).map(|x| x.trim().to_string()).unwrap_or_default();
        map.insert(pid, ProcInfo { cwd: get(1), command: get(2), service: get(3) });
    }
    map
}

/// Folder names that say nothing about which app it is.
const GENERIC_DIRS: &[&str] = &[
    "current", "releases", "release", "src", "source", "bin", "sbin", "build", "dist", "out", "target", "app", "server",
    "public", "tmp", "lib", "opt", "srv", "var", "www", "html", "usr", "local", "home", "root", "data",
];

/// A name for the app behind a process: its systemd service, the name Puma
/// and similar servers put in their title ("puma 6.4 (tcp://...) [shop]"),
/// or the project folder it runs in.
fn app_name(info: &ProcInfo) -> Option<String> {
    let svc = info.service.trim_end_matches(".service");
    if !svc.is_empty() && !svc.starts_with("user@") {
        return Some(svc.to_string());
    }
    if let Some((_, n)) = info.command.trim_end().strip_suffix(']').and_then(|c| c.rsplit_once('[')) {
        if !n.is_empty() && !n.contains(' ') && n.len() <= 60 {
            return Some(n.to_string());
        }
    }
    let parts: Vec<&str> = info.cwd.split('/').filter(|s| !s.is_empty()).collect();
    // /home/<user> itself is not a project.
    let stop = if parts.first() == Some(&"home") { 2 } else { 0 };
    parts
        .iter()
        .enumerate()
        .rev()
        .take_while(|(i, _)| *i >= stop)
        .map(|(_, d)| *d)
        .find(|d| !GENERIC_DIRS.contains(d) && !d.chars().all(|c| c.is_ascii_digit() || c == '.' || c == '-' || c == '_'))
        .map(str::to_string)
}

/// "/usr/bin/ruby bin/rails s" -> "ruby bin/rails s"
fn short_command(cmd: &str) -> String {
    let cmd = cmd.trim();
    let (first, rest) = cmd.split_once(' ').unwrap_or((cmd, ""));
    let first = first.rsplit('/').next().unwrap_or(first);
    let out = if rest.is_empty() { first.to_string() } else { format!("{first} {rest}") };
    out.chars().take(500).collect()
}

/// One open port: every address it listens on is folded into one row.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    pub proto: String,
    pub port: u16,
    pub addresses: Vec<String>,
    /// Reachable from other machines (not only from the server itself).
    pub public: bool,
    pub processes: Vec<Process>,
    pub container: Option<String>,
    /// Open TCP connections to this port, and from how many addresses.
    pub connections: u32,
    pub clients: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub ports: Vec<Port>,
    /// Some programs are not named: they belong to other users.
    pub hidden_owners: bool,
}

/// One `ss` line, whatever columns it has: [Netid] [State] Recv-Q Send-Q Local Peer [Process].
#[derive(Debug, PartialEq)]
struct Line<'a> {
    netid: Option<&'a str>,
    state: Option<&'a str>,
    local: &'a str,
    peer: &'a str,
    process: String,
}

fn parse_line(line: &str) -> Option<Line<'_>> {
    let t: Vec<&str> = line.split_whitespace().collect();
    // The queue sizes are the first two numbers in a row.
    let i = (0..t.len().saturating_sub(3)).find(|&i| t[i].parse::<u64>().is_ok() && t[i + 1].parse::<u64>().is_ok())?;
    let (mut netid, mut state) = (None, None);
    for w in &t[..i] {
        if matches!(w.to_ascii_lowercase().as_str(), "tcp" | "udp" | "tcp6" | "udp6") {
            netid = Some(*w);
        } else {
            state = Some(*w);
        }
    }
    Some(Line { netid, state, local: t[i + 2], peer: t[i + 3], process: t[i + 4..].join(" ") })
}

/// "127.0.0.53%lo:53" -> ("127.0.0.53%lo", 53); "[::]:22" and ":::22" -> ("::", 22); "*:68" -> ("*", 68).
fn split_addr(s: &str) -> Option<(String, u16)> {
    let (addr, port) = s.rsplit_once(':')?;
    let port = port.parse().ok()?;
    let addr = addr.trim_start_matches('[').replace(']', "");
    Some((if addr.is_empty() { "::".into() } else { addr }, port))
}

fn is_loopback(addr: &str) -> bool {
    let a = addr.split('%').next().unwrap_or(addr);
    a.starts_with("127.") || a == "::1" || a.starts_with("::ffff:127.") || a == "localhost"
}

/// users:(("nginx",pid=10,fd=6),("nginx",pid=11,fd=6)) -> [nginx 10 11]
fn parse_users(s: &str) -> Vec<Process> {
    let mut out: Vec<Process> = Vec::new();
    for part in s.split("((").skip(1).flat_map(|p| p.split("),(")) {
        let mut name = None;
        let mut pid = None;
        for f in part.split(',') {
            let f = f.trim_end_matches(')');
            if let Some(n) = f.strip_prefix('"').and_then(|n| n.strip_suffix('"')) {
                name = Some(n.to_string());
            } else if let Some(p) = f.strip_prefix("pid=") {
                pid = p.parse().ok();
            }
        }
        let Some(name) = name else { continue };
        match out.iter_mut().find(|p| p.name == name) {
            Some(p) => {
                if let Some(pid) = pid {
                    if !p.pids.contains(&pid) {
                        p.pids.push(pid)
                    }
                }
            }
            None => out.push(Process {
                name,
                pids: pid.into_iter().collect(),
                app: None,
                command: None,
                cwd: None,
                service: None,
            }),
        }
    }
    out
}

/// "web\t0.0.0.0:8080->80/tcp, :::8080->80/tcp" -> {(tcp, 8080): web}
fn docker_ports(text: &str) -> HashMap<(String, u16), String> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let Some((name, ports)) = line.split_once('\t') else { continue };
        for part in ports.split(',').map(str::trim) {
            let Some((host, inner)) = part.split_once("->") else { continue };
            let proto = inner.rsplit_once('/').map(|(_, p)| p).unwrap_or("tcp").to_string();
            let range = host.rsplit_once(':').map(|(_, p)| p).unwrap_or(host);
            let (a, b) = range.split_once('-').unwrap_or((range, range));
            let (Ok(a), Ok(b)) = (a.parse::<u16>(), b.parse::<u16>()) else { continue };
            for p in a..=b.min(a.saturating_add(1000)) {
                map.insert((proto.clone(), p), name.to_string());
            }
        }
    }
    map
}

pub fn parse(out: &str) -> Report {
    let mut parts = out.split(SEP);
    let listen = parts.next().unwrap_or("");
    let conns = parts.next().unwrap_or("");
    let docker = docker_ports(parts.next().unwrap_or(""));
    let procs = parse_procs(parts.next().unwrap_or(""));

    let mut rows: BTreeMap<(u16, String), Port> = BTreeMap::new();
    for l in listen.lines().filter_map(parse_line) {
        let Some((addr, port)) = split_addr(l.local) else { continue };
        let proto = l.netid.unwrap_or("tcp").trim_end_matches('6').to_ascii_lowercase();
        let row = rows.entry((port, proto.clone())).or_insert_with(|| Port {
            proto: proto.clone(),
            port,
            addresses: vec![],
            public: false,
            processes: vec![],
            container: docker.get(&(proto.clone(), port)).cloned(),
            connections: 0,
            clients: 0,
        });
        if !row.addresses.contains(&addr) {
            row.public |= !is_loopback(&addr);
            row.addresses.push(addr);
        }
        for p in parse_users(&l.process) {
            match row.processes.iter_mut().find(|x| x.name == p.name) {
                Some(x) => {
                    for id in p.pids {
                        if !x.pids.contains(&id) {
                            x.pids.push(id)
                        }
                    }
                }
                None => row.processes.push(p),
            }
        }
    }

    // Established connections whose local side is one of the open TCP ports.
    let mut peers: HashMap<u16, HashSet<String>> = HashMap::new();
    for l in conns.lines().filter_map(parse_line) {
        if !l.state.is_some_and(|s| s.eq_ignore_ascii_case("ESTAB")) {
            continue;
        }
        let (Some((_, port)), Some((peer, _))) = (split_addr(l.local), split_addr(l.peer)) else { continue };
        if let Some(row) = rows.get_mut(&(port, "tcp".into())) {
            row.connections += 1;
            peers.entry(port).or_default().insert(peer);
        }
    }
    for (port, set) in peers {
        if let Some(row) = rows.get_mut(&(port, "tcp".into())) {
            row.clients = set.len() as u32;
        }
    }

    let mut ports: Vec<Port> = rows.into_values().collect();
    // Name the app behind each program from its first process /proc could read.
    for proc_ in ports.iter_mut().flat_map(|p| p.processes.iter_mut()) {
        let mut pids = proc_.pids.clone();
        pids.sort_unstable();
        let Some(info) = pids.iter().find_map(|id| procs.get(id)) else { continue };
        proc_.app = app_name(info).filter(|a| *a != proc_.name);
        proc_.command = Some(short_command(&info.command)).filter(|c| !c.is_empty());
        proc_.cwd = Some(info.cwd.clone()).filter(|c| !c.is_empty());
        proc_.service = Some(info.service.trim_end_matches(".service").to_string()).filter(|s| !s.is_empty() && !s.starts_with("user@"));
    }
    let hidden_owners = ports.iter().any(|p| p.processes.is_empty() && p.container.is_none());
    Report { ports, hidden_owners }
}

pub async fn list(session: &SshSession) -> Result<Report, String> {
    let out = session.run(&command(), Duration::from_secs(15), 8 << 20).await?;
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status == Some(127) || stderr.contains("ss: command not found") {
        return Err("The 'ss' tool is missing on this server. On the server, run: sudo apt install iproute2".into());
    }
    if out.status != Some(0) {
        let first = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("The server did not answer.");
        return Err(first.trim().chars().take(300).collect());
    }
    Ok(parse(&String::from_utf8_lossy(&out.stdout)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "\
Netid State  Recv-Q Send-Q  Local Address:Port   Peer Address:Port Process
udp   UNCONN 0      0       127.0.0.53%lo:53          0.0.0.0:*
tcp   LISTEN 0      4096    127.0.0.53%lo:53          0.0.0.0:*
tcp   LISTEN 0      128           0.0.0.0:22          0.0.0.0:*    users:((\"sshd\",pid=901,fd=3))
tcp   LISTEN 0      128              [::]:22             [::]:*    users:((\"sshd\",pid=901,fd=4))
tcp   LISTEN 0      511           0.0.0.0:80          0.0.0.0:*    users:((\"nginx\",pid=1200,fd=6),(\"nginx\",pid=1201,fd=6))
tcp   LISTEN 0      4096          0.0.0.0:8080        0.0.0.0:*
tcp   LISTEN 0      4096             [::]:8080           [::]:*
tcp   LISTEN 0      4096        127.0.0.1:5432        0.0.0.0:*
tcp   LISTEN 0      511         127.0.0.1:3000        0.0.0.0:*    users:((\"node\",pid=4242,fd=20))
@@SC-PORTS@@
State Recv-Q Send-Q   Local Address:Port    Peer Address:Port Process
ESTAB 0      0          192.0.2.10:22         198.51.100.5:51234
ESTAB 0      52         192.0.2.10:22         198.51.100.5:51240
ESTAB 0      0          192.0.2.10:80         198.51.100.9:40000
TIME-WAIT 0  0          192.0.2.10:80         198.51.100.7:40001
ESTAB 0      0          192.0.2.10:41000      140.82.112.4:443
@@SC-PORTS@@
web\t0.0.0.0:8080->80/tcp, :::8080->80/tcp
db\t127.0.0.1:5432->5432/tcp
@@SC-PORTS@@
1200\t/\tnginx: master process nginx -g daemon off; \tnginx.service
4242\t/home/ubuntu/apps/myshop\t/usr/bin/node server.js --port 3000 \t
";

    #[test]
    fn reads_open_ports() {
        let r = parse(SAMPLE);
        let list: Vec<_> = r.ports.iter().map(|p| (p.port, p.proto.as_str())).collect();
        assert_eq!(list, [(22, "tcp"), (53, "tcp"), (53, "udp"), (80, "tcp"), (3000, "tcp"), (5432, "tcp"), (8080, "tcp")]);

        let ssh = &r.ports[0];
        assert_eq!(ssh.addresses, ["0.0.0.0", "::"]);
        assert!(ssh.public);
        assert_eq!((ssh.processes[0].name.as_str(), &ssh.processes[0].pids[..]), ("sshd", &[901][..]));
        assert_eq!((ssh.connections, ssh.clients), (2, 1));

        let web = &r.ports[3];
        assert_eq!((web.processes[0].name.as_str(), &web.processes[0].pids[..]), ("nginx", &[1200, 1201][..]));
        assert_eq!(web.processes[0].service.as_deref(), Some("nginx"));
        assert_eq!(web.processes[0].app, None); // same as the program name
        assert_eq!(web.processes[0].command.as_deref(), Some("nginx: master process nginx -g daemon off;"));

        let node = &r.ports[4].processes[0];
        assert_eq!(node.app.as_deref(), Some("myshop"));
        assert_eq!(node.command.as_deref(), Some("node server.js --port 3000"));
        assert_eq!(node.cwd.as_deref(), Some("/home/ubuntu/apps/myshop"));
        assert_eq!(ssh.processes[0].app, None); // /proc not readable: nothing made up
        assert_eq!((web.connections, web.clients), (1, 1)); // TIME-WAIT is not counted

        let node = &r.ports[4];
        assert!(!node.public);
        assert_eq!(node.addresses, ["127.0.0.1"]);

        assert_eq!(r.ports[5].container.as_deref(), Some("db"));
        assert_eq!(r.ports[6].container.as_deref(), Some("web"));
        assert!(!r.ports[1].public); // DNS on 127.0.0.53
        assert!(r.hidden_owners); // port 53 has no name without root
    }

    #[test]
    fn reads_odd_lines() {
        assert_eq!(split_addr(":::22"), Some(("::".into(), 22)));
        assert_eq!(split_addr("*:68"), Some(("*".into(), 68)));
        assert_eq!(split_addr("[fe80::1%eth0]:546"), Some(("fe80::1%eth0".into(), 546)));
        assert_eq!(split_addr("0.0.0.0:*"), None);
        assert!(is_loopback("::ffff:127.0.0.1"));
        assert!(!is_loopback("*"));
        assert!(parse_line("Netid State Recv-Q Send-Q Local Address:Port").is_none());
        assert!(parse_line("").is_none());
        let l = parse_line("ESTAB 0 0 1.2.3.4:22 5.6.7.8:9").unwrap();
        assert_eq!((l.netid, l.state, l.local, l.peer), (None, Some("ESTAB"), "1.2.3.4:22", "5.6.7.8:9"));
        assert_eq!(parse_users("users:((\"a b\",pid=1,fd=2),(\"c\",pid=3,fd=4))").len(), 2);
        let d = docker_ports("app\t0.0.0.0:7000-7002->7000-7002/udp, 9000/tcp\nbad line");
        assert_eq!(d.len(), 3);
        assert_eq!(d[&("udp".into(), 7001)], "app");
        // Docker not installed or nothing after the separators: still fine.
        assert!(parse("").ports.is_empty());
    }

    /// Real output from Ubuntu 24.04 (not root, Docker running).
    #[test]
    fn reads_real_ubuntu_output() {
        let out = "Netid State  Recv-Q Send-Q  Local Address:Port Peer Address:PortProcess
udp   UNCONN 0      0          127.0.0.54:53        0.0.0.0:*
udp   UNCONN 0      0           127.0.0.1:323       0.0.0.0:*
udp   UNCONN 0      0               [::1]:323          [::]:*
tcp   LISTEN 0      1000   10.255.255.254:53        0.0.0.0:*
tcp   LISTEN 0      4096          0.0.0.0:9993      0.0.0.0:*
tcp   LISTEN 0      4096             [::]:9993         [::]:*
@@SC-PORTS@@
State Recv-Q Send-Q Local Address:Port Peer Address:PortProcess
@@SC-PORTS@@
shop-web-1\t0.0.0.0:9993->9993/tcp, [::]:9993->9993/tcp
shop-redis\t6379/tcp
";
        let r = parse(out);
        let list: Vec<_> = r.ports.iter().map(|p| (p.port, p.proto.as_str(), p.public)).collect();
        assert_eq!(list, [(53, "tcp", true), (53, "udp", false), (323, "udp", false), (9993, "tcp", true)]);
        assert_eq!(r.ports[2].addresses, ["127.0.0.1", "::1"]);
        assert_eq!(r.ports[3].container.as_deref(), Some("shop-web-1"));
        assert_eq!(r.ports[3].addresses, ["0.0.0.0", "::"]);
        assert!(r.hidden_owners);
    }

    #[test]
    fn names_the_app() {
        let i = |cwd: &str, command: &str, service: &str| ProcInfo { cwd: cwd.into(), command: command.into(), service: service.into() };
        assert_eq!(app_name(&i("/", "/usr/sbin/nginx", "nginx.service")).as_deref(), Some("nginx"));
        assert_eq!(app_name(&i("/home/u", "puma 6.4.2 (tcp://0.0.0.0:4000) [shop]", "user@1000.service")).as_deref(), Some("shop"));
        assert_eq!(app_name(&i("/home/u/apps/blog", "ruby bin/rails server -p 3382", "")).as_deref(), Some("blog"));
        assert_eq!(app_name(&i("/var/www/shop/releases/20241201120000", "ruby", "")).as_deref(), Some("shop"));
        assert_eq!(app_name(&i("/home/u/api/src", "node index.js", "")).as_deref(), Some("api"));
        assert_eq!(app_name(&i("/home/u", "ruby x.rb", "")), None);
        assert_eq!(app_name(&i("/", "ruby x.rb", "")), None);
        assert_eq!(app_name(&i("", "", "")), None);
        assert_eq!(short_command("/usr/local/bin/ruby bin/rails s"), "ruby bin/rails s");
        let m = parse_procs("12\t/srv/a\truby a.rb \tweb.service\nbad\n");
        assert_eq!(m[&12], ProcInfo { cwd: "/srv/a".into(), command: "ruby a.rb".into(), service: "web.service".into() });
    }

    /// Prints the command, to try it by hand on a server.
    #[test]
    #[ignore]
    fn print_ports_command() {
        println!("{}", command());
    }

    #[test]
    fn command_is_fixed() {
        let c = command();
        assert!(c.contains("ss -tulnp") && c.contains("ss -tn") && c.contains("docker ps --format '{{.Names}}\t{{.Ports}}'"));
    }
}
