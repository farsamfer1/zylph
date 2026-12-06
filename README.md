# Zylph

A local-first desktop music player for people who own their music. Point Zylph at a folder, and
it builds a private index, then gets out of the way. No accounts, no cloud, no telemetry, no
network access at runtime. Audio files are only ever read — never modified, moved or deleted.

Fast, keyboard-first, and deliberately designed: one quiet window instead of a dashboard.

**Status:** 0.1.1, early release. Linux and Windows x64. macOS is not supported yet.

![Zylph playing from a 10,000-track library](assets/screenshots/bench-10k.png)

## Download

The four builds below are attached to the [0.1.1 release](https://github.com/farsamfer1/zylph/releases/tag/v0.1.1):

| Platform | File | Notes |
|---|---|---|
| Linux | `Zylph-0.1.1-x86_64.AppImage` | Portable; `chmod +x` and run |
| Linux | `Zylph-0.1.1-amd64.deb` | Debian/Ubuntu; install with `sudo dpkg -i` |
| Windows | `Zylph-0.1.1-setup-x64.exe` | NSIS installer, per-user install |
| Windows | `Zylph-0.1.1-portable-x64.exe` | Single executable, no install |

The builds are unsigned, so Windows SmartScreen may warn on first launch and Linux desktops may
ask you to confirm before running the AppImage. Zylph needs a working graphic session and, on
Linux, a PipeWire or PulseAudio output.

## Features

**Library**
- Indexes FLAC, MP3, OGG/Opus, WAV and M4A/AAC from any number of folders.
- Worker-thread scanner, SQLite index and full-text search; ten thousand tracks stay responsive.
- Watches folders for changes and can relink files that moved without losing playlists or play counts.
- Folders screen for scan roots, loose files, per-folder status and scan history.

**Playback**
- Dual-deck Web Audio engine with gapless handoff, optional crossfade, ReplayGain and a limiter.
- 10-band graphic EQ with presets, plus a spectrum analyser on the now-playing view.
- Output-device picker, keyboard transport, media keys and an MPRIS media session on Linux.

**Browse**
- Virtualised track table, album shelf and detail pages, artist pages, search and filter chips.
- Playlists with drag-to-reorder, stable ordering and `.m3u` import/export.
- Loved and Recently played, plus play counts.

**Now playing**
- Immersive view with a draggable and keyboard seek slider, timed `.lrc` sidecar lyrics, an
  editable up-next queue and an audio inspector.

**Shell and settings**
- Frameless window, tray menu, five themes (two light), five accents, density and motion settings.
- Preferences with search, keyboard map and About.
- Session restore: relaunch returns to the same view, queue, paused track and window geometry.
- Sleep timer, sortable columns, bulk selection, play-next, EQ presets, `G` chords and `/` focus search.

## Screenshots

![Immersive now playing](assets/screenshots/nowplaying.png)

![Preferences: appearance, themes, accents, density](assets/screenshots/preferences.png)

![Paper light theme](assets/screenshots/theme-paper.png)

![Porcelain light theme](assets/screenshots/theme-porcelain.png)

![Customisation: accent intensity, contrast, density](assets/screenshots/preferences-customisation.png)

![Customised columns and dense rows](assets/screenshots/tracks-customised.png)

![First-run welcome screen](assets/screenshots/welcome.png)


## Build from source

Requires **Node 22 or newer** and npm. A desktop session with audio output is needed to hear
anything; headless machines can still build, test and run the UI under Xvfb.

```bash
npm install
npm run dev          # development window with HMR
npm run build        # production bundles in out/
npm start            # preview the production build
npm run package      # Linux AppImage + .deb into release/
```

To build the Windows installers from Linux, Wine provides the executable resource editor:

```bash
npx electron-builder --win nsis portable --x64
```

### Checks

```bash
npm run typecheck    # main/preload/shared, renderer, and test projects
npm run lint         # dependency-boundary rules are errors, not warnings
npm test             # unit tests: database, library, audio, protocol, recovery
npm run e2e          # Playwright against the real Electron app (Xvfb on headless hosts)
npm run doctor       # runtime, build outputs, index integrity, audio/display visibility
```

## How it is built

Electron 45, React 19 and TypeScript in strict mode, bundled with electron-vite. The library
index is SQLite with FTS5; the audio graph is Web Audio with two media-element decks behind one
scheduler. Tests run on Vitest and Playwright.

```
src/main/       main process: lifecycle, windows, tray, media protocol, scanner, database, IPC
src/preload/    typed, minimal contextBridge surface
src/renderer/   React app: views, components, stores, audio engine, session
src/shared/     IPC contract and domain types shared by all processes
test/           unit tests and Playwright end-to-end specs
assets/         brand marks and screenshots used by this README
build/          application icons and the scripts that regenerate them
scripts/        diagnostics and release verification helpers
```

## Data and privacy

Zylph keeps everything in Electron's user-data directory — `~/.config/Zylph` on Linux,
`%APPDATA%\Zylph` on Windows:

- `zylph.db` — the library index (derived data; rebuildable at any time)
- `cache/art/` — extracted cover art
- `window-state.json` — window geometry

Audio files are read-only. There is no network code in the shipped application. If the index
ever becomes unreadable it is moved aside and rebuilt; your music is never touched. The index
location can be overridden with the `ZYLP_USER_DATA_DIR` environment variable.

## License

Zylph is free software under the [GNU General Public License v3.0 or later](LICENSE).
Bundled fonts: Inter and Inter Display (SIL OFL), IBM Plex Mono (SIL OFL).
