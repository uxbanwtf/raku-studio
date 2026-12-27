<img width="1280" height="640" alt="New Project (3)" src="https://github.com/user-attachments/assets/9bacb0d1-f436-42f3-8135-bb9fec355aae" />

# Raku Studio

**V1.1.2** — A lightweight digital audio workstation built with Electron.

## About

Raku Studio is a simple, local-first DAW for recording, arranging, and mixing audio. It keeps things straightforward — tracks, clips, plugins, mixer — with no track types or bus routing to get in the way.

Collaborate in realtime: share projects and edit together with others as you work.

Your projects never leave your machine. Everything is stored locally as `.raku` project files.

## Features

| Feature | Screenshot |
|---------|------------|
| **Realtime live collaboration** — share projects and edit together with others in realtime | ![](src/assets/screenshots/collab.png) |
| **Mixer & track strips** — volume, pan, mute, solo, arm, and FX slots per track | <img width="1280" height="640" alt="raku studio daw template" src="https://github.com/user-attachments/assets/30e0157b-1ae0-4cd0-9dfe-7101e12bbe46" /> |
| **Timeline & clips** — arrange audio clips with waveforms, playhead, and loop range | ![](src/assets/screenshots/timeline.png) |
| **Piano roll & drum pads** — note grid, pad colors, and instrument plugins per track | ![](src/assets/screenshots/piano-roll.png) |
| **FX chains (`.rfx`)** — export and import entire mixer track states as presets | ![](src/assets/screenshots/fx-chain.png) |
| **Plugin presets (`.rpp`)** — save and load individual plugin knob states | ![](src/assets/screenshots/plugin-preset.png) |
| **Audio export** — WAV, FLAC, MP3, and M4A, faster than realtime offline rendering | ![](src/assets/screenshots/export.png) |
| **Project files (`.raku`)** — self-contained projects with embedded audio | ![](src/assets/screenshots/project.png) |

Native plugins — VST2, VST3, and CLAP hosting through a Rust audio engine (WASAPI / ASIO)

Track freeze / unfreeze — render a track to audio to free up CPU and RAM

MIDI input — Web MIDI API support for keyboards and controllers

## Tech Stack

- **Electron v33** (Node 24) — desktop shell
- **Vanilla JS / HTML / CSS** — frontend, no frameworks
- **Native Rust audio engine** — realtime mixing, plugin hosting, WASAPI/ASIO output
- **Web Audio API** — fallback engine when the native engine is unavailable

## Getting Started

```bash
# Clone the repo
git clone https://github.com/uxbanwtf/raku-studio.git
cd raku-studio

# Install dependencies
npm install

# Run the app
npm start
```

Build a Windows installer:

```bash
npm run dist
```

## Version History

| Version | Changes |
|---------|---------|
| **V1.1** | Track freeze/unfreeze, FX chains (`.rfx`), plugin presets (`.rpp`), MIDI, track colors, duplicate tracks, CPU/RAM counter, RAM optimizations |
| **V1.0** | Initial release |

## Controls

- `Ctrl + Z` — Undo
- `Ctrl + Y` — Redo
- `Space` — Play / Stop

## License

MIT License

---

Made with [Electron](https://www.electronjs.org/) and [Rust](https://www.rust-lang.org/).
