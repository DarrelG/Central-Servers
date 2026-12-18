# Server Console

A small desktop app that opens a terminal on your Ubuntu server and shows live
CPU, memory, GPU, temperature and battery usage next to it. It connects over
plain SSH, so nothing has to be installed on the server.

Built with Rust and [Tauri](https://tauri.app): the SSH connection and stats run
in Rust ([russh](https://github.com/Eugeny/russh)), the window is a web page
with [xterm.js](https://xtermjs.org). The Windows installer is about 2 MB.

## Use it

1. On the server, make sure SSH is running and note its IP address:
   ```
   sudo apt install -y openssh-server
   hostname -I
   ```
2. On Windows, run `Server Console_x.y.z_x64-setup.exe` (or unzip the portable
   version and run `Server Console.exe`). Windows may show "Windows protected
   your PC" because the app isn't code-signed: click **More info**, then
   **Run anyway**. The app uses Microsoft Edge WebView2, which is already part
   of Windows 10 and 11.
3. Enter the server's IP, port 22, your username, and your password (or an SSH
   key file). The first time, the app shows the server's key fingerprint and
   asks you to trust it. You can compare it on the server with
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. Pressing Enter cancels;
   trusting a new key needs a click.

The app remembers the host, username and trusted key. It never saves your
password.

Copy and paste work like Command Prompt: **Ctrl+V** (or Shift+Insert) pastes,
**Ctrl+C** copies selected text (or stops the running command if nothing is
selected), and right-click copies the selection or pastes.

## Where the numbers come from

Everything is read from `/proc` and `/sys` once a second by a small shell loop
over the SSH connection (see `src-tauri/src/stats.rs`). No root needed.

- CPU: `/proc/stat`, temperature from the `k10temp` sensor.
- Memory and swap: `/proc/meminfo` (used = total minus available).
- GPU: the `amdgpu` driver's `gpu_busy_percent` and `mem_info_vram_*` files.
  This covers the Radeon graphics in AMD Ryzen laptops. Intel and NVIDIA GPUs
  show "n/a" for now.
- Battery: `/sys/class/power_supply/BAT*`.

## Tip for a laptop server

To keep the server running with the lid closed, set `HandleLidSwitch=ignore`
(and `HandleLidSwitchExternalPower=ignore`) in `/etc/systemd/logind.conf`, then
run `sudo systemctl restart systemd-logind`.

## Develop

Needs [Rust](https://rustup.rs) and Node.js 22 (Node only fetches xterm.js and
the Tauri command-line tool). On Linux, also install the
[Tauri prerequisites](https://tauri.app/start/prerequisites/).

```
npm install
npm run dev        # run the app
npm test           # Rust unit tests (stats parser, settings, UTF-8 stream)
npm run build      # build installers into src-tauri/target/release/bundle/
```

Test against a real SSH server:
```
SC_TEST_HOST=192.168.1.20 SC_TEST_USER=you SC_TEST_PASS=... \
  cargo test --manifest-path src-tauri/Cargo.toml --test live_ssh -- --nocapture
```

Layout:

- `src-tauri/src/ssh.rs`: SSH connection, shell channel, stats channel.
- `src-tauri/src/stats.rs`: the remote stats script and its parser.
- `src-tauri/src/lib.rs`: commands the window calls, host key check, clipboard.
- `src-tauri/src/settings.rs`: saved host, username and trusted keys.
- `ui/`: the window (HTML, CSS, JavaScript). `ui/api.js` talks to Rust.
