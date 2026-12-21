<div align="center">

# VidFlux v2.0.0

**Fast, private, 100% offline video & audio converter + quick trimmer. Made by [AirSilo](https://airsilo.space).**

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-7565FF?style=flat-square)](LICENSE)
[![Platform: Windows x64](https://img.shields.io/badge/Platform-Windows%20x64-00D9E8?style=flat-square)](#)
[![Engine: FFmpeg 9.1](https://img.shields.io/badge/Engine-FFmpeg%209.1%20(%22Gauss%22)-34D399?style=flat-square)](#features)

[AirSilo Hub](https://airsilo.space) · [VidFlux App Page](https://airsilo.space/vidflux/)

</div>

---

## Overview

**VidFlux v2** is a standalone offline desktop media converter and clip studio for Windows powered by **FFmpeg 9.1 ("Gauss")** with GPU hardware acceleration — zero internet calls, zero uploads, zero watermarks, and zero duration caps.

---

## Features

- **Hardware-Accelerated Conversion** — Concurrent startup encoder detection for **NVIDIA NVENC**, **Intel Quick Sync (QSV)**, and **AMD AMF** (`H.264`, `H.265 Main10 p010le`, and `AV1`) with seamless CPU fallback (`x264`, `x265`, `SVT-AV1`, `VP9`, `ProRes`, `GIF`).
- **Quick Trim & Live Preview** — Input-seek start/end clip trimming (`HH:MM:SS` or seconds) with inline preview proxy playback (`generate_preview_proxy`).
- **Audio Track Controls** — Keep source audio, mute/remove audio per queued job, or mux/replace with an external audio file cleanly, plus audio-only conversions (`FLAC`, `MP3`, `AAC`, `M4A`, `WAV`, `OGG`).
- **Full-Window Drag & Drop + Folder Scan** — Drop individual files or whole folders (`expand_media_paths`) and inspect every stream locally via `ffprobe` (`probe_file`).
- **Queue Management** — Real-time progress tracking, status filters (`All`, `Queued`, `Done`, `Failed`), filename search, cancel running job, and one-click **Re-queue / Retry**.
- **AirSilo Design System & Light / Dark / Auto Mode** — Restyled in `#101115` / `#1A1C22` dark base and `#F3F4FA` / `#FFFFFF` light base with `#7565FF` primary & `#00D9E8` accent, sharp `0px` geometric controls, icon-only theme switcher, and the updated squircle VidFlux emblem.
- **Privacy & Security** — No telemetry or outbound requests; local Tauri `assetProtocol` scope locked strictly to `$APPDATA/**`.

---

## Architecture & Stack

- **Desktop Shell & Backend:** Tauri `2` + Rust (`src-tauri/src/lib.rs`) + bundled static `ffmpeg` & `ffprobe` sidecars
- **Frontend:** React `19.1` + TypeScript `6.0` + Vite `8.0` + Zustand `5.0`
- **Bundles:** Windows NSIS `.exe` installer and WiX `.msi` installer

### Core Backend Commands (`src-tauri/src/lib.rs`)

`expand_media_paths` · `allow_asset_file` · `probe_file` · `check_ffmpeg` · `resolve_output_path` · `generate_thumbnail` · `generate_preview_proxy` · `delete_thumbnail` · `clear_thumbnails` · `detect_hardware_encoders` · `start_conversion` · `cancel_conversion`

---

## Development & Building

```powershell
cd G:\Airsilo\apps\vidflux
npm install
npm run tauri dev
npm run tauri build
```

Release `.exe` (NSIS) and `.msi` installers are built via Tauri bundler configuration (`src-tauri/tauri.conf.json`).

---

## License

**GNU General Public License v3.0** — see [LICENSE](LICENSE).
