# Server Console

A Windows desktop app that opens a terminal on your Ubuntu server and shows live
CPU, memory, GPU, temperature and battery usage next to it. It connects over
plain SSH, so nothing has to be installed on the server.

## Use it

1. On the server, make sure SSH is running and note its IP address:
   ```
   sudo apt install -y openssh-server
   hostname -I
   ```
2. On Windows, run `ServerConsole-0.1.0-portable.exe`. Windows may show a
   "Windows protected your PC" warning because the app isn't code-signed:
   click **More info**, then **Run anyway**.
3. Enter the server's IP, port 22, your username, and your password (or an SSH
   key file). The first time, the app shows the server's key fingerprint and
   asks you to trust it. You can compare it on the server with
   `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`.

The app remembers the host, username and trusted key. It never saves your
password.

Copy and paste in the terminal work like Windows Command Prompt: **Ctrl+V**
(or Shift+Insert) pastes, **Ctrl+C** copies when text is selected and otherwise
stops the running command, and right-click copies the selection or pastes.

## Where the numbers come from

Everything is read from `/proc` and `/sys` once a second by a small shell loop
over the SSH connection (see `src/stats.js`). No root needed.

- CPU: `/proc/stat`, temperature from the `k10temp` sensor.
- Memory and swap: `/proc/meminfo` (used = total minus available).
- GPU: the `amdgpu` driver's `gpu_busy_percent` and `mem_info_vram_*` files.
  This covers the Radeon graphics in the Ryzen 5 4500U. Intel and NVIDIA GPUs
  show "n/a" for now.
- Battery: `/sys/class/power_supply/BAT*`.

## Tip for a laptop server

To keep the server running with the lid closed, set `HandleLidSwitch=ignore`
(and `HandleLidSwitchExternalPower=ignore`) in `/etc/systemd/logind.conf`, then
run `sudo systemctl restart systemd-logind`.

## Develop

```
npm install
npm start          # run the app
npm test           # unit tests for the stats parser
npm run dist:win   # build the Windows .exe and .zip into dist/
```
## Darrel's Note

It would be a great idea to connect your server to IP Tunneling such as Zerotier One. I also use this app so i can access my server everywhere