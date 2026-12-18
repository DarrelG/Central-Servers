//! Small JSON file in the app's data folder. Passwords are never saved.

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
}

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default)]
    pub known_hosts: BTreeMap<String, String>,
    #[serde(default)]
    pub profile: Option<Profile>,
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
}
