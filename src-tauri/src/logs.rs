//! The Logs app: the last few hundred lines of one of the server's logs.
//!
//! Only fixed commands, run as the logged-in user (no sudo). With systemd the
//! lines come from `journalctl`; without it, from the classic files in
//! /var/log. A user outside the `adm` / `systemd-journal` groups sees only part
//! of the journal; that is reported, not forced.

use crate::ssh::SshSession;
use serde::Serialize;
use std::time::Duration;

/// How many lines one read brings back.
pub const LINES: usize = 300;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Entry {
    /// When, as the server wrote it ("2024-05-01T10:00:00+0000", "May  1 10:00:00", "123.456").
    pub time: String,
    /// The program that wrote it ("sshd", "kernel"), or "" if unknown.
    pub unit: String,
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub entries: Vec<Entry>,
    /// "journal" or "file": where the lines came from.
    pub from: String,
    /// Some lines are hidden because the user may not read the whole log.
    pub limited: bool,
}

/// The fixed command for one log, or None for a log that does not exist.
pub fn command(kind: &str) -> Option<String> {
    let (journal, file) = match kind {
        "system" => ("", "{ tail -n @N /var/log/syslog 2>/dev/null || tail -n @N /var/log/messages; }"),
        "errors" => ("-p err", "cat /var/log/syslog /var/log/messages 2>/dev/null | grep -iE 'error|fail|crit|panic' | tail -n @N"),
        "logins" => ("_COMM=sshd _COMM=sshd-session", "{ tail -n @N /var/log/auth.log 2>/dev/null || tail -n @N /var/log/secure; }"),
        "kernel" => ("-k", "{ dmesg 2>/dev/null || cat /var/log/kern.log; } | tail -n @N"),
        _ => return None,
    };
    let file = file.replace("@N", &LINES.to_string());
    Some(format!(
        "if command -v journalctl >/dev/null 2>&1; then echo journal; \
         LC_ALL=C journalctl --no-pager -o short-iso -n {LINES} {journal}; \
         else echo file; LC_ALL=C {file}; fi"
    ))
}

/// Splits off the first word: (word, the rest without its leading spaces).
fn word(s: &str) -> (&str, &str) {
    let s = s.trim_start();
    match s.find(char::is_whitespace) {
        Some(i) => (&s[..i], s[i..].trim_start()),
        None => (s, ""),
    }
}

/// "sshd[901]:" -> "sshd"; anything that is not a "program:" tag -> None.
fn unit_of(tag: &str) -> Option<String> {
    let tag = tag.strip_suffix(':')?;
    let name = tag.split('[').next().unwrap_or(tag);
    (!name.is_empty()).then(|| name.to_string())
}

/// After the time: "host program[pid]: text".
fn host_line(time: String, rest: &str) -> Entry {
    let (_host, rest) = word(rest);
    let (tag, text) = word(rest);
    match unit_of(tag) {
        Some(unit) => Entry { time, unit, text: text.to_string() },
        None => Entry { time, unit: String::new(), text: rest.to_string() },
    }
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

pub fn parse_line(line: &str) -> Option<Entry> {
    let line = line.trim_end();
    if line.trim().is_empty() {
        return None;
    }
    if let Some(note) = line.strip_prefix("-- ") {
        // journalctl's own notes: keep restarts, drop "Logs begin at…" and "No entries".
        return note.starts_with("Reboot").then(|| Entry { time: String::new(), unit: String::new(), text: "The server restarted".into() });
    }
    // dmesg: "[  123.456789] text"
    if let Some(rest) = line.strip_prefix('[') {
        if let Some((t, text)) = rest.split_once(']') {
            if t.trim().parse::<f64>().is_ok() {
                return Some(Entry { time: t.trim().to_string(), unit: "kernel".into(), text: text.trim_start().to_string() });
            }
        }
    }
    let (first, rest) = word(line);
    // journalctl -o short-iso: "2024-05-01T10:00:00+0000 host sshd[901]: text"
    if first.len() >= 19 && first.as_bytes()[0].is_ascii_digit() && first.contains('T') {
        return Some(host_line(first.to_string(), rest));
    }
    // syslog: "May  1 10:00:00 host sshd[901]: text"
    if MONTHS.contains(&first) {
        let (day, rest) = word(rest);
        let (clock, rest) = word(rest);
        if day.parse::<u8>().is_ok() && clock.contains(':') {
            return Some(host_line(format!("{first} {day} {clock}"), rest));
        }
    }
    Some(Entry { time: String::new(), unit: String::new(), text: line.to_string() })
}

pub fn parse(out: &str, stderr: &str) -> Report {
    let mut lines = out.lines();
    let from = match lines.next().map(str::trim) {
        Some("journal") => "journal",
        _ => "file",
    };
    let entries = lines.filter_map(parse_line).collect();
    let limited = stderr.contains("not seeing messages") || stderr.contains("insufficient permissions") || stderr.contains("Permission denied");
    Report { entries, from: from.into(), limited }
}

pub async fn read(session: &SshSession, kind: &str) -> Result<Report, String> {
    let cmd = command(kind).ok_or("Unknown log.")?;
    let out = session.run(&cmd, Duration::from_secs(20), 4 << 20).await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let report = parse(&stdout, &stderr);
    if report.entries.is_empty() && out.status != Some(0) && !report.limited {
        let first = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("The server did not answer.");
        return Err(first.trim().chars().take(300).collect());
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_known_logs() {
        for k in ["system", "errors", "logins", "kernel"] {
            let c = command(k).unwrap();
            assert!(c.contains("journalctl --no-pager -o short-iso -n 300") && c.contains("tail -n 300"), "{k}: {c}");
        }
        assert!(command("system; rm -rf /").is_none());
        assert!(command("").is_none());
        assert!(command("errors").unwrap().contains("-p err"));
        assert!(command("kernel").unwrap().contains(" -k;"));
    }

    #[test]
    fn reads_journal_lines() {
        let out = "journal\n\
-- Logs begin at Mon 2024-04-01 09:00:00 UTC, end at Wed 2024-05-01 10:00:05 UTC. --\n\
2024-05-01T10:00:00+0000 web-1 sshd[901]: Accepted publickey for ubuntu from 198.51.100.5 port 51234\n\
-- Reboot --\n\
2024-05-01T10:00:05+0000 web-1 kernel: [UFW BLOCK] IN=eth0 OUT=\n\
2024-05-01T10:00:06+0000 web-1 a line without a tag\n";
        let r = parse(out, "Hint: You are currently not seeing messages from other users and the system.\n");
        assert_eq!(r.from, "journal");
        assert!(r.limited);
        assert_eq!(r.entries.len(), 4);
        assert_eq!(r.entries[0], Entry {
            time: "2024-05-01T10:00:00+0000".into(),
            unit: "sshd".into(),
            text: "Accepted publickey for ubuntu from 198.51.100.5 port 51234".into(),
        });
        assert_eq!(r.entries[1].text, "The server restarted");
        assert_eq!(r.entries[2].unit, "kernel");
        assert_eq!(r.entries[2].text, "[UFW BLOCK] IN=eth0 OUT=");
        assert_eq!(r.entries[3].unit, "");
        assert_eq!(r.entries[3].text, "a line without a tag");
    }

    #[test]
    fn reads_files_and_dmesg() {
        let out = "file\n\
May  1 10:00:00 web-1 CRON[1200]: (root) CMD (run-parts /etc/cron.hourly)\n\
[   12.345678] EXT4-fs (sda1): mounted filesystem\n\
something odd\n";
        let r = parse(out, "");
        assert_eq!(r.from, "file");
        assert!(!r.limited);
        assert_eq!(r.entries[0], Entry { time: "May 1 10:00:00".into(), unit: "CRON".into(), text: "(root) CMD (run-parts /etc/cron.hourly)".into() });
        assert_eq!(r.entries[1], Entry { time: "12.345678".into(), unit: "kernel".into(), text: "EXT4-fs (sda1): mounted filesystem".into() });
        assert_eq!(r.entries[2].text, "something odd");
    }

    #[test]
    fn no_entries_is_empty() {
        let r = parse("journal\n-- No entries --\n", "");
        assert!(r.entries.is_empty());
    }
}
