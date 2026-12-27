<img width="1280" height="640" alt="New Project (3)" src="https://github.com/user-attachments/assets/4ecf1d51-a690-47c1-8fc5-38e5cd3fb39d" />

# Raku Studio V1.1.1

## What's New

Raku Studio V1.1.1 brings a fix for Serum 2 and other instrument plugins reporting "DAW suspended processing" when the transport is stopped.

## Features

- **Native plugins** — VST2, VST3, and CLAP hosting through the Rust audio engine with WASAPI / ASIO output
- **Track freeze / unfreeze** — render a track to audio to free up CPU and RAM
- **FX chains (`.rfx`)** — export and import entire mixer track states as presets
- **Plugin presets (`.rpp`)** — save and load individual plugin knob states
- **MIDI input** — Web MIDI API support for keyboards and controllers
- **Drum pads & piano roll** — per-track pads with notes, colors, and instrument plugins
- **Audio export** — WAV, FLAC, MP3, and M4A, faster than realtime offline rendering
- **Project files (`.raku`)** — self-contained projects with embedded audio
- **Track colors** — color-code your tracks and clips on the timeline
- **Duplicate tracks** — clone mixer track states onto new tracks
- **CPU & RAM counter** — optional toggle in Settings

## Bug Fixes

- Fixed Serum 2 "DAW suspended processing" — instrument plugins (VST3 and CLAP) now receive `process()` calls with 0 frames while the transport is stopped, so synths can audition sounds and respond to MIDI from their UI even when not playing. Effects are still skipped to save CPU.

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
