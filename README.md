# Central Servers

![Central Servers](assets/Thumbnail.png)

A small desktop app that opens a terminal on your Ubuntu server and shows live
CPU, memory, GPU, temperature and battery usage next to it. It connects over
plain SSH, so nothing has to be installed on the server.

Built with Rust and [Tauri](https://tauri.app): the SSH connection and stats run
in Rust ([russh](https://github.com/Eugeny/russh)), the window is a web page
with [xterm.js](https://xtermjs.org). The Windows installer is about 2 MB.

## Use it

For development, you can clone the repository and run this on your terminal

You need to install rust and node for this.

```bash
npm install
npm run dev
```

For the application, you can download it below

| System | Download |
| --- | --- |
| Windows (64-bit) | [Installer](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers_2.0.0_x64-setup.exe) · [MSI](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers_2.0.0_x64_en-US.msi) |
| macOS (Intel and Apple Silicon) | [DMG](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers_2.0.0_universal.dmg) |
| Linux | [Ubuntu / Debian (.deb)](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers_2.0.0_amd64.deb) · [Fedora / RHEL (.rpm)](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers-2.0.0-1.x86_64.rpm) · [Any distro (AppImage)](https://github.com/DarrelG/Central-Servers/releases/download/v2.0.0/Central.Servers_2.0.0_amd64.AppImage) |

[All versions](https://github.com/DarrelG/Central-Servers/releases)

## Dev Notes

Central Servers v 2.0.0 will bring GUI to the game!
I will make the app feels like using Dekstop!
Also, run in Rust!!!!