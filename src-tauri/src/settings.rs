//! Small JSON file in the app's data folder. Passwords are never saved here:
//! remembered ones go to the system's password store (see secrets.rs).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    #[serde(default)]
    pub key_path: String,
    /// Index the server's files for search when connecting.
    #[serde(default = "yes")]
    pub index: bool,
    /// Index after the pane opens instead of before.
    #[serde(default)]
    pub index_background: bool,
    /// Keep the index on this PC after disconnecting, for the next connect.
    #[serde(default = "yes")]
    pub index_keep: bool,
    /// Saved to "My servers"; its password (or key passphrase) is kept in the
    /// system's password store.
    #[serde(default)]
    pub remember: bool,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default)]
    pub known_hosts: BTreeMap<String, String>,
    #[serde(default)]
    pub profile: Option<Profile>,
    /// Folders to index, per "user@host:port", when the user changed them.
    #[serde(default)]
    pub index_roots: BTreeMap<String, Vec<String>>,
    /// "My servers": one click connects. Most recently used first.
    #[serde(default)]
    pub servers: Vec<Profile>,
}

impl Profile {
    pub fn same_login(&self, host: &str, port: u16, username: &str) -> bool {
        self.host == host && self.port == port && self.username == username
    }
}

impl Store {
    /// Puts a server at the top of "My servers" (replacing its old entry).
    pub fn save_server(&mut self, p: Profile) {
        self.servers.retain(|s| !s.same_login(&p.host, p.port, &p.username));
        self.servers.insert(0, p);
        self.servers.truncate(100);
    }

    pub fn remove_server(&mut self, host: &str, port: u16, username: &str) {
        self.servers.retain(|s| !s.same_login(host, port, username));
    }
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("settings.json"))
}

impl Store {
    pub fn load(app: &AppHandle) -> Self {
        path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, app: &AppHandle) -> std::io::Result<()> {
        let p = path(app).ok_or_else(|| std::io::Error::other("no app data folder"))?;
        if let Some(dir) = p.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(p, serde_json::to_string_pretty(self)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_old_electron_settings_file() {
        let old = r#"{
          "knownHosts": { "192.168.1.20:22": "SHA256:abc" },
          "profile": { "host": "192.168.1.20", "port": 22, "username": "u", "authMethod": "password", "keyPath": "" }
        }"#;
        let s: Store = serde_json::from_str(old).unwrap();
        assert_eq!(s.known_hosts["192.168.1.20:22"], "SHA256:abc");
        assert_eq!(s.profile.unwrap().auth_method, "password");
        let empty: Store = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, Store::default());
    }

    #[test]
    fn my_servers_newest_first_without_doubles() {
        let p = |host: &str, user: &str| Profile {
            host: host.into(), port: 22, username: user.into(), auth_method: "password".into(), key_path: String::new(),
            index: true, index_background: false, index_keep: true, remember: true,
        };
        let mut s = Store::default();
        s.save_server(p("a", "u"));
        s.save_server(p("b", "u"));
        s.save_server(p("a", "root"));
        s.save_server(p("a", "u")); // used again: back on top, once
        let list: Vec<_> = s.servers.iter().map(|x| format!("{}@{}", x.username, x.host)).collect();
        assert_eq!(list, ["u@a", "root@a", "u@b"]);
        s.remove_server("a", 22, "root");
        assert_eq!(s.servers.len(), 2);
        let back: Store = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back, s);
    }
}
