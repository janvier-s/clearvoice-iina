# ClearVoice for IINA

Clearer speech in [IINA](https://iina.io), tuned to the recording you are watching.

ClearVoice listens to a short sample of the current video, works out what the voice needs (less hum, less mud, steadier level, softer sibilance), and applies a custom processing chain using the FFmpeg filters already built into IINA. Everything runs locally. No audio leaves your Mac.

It works best on spoken-word content: lectures, podcasts, interviews, documentaries and video essays.

<p align="center">
  <img src="docs/sidebar.png" alt="ClearVoice sidebar in IINA" width="320">
</p>

## Features

- **One-click analysis.** Measures the voice spectrum, loudness (LUFS), pitch, mains hum and its harmonics, room echo, noise floor, stereo balance, harsh and muddy bursts, and sibilance, then builds a chain for that recording.
- **Tailored processing.** EQ (room-aware when the recording is echoey), hum notches, denoiser, gate, compressor, dynamic EQ, de-esser, exciter, loudness leveling and a limiter. Only the stages the recording needs are used.
- **Seamless tuning.** Knobs and stage switches update the running filters in place, so there are no dropouts while you adjust.
- **A/B compare.** Hold the A/B button, or press `Ctrl+Shift+B`, to hear the original audio instantly.
- **Remembers your settings.** Profiles are saved per folder or per file and applied before playback starts, so the next episode in a series sounds right from the first second.
- **Plays well with others.** ClearVoice uses its own labeled audio filter and never touches your other IINA audio filters.

## Requirements

- IINA with plugin support (version 1.4 or later)
- Optional: `ffmpeg` (for example `brew install ffmpeg`) for instant analysis. Without it, ClearVoice listens to about 12 seconds of playback instead, using the FFmpeg filters built into IINA. If ffmpeg lives somewhere unusual, set its path in **Settings > Plugins > ClearVoice**.

## Install

In IINA, open **Settings > Plugins**, choose to install a plugin from GitHub, and enter:

```
janvier-s/clearvoice-iina
```

IINA checks this repository for updates automatically.

You can also download the `.iinaplgz` file from the [latest release](https://github.com/janvier-s/clearvoice-iina/releases/latest) and open it with IINA.

## Usage

1. Play a video or audio file and open the **ClearVoice** tab in the sidebar.
2. Click **Analyze & Apply**, or press `Ctrl+Shift+A`.
3. Pick a target voice: **Broadcast**, **Warm** or **Crisp**.
4. Adjust to taste:

| Control | What it does |
| --- | --- |
| EQ Strength | Scales the tonal correction: EQ, hum notch and exciter |
| Dynamics Strength | Scales the denoiser, gate, compressor, dynamic EQ and de-esser |
| Tone | Tilts the voice darker or brighter |
| Dry / Wet | Blends processed and original audio (85% by default) |
| Output Trim | Final level adjustment |
| Stages | Switch individual stages on or off. Stages the analysis did not need are shown dashed and cannot be enabled. |
| Denoise strength | Light, Medium or Strong, shown while Denoise is on |
| Loudness leveling | Keeps playback volume steady at -14 LUFS |

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+Shift+A` | Analyze and apply |
| `Ctrl+Shift+V` | Turn ClearVoice on or off |
| `Ctrl+Shift+B` | Compare with the original (A/B) |

All three are also in the **Plugin > ClearVoice** menu.

### Settings

Under **Settings > Plugins > ClearVoice**:

- **Default Voice Target**: the target used for new analyses
- **Analysis Sample Length**: how many seconds of audio to analyze (12 by default)
- **Profile Memory Scope**: remember settings per folder or per file
- **Custom ffmpeg Path**: only needed if `ffmpeg` is installed but not found automatically

## How it works

1. ClearVoice extracts a short PCM sample around the playback position with `ffmpeg`. This takes around 50 to 150 ms on local files. Without ffmpeg, it adds a measuring branch to the start of IINA's audio filters while the video plays and reads the samples back (rounded to 15 bits) through filter metadata (see `src/live-meter.js`). Listening uses about a fifth of one CPU core. The audio you hear is unchanged, and the branch is removed once ClearVoice has heard enough.
2. A pure JavaScript analyzer measures a 48-band long-term speech spectrum, K-weighted loudness, fundamental frequency, 50/60 Hz hum and its 2nd/3rd harmonics, room decay time from phrase endings, stereo phase and balance, noise floor, dynamic range, and sibilance.
3. The results are compiled into a single labeled `lavfi` audio filter (`@clearvoice`) built from FFmpeg filters such as `highpass`, `equalizer`, `afftdn`, `agate`, `adynamicequalizer`, `deesser`, `acompressor`, `aexciter` and `alimiter`.
4. Every stage the analysis selected stays in the graph. Knobs, stage switches and A/B only move parameters between their working values and neutral values with mpv's `af-command`, so the graph is never rebuilt while you listen.

## Privacy

ClearVoice makes no network requests. Analysis happens on your Mac, and saved profiles stay in IINA's plugin data folder.

## Development

```sh
git clone https://github.com/janvier-s/clearvoice-iina.git
cd clearvoice-iina
npm run link    # symlink the plugin into IINA
npm test        # run the test suite (needs ffmpeg on PATH)
npm run pack    # build a .iinaplgz
```

Restart IINA after linking, then enable ClearVoice in **Settings > Plugins**.

| Path | Contents |
| --- | --- |
| `src/main.js` | Plugin entry: IINA events, menu items, sidebar messaging |
| `src/analyzer.js` | Speech analysis |
| `src/narration-settings.js` | Turns measurements and controls into stage settings |
| `src/lavfi-compiler.js` | Builds the filter graph and the in-place update commands |
| `src/ffmpeg-sampler.js` | Extracts the audio sample with ffmpeg |
| `src/live-meter.js` | Listens during playback when ffmpeg is not installed |
| `src/profile-store.js` | Saved per-folder and per-file profiles |
| `ui/` | Sidebar and preferences pages |
| `tests/` | Node test suite |

## Feedback

Found a bug or have an idea? [Open an issue](https://github.com/janvier-s/clearvoice-iina/issues).

## License

[MIT](LICENSE)
