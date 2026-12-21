//! The Docker app: lists of containers (with resource use), images, volumes
//! and networks, read with the docker command on the server.
//!
//! The window can only ask for one of the fixed lists below, never run a
//! command of its own. Each list is one `docker ... --format '{{json .}}'`
//! call, run as the logged-in user (no sudo). The same goes for clean-ups:
//! one fixed `docker ... prune -f` per list.

use crate::ssh::SshSession;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// The docker command for each list the window may ask for.
pub fn command_for(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "containers" => "docker ps -a --no-trunc --format '{{json .}}'",
        // Takes about two seconds: docker samples CPU use over an interval.
        "stats" => "docker stats --no-stream --no-trunc --format '{{json .}}'",
        "images" => "docker images --format '{{json .}}'",
        "volumes" => "docker volume ls --format '{{json .}}'",
        "networks" => "docker network ls --no-trunc --format '{{json .}}'",
        _ => return None,
    })
}

/// The clean-up command for each list. `more` widens it: images no container
/// uses (not only untagged ones), or named volumes too (not only anonymous ones).
pub fn prune_command(kind: &str, more: bool) -> Option<&'static str> {
    Some(match (kind, more) {
        ("containers", _) => "docker container prune -f",
        ("images", false) => "docker image prune -f",
        ("images", true) => "docker image prune -a -f",
        ("volumes", false) => "docker volume prune -f",
        ("volumes", true) => "docker volume prune -a -f",
        ("networks", _) => "docker network prune -f",
        _ => return None,
    })
}

/// What a clean-up removed.
#[derive(Serialize, Debug, PartialEq)]
pub struct Pruned {
    pub removed: usize,
    /// As docker says it, such as "1.2GB"; empty when it does not say.
    pub reclaimed: String,
}

/// Reads docker's "Deleted Containers: ... Total reclaimed space: 12MB".
/// For images only "deleted:" lines count (an image also has "untagged:" ones).
pub fn parse_pruned(out: &[u8]) -> Pruned {
    let text = String::from_utf8_lossy(out);
    let mut removed = 0;
    let mut reclaimed = String::new();
    let mut in_list = false;
    let images = text.lines().any(|l| l.trim_start().starts_with("deleted:"));
    for line in text.lines() {
        let l = line.trim();
        if let Some(v) = l.strip_prefix("Total reclaimed space:") {
            reclaimed = v.trim().to_string();
            in_list = false;
        } else if l.starts_with("Deleted ") && l.ends_with(':') {
            in_list = true;
        } else if in_list && !l.is_empty() && (!images || l.starts_with("deleted:")) {
            removed += 1;
        }
    }
    Pruned { removed, reclaimed }
}

pub async fn prune(session: &SshSession, kind: &str, more: bool) -> Result<Pruned, String> {
    let cmd = prune_command(kind, more).ok_or("Unknown list.")?;
    // Removing many images can take a while.
    let out = session.run(cmd, Duration::from_secs(300), 4 << 20).await?;
    if out.status != Some(0) {
        let err = String::from_utf8_lossy(&out.stderr);
        // Docker before 23.0 has no "volume prune -a" (it removed named volumes anyway).
        if kind == "volumes" && more && err.contains("unknown shorthand flag: 'a'") {
            return Err("This Docker version cannot choose which volumes to remove. Untick the box and try again.".into());
        }
        return Err(explain_error(&err, out.status));
    }
    Ok(parse_pruned(&out.stdout))
}

/// One JSON object per line; lines that are not objects are skipped.
pub fn parse_lines(out: &[u8]) -> Vec<Value> {
    String::from_utf8_lossy(out)
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .filter(|v| v.is_object())
        .collect()
}

/// Plain words for the usual reasons docker cannot answer.
pub fn explain_error(stderr: &str, status: Option<u32>) -> String {
    let e = stderr.to_lowercase();
    if status == Some(127) || e.contains("command not found") {
        "Docker is not installed on this server.".into()
    } else if e.contains("permission denied") && e.contains("docker") {
        "Your user is not allowed to use Docker. On the server, run: sudo usermod -aG docker $USER  then disconnect and connect again.".into()
    } else if e.contains("cannot connect to the docker daemon") || e.contains("is the docker daemon running") {
        "Docker is installed but not running. On the server, run: sudo systemctl start docker".into()
    } else {
        let first = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("Docker did not answer.");
        first.trim().chars().take(300).collect()
    }
}

pub async fn list(session: &SshSession, kind: &str) -> Result<Vec<Value>, String> {
    let cmd = command_for(kind).ok_or("Unknown list.")?;
    let out = session.run(cmd, Duration::from_secs(20), 8 << 20).await?;
    if out.status != Some(0) {
        return Err(explain_error(&String::from_utf8_lossy(&out.stderr), out.status));
    }
    Ok(parse_lines(&out.stdout))
}

/// A container ID as `docker ps --no-trunc` gives it: 12 to 64 hex digits.
/// Nothing else is ever put into a command.
pub fn valid_id(id: &str) -> bool {
    (12..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Start, stop or restart one container: a fixed command with a checked ID.
pub fn action_command(action: &str, id: &str) -> Option<String> {
    if !valid_id(id) {
        return None;
    }
    match action {
        "start" | "stop" | "restart" => Some(format!("docker {action} {id}")),
        _ => None,
    }
}

/// The last lines a container printed, with times.
pub fn logs_command(id: &str) -> Option<String> {
    valid_id(id).then(|| format!("docker logs --tail 300 --timestamps {id} 2>&1"))
}

pub async fn act(session: &SshSession, action: &str, id: &str) -> Result<(), String> {
    let cmd = action_command(action, id).ok_or("Unknown action.")?;
    // Stopping waits up to 10 s for the program to finish by itself.
    let out = session.run(&cmd, Duration::from_secs(60), 1 << 20).await?;
    if out.status != Some(0) {
        return Err(explain_error(&String::from_utf8_lossy(&out.stderr), out.status));
    }
    Ok(())
}

pub async fn logs(session: &SshSession, id: &str) -> Result<String, String> {
    let cmd = logs_command(id).ok_or("Unknown container.")?;
    let out = session.run(&cmd, Duration::from_secs(20), 2 << 20).await?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status != Some(0) && text.trim().is_empty() {
        return Err(explain_error(&String::from_utf8_lossy(&out.stderr), out.status));
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn container_actions_are_fixed() {
        let id = "3f4e5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081";
        assert_eq!(action_command("restart", id).unwrap(), format!("docker restart {id}"));
        assert_eq!(action_command("stop", "3f4e5a6b7c8d").unwrap(), "docker stop 3f4e5a6b7c8d");
        assert!(action_command("rm", id).is_none());
        assert!(action_command("start", "web; rm -rf /").is_none());
        assert!(action_command("start", "my-container").is_none());
        assert!(action_command("start", "3F4E5A6B7C8D").is_none());
        assert!(action_command("start", "abc").is_none());
        assert_eq!(logs_command(id).unwrap(), format!("docker logs --tail 300 --timestamps {id} 2>&1"));
        assert!(logs_command("$(reboot)").is_none());
    }

    #[test]
    fn only_known_lists() {
        assert!(command_for("containers").unwrap().starts_with("docker ps -a"));
        assert!(command_for("stats").unwrap().contains("--no-stream"));
        assert!(command_for("rm -rf /").is_none());
        assert!(command_for("").is_none());
    }

    #[test]
    fn only_known_cleanups() {
        assert_eq!(prune_command("containers", true), Some("docker container prune -f"));
        assert_eq!(prune_command("images", false), Some("docker image prune -f"));
        assert_eq!(prune_command("images", true), Some("docker image prune -a -f"));
        assert_eq!(prune_command("volumes", true), Some("docker volume prune -a -f"));
        assert_eq!(prune_command("networks", false), Some("docker network prune -f"));
        assert!(prune_command("stats", false).is_none());
        assert!(prune_command("system", true).is_none());
        // Every clean-up is non-interactive: no prompt waits on the server.
        for k in ["containers", "images", "volumes", "networks"] {
            for more in [false, true] {
                assert!(prune_command(k, more).unwrap().ends_with(" -f"));
            }
        }
    }

    #[test]
    fn reads_what_was_removed() {
        let c = b"Deleted Containers:\n4a7f\nb81c\n\nTotal reclaimed space: 12.5MB\n";
        assert_eq!(parse_pruned(c), Pruned { removed: 2, reclaimed: "12.5MB".into() });
        let i = b"Deleted Images:\nuntagged: web@sha256:aa\ndeleted: sha256:aa\ndeleted: sha256:bb\n\nTotal reclaimed space: 1.2GB\n";
        assert_eq!(parse_pruned(i), Pruned { removed: 2, reclaimed: "1.2GB".into() });
        let n = b"Deleted Networks:\nold_net\n";
        assert_eq!(parse_pruned(n), Pruned { removed: 1, reclaimed: String::new() });
        assert_eq!(parse_pruned(b"Total reclaimed space: 0B\n"), Pruned { removed: 0, reclaimed: "0B".into() });
    }

    #[test]
    fn parses_json_lines() {
        let out = b"{\"Names\":\"web\",\"State\":\"running\"}\n\nWARNING: something\n{\"Names\":\"db\"}\r\n[1,2]\n";
        let v = parse_lines(out);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0]["Names"], "web");
        assert_eq!(v[1]["Names"], "db");
    }

    #[test]
    fn explains_common_errors() {
        assert!(explain_error("bash: docker: command not found", Some(127)).contains("not installed"));
        assert!(explain_error(
            "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock",
            Some(1)
        )
        .contains("usermod -aG docker"));
        assert!(explain_error("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", Some(1))
            .contains("not running"));
        assert_eq!(explain_error("\nError: weird thing\nmore", Some(1)), "Error: weird thing");
    }
}
