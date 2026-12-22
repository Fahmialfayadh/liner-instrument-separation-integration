<div align="center">

# Liner

**Modern desktop music streaming player with syllable-synced lyrics and reactive dynamic visuals.**

[![CI](https://img.shields.io/github/actions/workflow/status/tryliner/desktop/ci.yml?branch=main&style=flat-square&label=CI&labelColor=0d0d10&logo=githubactions&logoColor=white)](https://github.com/tryliner/desktop/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/tryliner/desktop?style=flat-square&label=release&labelColor=0d0d10&color=7a4dff)](https://github.com/tryliner/desktop/releases/latest) [![Downloads](https://img.shields.io/github/downloads/tryliner/desktop/total?style=flat-square&label=downloads&labelColor=0d0d10&color=4d71ff)](https://github.com/tryliner/desktop/releases) [![Platforms](https://img.shields.io/badge/platforms-Windows%20·%20macOS%20·%20Linux-2ec4b6?style=flat-square&labelColor=0d0d10)](https://github.com/tryliner/desktop/releases/latest) [![Discussions](https://img.shields.io/github/discussions/tryliner/desktop?style=flat-square&label=discussions&labelColor=0d0d10&color=3ddc97)](https://github.com/tryliner/desktop/discussions) [![Discord](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fdiscord.com%2Fapi%2Fv10%2Finvites%2Fliner%3Fwith_counts%3Dtrue&query=%24.approximate_member_count&suffix=%20members&label=discord&style=flat-square&labelColor=0d0d10&color=5865f2&logo=discord&logoColor=white)](https://discord.gg/liner) [![License](https://img.shields.io/badge/license-source--available-534dff?style=flat-square&labelColor=0d0d10)](./LICENSE)

[Preview](#preview) • [Architecture](#architecture) • [Getting Started](#getting-started) • [Building](#building) • [Docs](#docs) • [Contributing](#contributing) • [License](#license)

<br/>

<img src="./.github/assets/home.png" alt="Liner Home with My Wave" width="100%" />

</div>

---

## Preview

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="./.github/assets/album-v2.png" alt="Liner Album Page" />
        <br/>
        <sub><b>Album</b></sub>
      </td>
      <td align="center" width="50%">
        <img src="./.github/assets/lyrics-v2.png" alt="Liner Fullscreen Lyrics" />
        <br/>
        <sub><b>Fullscreen lyrics</b></sub>
      </td>
    </tr>
  </table>
</div>

---

## Instrument Separation (Local Demucs)

This integration adds native, live, and customizable instrument stem separation powered by local **Demucs** inference on CPU, integrated directly into Liner's Web Audio pipeline and local storage architecture.

### Capabilities Added

- **Local CPU-Friendly Stem Separation**: Runs a lazy-spawned Python sidecar ([`electron/stems/worker.py`](./electron/stems/worker.py)) supporting:
  - `htdemucs_6s` (6 stems: `vocals`, `drums`, `bass`, `guitar`, `piano`, `other`)
  - `htdemucs` (4 stems: `vocals`, `drums`, `bass`, `other`)
  - `hdemucs_mmi` (fast 4 stems: `vocals`, `drums`, `bass`, `other`)
- **Native Web Audio Effects Reuse**: Separated stems route through a shared `inputBus` in [`pitchShifter.ts`](./src/features/player/engine/pitchShifter.ts), preserving existing **Speed & Pitch** (with key-lock compensation), **Reverb**, **10-band Equalizer**, master volume, and audio output device routing (`setSinkId`) without duplicating effect controls.
- **Per-Stem Mixer & Presets**: Adjust individual stem gains (`0%–150%`), Mute/Solo states, quick presets (`All`, `Instrumental`, `Vocals Only`, `No Drums`, `No Bass`, `No Guitar`, `No Piano`), and per-track saved mixes (`liner_stems_v1`).
- **Background Separation Queue**: Non-blocking queue accessible via the **Mixer | Queue** tabs in `MiniPlayer`, allowing users to queue tracks, monitor per-stage progress (`loading_model`, `decoding`, `separating`, `encoding` with live `%`), cancel jobs, and continue browsing or playing other tracks uninterrupted.
- **Synced Lyrics & Media Session Parity**: `mediaClock`, `useLyricsCanvas`, and `useTouchBarSync` read the active stem clock during stem playback so word/line-synced lyrics and system media controls remain aligned.
- **Local-First Caching & Privacy**: Reads from existing local, saved, or cached audio on disk, encodes final stems as `128 kbps` Opus/OGG via `ffmpeg`, and caches them under `storageRoot()/stems` (configurable via `LINER_STEMS_DIR` or directory symlink) with a 2 GB LRU eviction limit. All audio processing remains on-device.

---

> [!NOTE]
> Liner client connects to the official Liner API backend for music catalog, streaming playback, and synchronized lyrics.

---

## Architecture

The renderer follows [Feature-Sliced Design](https://feature-sliced.design): imports only point down the layers (`app` → `widgets` → `features` → `entities` → `shared`).

```
liner/desktop/
├── electron/
│   ├── main.ts              # Main process: windows, IPC, updates, deep links
│   ├── preload.ts           # Context bridge between the renderer and the main process
│   ├── local-tracks/        # Imported audio files and the liner-local:// protocol
│   ├── stems/               # Demucs Python sidecar, stem LRU cache, and stems:* IPC
│   ├── youtube/             # Helpers for the YouTube playback fallback
│   ├── overlay.ts           # Floating overlay player window
│   └── discord.ts           # Discord Rich Presence
├── native/                  # Windows snap preview add-on
├── src/
│   ├── app/                 # App shell, routes, providers, global styles
│   ├── widgets/             # Screen blocks: sidebar, header, player bar, fullscreen player, modals
│   ├── features/            # player, lyrics, library, search, collection, settings, overlay, …
│   ├── entities/            # track, playlist, artist, user
│   ├── shared/              # API client, storage, UI kit, contracts, utilities
│   ├── languages/           # Translations for 11 languages
│   └── main.tsx             # Vite entry point
├── docs/                    # Design, storage, privacy, translations, FAQ
├── package.json
└── vite.config.ts
```

---

## Getting Started

### Prerequisites

- **Node.js** `v22+` and **pnpm** `v10+`
- Windows 10/11, macOS or Linux
- **For local instrument separation**: `ffmpeg` in `PATH` and a Python environment with `torch`, `torchaudio`, `soundfile`, `numpy`, and `demucs` (`einops`, `julius`, `dora-search`, `treetable`, `openunmix`). Override paths with `LINER_PYTHON_BIN` (defaults to `/cache/ml/.venv/bin/python` or `python3`) and `LINER_STEMS_DIR` (defaults to `storageRoot()/stems`).

---

### Setup

```bash
git clone https://github.com/tryliner/desktop.git
cd desktop
pnpm install
```

---

### Running in Development

```bash
# Electron app with Vite hot reload
pnpm dev
```

---

## Testing

```bash
# Tests only
pnpm test

# Everything CI runs on a pull request: lint, format check, types, build, tests
pnpm check
```

---

## Building

```bash
# Linux (AppImage & .deb)
pnpm electron:build:linux

# Windows (.exe installer)
pnpm electron:build:win

# macOS (.dmg & .zip, for both Intel and Apple Silicon)
pnpm electron:build:mac
```

The macOS build produces `x64` (Intel) and `arm64` (Apple Silicon) packages. To build only one, add `--arm64` or `--x64`. Packages are placed in the `release/` directory.

---

## Docs

- [Storage](./docs/STORAGE.md): where data lives on your device and what "Clear cache" removes
- [Privacy](./docs/PRIVACY.md): everything the app sends off your device
- [Translations](./docs/I18N.md): adding strings, plurals and languages
- [FAQ](./docs/FAQ.md): answers to the most common problems

---

## Contributing

Bug fixes, small features, translations and docs fixes are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md) before you open a pull request, and report bugs with the [issue forms](https://github.com/tryliner/desktop/issues/new/choose). Questions and ideas go to [Discussions](https://github.com/tryliner/desktop/discussions), security issues to [SECURITY.md](./SECURITY.md). The [license](./LICENSE) limits what a fork is allowed to do.

---

## Special Thanks

- [`@braccato/core`](https://github.com/better-lyrics/braccato) & `@braccato/parsers` — Synced lyrics components and format parsers.
- [Kawarp](https://github.com/better-lyrics/kawarp) — WebGL background shader the fullscreen background is based on.
- [Solar Icons](https://solar-icons.com) & [MingCute Icons](https://www.mingcute.com) — Icon collections.

---

## License

Liner is distributed under the **Liner Source-Available & Non-Commercial Contribution License**.

- **Allowed**: Personal non-commercial usage, local builds, and upstream contributions.
- **Prohibited**: Commercial distribution, public competing forks, extracting core algorithms for third-party products, or running any build (a private one included) against servers other than the official Liner services.

See [LICENSE](./LICENSE) for details.
