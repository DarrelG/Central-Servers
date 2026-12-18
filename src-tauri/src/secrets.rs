//! Remembered passwords and key passphrases, kept in the operating system's
//! own password store: Windows Credential Manager, the macOS Keychain, or the
//! Secret Service (GNOME Keyring, KWallet) on Linux. Never in settings.json,
//! and never sent to the window: only this side reads them, to log in.

const SERVICE: &str = "Central Servers";

/// What is remembered: the login password, or the passphrase of an SSH key.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Password,
    Passphrase,
}

/// One entry per server login, e.g. "password:ubuntu@192.0.2.10:22".
pub fn account(kind: Kind, user: &str, host: &str, port: u16) -> String {
    let k = match kind {
        Kind::Password => "password",
        Kind::Passphrase => "passphrase",
    };
    format!("{k}:{user}@{host}:{port}")
}

fn entry(kind: Kind, user: &str, host: &str, port: u16) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, &account(kind, user, host, port)).ok()
}

pub fn get(kind: Kind, user: &str, host: &str, port: u16) -> Option<String> {
    entry(kind, user, host, port)?.get_password().ok().filter(|s| !s.is_empty())
}

pub fn set(kind: Kind, user: &str, host: &str, port: u16, secret: &str) -> Result<(), String> {
    let e = entry(kind, user, host, port).ok_or("This computer has no password store.")?;
    e.set_password(secret).map_err(|e| format!("Could not save the password: {e}"))
}

/// Forgets both the password and the passphrase for this login.
pub fn forget(user: &str, host: &str, port: u16) {
    for kind in [Kind::Password, Kind::Passphrase] {
        if let Some(e) = entry(kind, user, host, port) {
            let _ = e.delete_credential();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_entry_per_login() {
        assert_eq!(account(Kind::Password, "ubuntu", "192.0.2.10", 22), "password:ubuntu@192.0.2.10:22");
        assert_eq!(account(Kind::Passphrase, "root", "srv", 2222), "passphrase:root@srv:2222");
    }

    /// Saves, reads and forgets a throwaway entry in the real password store.
    #[test]
    #[ignore]
    fn round_trip_in_the_real_store() {
        let (u, h, p) = ("sc-test-user", "sc-test-host.invalid", 1);
        set(Kind::Password, u, h, p, "s3cret pässword").expect("save");
        assert_eq!(get(Kind::Password, u, h, p).as_deref(), Some("s3cret pässword"));
        assert_eq!(get(Kind::Passphrase, u, h, p), None);
        forget(u, h, p);
        assert_eq!(get(Kind::Password, u, h, p), None);
    }
}
