<img width="1280" height="640" alt="New Project (3)" src="https://github.com/user-attachments/assets/4ecf1d51-a690-47c1-8fc5-38e5cd3fb39d" />

# Raku Studio V1.1.2

## What's New

Raku Studio V1.1.2 brings custom Raku dialog modals, an FL Studio-style typing-keyboard piano roll, keybind presets, and a consistent Outfit font throughout the app.

## Features

- **Custom dialogs** — all Windows popups replaced with Raku's own custom modals (update save prompts, project replace, live reload, About box)
- **Typing-keyboard piano roll** — play instruments with your computer keyboard like FL Studio (Z–M = C3–B3, A–L = C4–D5, Q–P = C5–E6, number row for black keys)
- **Global piano** — play typing keys anywhere in the DAW once an instrument plugin is added, even while tweaking plugin settings
- **Keybind presets** — three layouts: Standard, Linear, Minimal
- **Visual piano keyboard in Settings** — C3–C6 keys labeled with their computer key; click to remap any keybind
- **Zero default keybind conflicts** — app shortcuts that collided with piano keys moved to modifier combos (Mute `ctrl+m`, Solo `alt+s`, Split `ctrl+b`, Record `ctrl+r`)
- **On-screen note highlight** — shows the note (e.g. "C4 Z") when playing globally without the piano roll open
- **iPhone-style toggle switches** — animated sliding switches in Settings
- **Consistent Outfit font** — all UI text now uses the Raku logo font

## Bug Fixes

- Escape no longer closes the piano roll while sustained typing-keyboard notes are held — releases them instead

## Download

Download the installer from the **Assets** section on the right.

## Getting Started

```bash
git clone https://github.com/uxbanwtf/raku-studio.git
cd raku-studio
npm install
npm start

Build a Windows installer:

npm run dist
---

Made with Electron (https://www.electronjs.org/) and Rust (https://www.rust-lang.org/).

---

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
🤖 Generated with [Claude Code](https://claude.com/claude-code)
