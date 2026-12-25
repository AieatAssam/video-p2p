# VideoP2P

> Edit & share videos entirely in your browser. No uploads. No servers.

An in-browser video editor with trimming and **12 effects** (crop, resize, speed, reverse, color grade, filter presets, blur, pixelate, text overlay, chroma key, vignette, glitch/VHS) plus **P2P sharing via WebRTC** — all running 100% client-side on GPU-accelerated WebCodecs, deployed as static files on GitHub Pages.

**[Live Demo →](https://aieatassam.github.io/video-p2p/)**

## Features

### 🎬 Video Editor
Effects are organized into three categories in the sidebar:

| Category | Effects |
|----------|---------|
| **Filter** | Filter Preset (grayscale, sepia, invert, vintage, night-vision), Color Grade, Blur, Pixelate, Vignette, Glitch / VHS |
| **Transform** | Crop, Resize, Speed (0.25x–4x), Reverse |
| **Overlay** | Text Overlay (positioned text with font/color/size controls), Chroma Key (turns a green/blue screen black) |

- **Trim** — cut start/end points with visual timeline
- **Color Grading** — brightness, contrast, saturation, gamma sliders
- **Sound** — kept in exports, and follows trim, speed and reverse
- **Preview** — real-time video playback with seekable timeline and thumbnail strip

### 🔗 P2P Sharing
- Send edited videos directly browser-to-browser; receivers don't need to load a video first
- No server, no upload — WebRTC, connected by swapping two copy-paste codes
- Works across networks via Google STUN
- Real-time transfer progress with speed/ETA calculation

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Framework | React 19 + TypeScript |
| Build | Vite 8 |
| Styling | Tailwind CSS + shadcn/ui |
| Video Engine | WebCodecs + Canvas2D, with [Mediabunny](https://mediabunny.dev) for file formats |
| P2P | Raw WebRTC (RTCPeerConnection + RTCDataChannel) |
| Testing | Vitest + React Testing Library |
| Deployment | GitHub Actions → GitHub Pages |
| Signaling | Manual SDP copy-paste (zero infrastructure) |

## Getting Started

```bash
# Clone
git clone https://github.com/AieatAssam/video-p2p.git
cd video-p2p

# Install
npm install

# Dev server
npm run dev

# Tests
npm test

# Build
npm run build
```

### Usage

1. Open the app (or `npm run dev`)
2. Drop a video file onto the landing page
3. Apply effects from the sidebar panel (expand Filter, Transform, or Overlay)
4. Use the timeline to trim and preview
5. **Export** — download as MP4
6. **Share** — swap codes with the receiver, then send your edited video

## Pipeline

Exports are decoded with WebCodecs, drawn through the effects on a Canvas2D canvas, and encoded to an MP4 (H.264 and AAC where the browser supports them). Every frame gets an explicit timestamp, so the result has the right length and speed however long rendering takes.

## How P2P Sharing Works

1. **Sender** clicks "Share" and creates an invite code. Edits are rendered first, if there are any
2. Sender passes the invite code to the receiver (via chat, email, etc.)
3. **Receiver** clicks "Receive a video", pastes it, and gets a reply code
4. Receiver passes the reply code back to the sender
5. **Sender** pastes the reply code and presses Connect, then Send
6. The file goes directly browser-to-browser via an encrypted WebRTC data channel, and the receiver downloads it

No servers involved. A public STUN server helps the two browsers find each other. Some strict networks block direct connections, and there is no relay to fall back on.

## Technical Details

### 🧠 Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│  Browser (Single-Page App — React 19)                       │
│                                                              │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐   │
│  │ DropZone /   │  │ Editor       │  │ EffectsPanel     │   │
│  │ File Loader  │  │ (orchestrator)│  │ (effect config)  │   │
│  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘   │
│         │                 │                     │            │
│         ▼                 ▼                     ▼            │
│  ┌─────────────────────────────────────────────────────┐    │
│  │  Core Libraries                                      │    │
│  │  ┌──────────────┐  ┌───────────────────┐           │    │
│  │  │ effects.ts   │  │ webcodecs-        │           │    │
│  │  │ (effect      │  │ pipeline.ts       │           │    │
│  │  │  type defs)  │  │ (WebCodecs +      │           │    │
│  │  │              │  │  Mediabunny)      │           │    │
│  │  └──────────────┘  └───────────────────┘           │    │
│  │  ┌────────────────────────────────────┐            │    │
│  │  │ pipeline.ts (codec support probe)  │            │    │
│  │  └────────────────────────────────────┘            │    │
│  │                                                      │    │
│  │  ┌────────────────────────────────────────────┐    │    │
│  │  │  WebRTC (Browser-Native)                   │    │    │
│  │  │  - RTCPeerConnection + RTCDataChannel       │    │    │
│  │  │  - STUN: stun.l.google.com:19302           │    │    │
│  │  │  - SDP exchange via copy-paste codes       │    │    │
│  │  └────────────────────────────────────────────┘    │    │
│  └─────────────────────────────────────────────────────┘    │
└─────────────────────────────────────────────────────────────┘
```

### 🎬 Effects Pipeline

Effects are applied frame-by-frame in Canvas2D by `effect-renderer.ts`, which the live preview and the export share. Safari has no canvas `filter`, so color and blur effects use a pixel-based fallback there. Each effect reads the current canvas state, transforms it, and draws back. The order is deterministic: crop/resize → color grade → blur → vignette → glitch → filter preset → pixelate → chroma key → text overlay.

### 🔗 WebRTC Peer-to-Peer Transfer

The P2P sharing system uses raw browser WebRTC APIs. Each code is a base64 session description with its network candidates included. The receiver confirms every byte has arrived before the sender reports success.

### 🏗️ Build & Deployment Pipeline

Vite produces a fully static `dist/` directory. A post-build script strips `crossorigin` from `<link>` tags for GitHub Pages compatibility. GitHub Actions typechecks, tests and builds every pull request, and deploys on every push to `main`.

### 🧪 Test Strategy

| File | What it covers |
|------|---------------|
| `tests/lib/effects.test.ts` | Effect parameters, output size, color and audio math |
| `tests/lib/webrtc.test.ts` | Sharing codes, transfer, backpressure, disconnects |
| `tests/App.test.tsx` | Landing page rendering, receive dialog |

### 🐛 Debug Log Panel

A resizable debug log panel at the bottom displays all internal operations:
- **INFO (blue)** — system info, codec probes, export progress
- **WARN (yellow)** — audio drops, fallback codecs, recoverable errors
- **ERROR (red)** — export failures, unsupported codecs
- **DEBUG (muted)** — codec details, seek sync

### Project Structure

```
src/
├── components/
│   ├── ui/              # shadcn primitives (button, slider, select, switch, etc.)
│   ├── Editor.tsx       # Main editor — orchestrates file loading, effects, export
│   ├── DropZone.tsx     # File upload landing page
│   ├── Toolbar.tsx      # Action toolbar (export format, share button)
│   ├── Timeline.tsx     # Trim timeline with thumbnail strip
│   ├── Preview.tsx      # Video preview with play/pause overlay
│   ├── EffectsPanel.tsx # Effects UI — accordion categories, per-effect controls
│   ├── ShareDialog.tsx  # P2P sharing UI (invite/reply code exchange)
│   └── LogViewer.tsx    # Debug log panel (collapse, copy, clear)
├── lib/
│   ├── effects.ts       # Effect types, defaults, output size
│   ├── effect-renderer.ts     # Draws effects, for preview and export
│   ├── pipeline.ts      # Codec support probe for the debug panel
│   ├── webcodecs-pipeline.ts  # WebCodecs export with sound
│   ├── webrtc.ts        # WebRTC connection, chunked transfer, progress
│   └── utils.ts         # cn() helper
└── types/
    └── index.ts         # TypeScript types (VideoInfo, Effect, LogEntry, etc.)

tests/
├── fixtures/            # Test video files
├── lib/                 # Module tests (effects, webrtc)
└── App.test.tsx
```

## License & Attributions

MIT License — see [LICENSE](./LICENSE).

- **Lucide Icons** are CC BY 4.0
- **Mediabunny** is MPL-2.0 licensed
- All other dependencies are MIT, Apache-2.0, or ISC licensed
