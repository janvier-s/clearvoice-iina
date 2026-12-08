"use strict";

const { core, mpv, event, sidebar, menu, preferences, file, utils, console } = iina;

function requireLocal(name) {
  try {
    return require(`./${name}.js`);
  } catch {
    return require(`./src/${name}.js`);
  }
}

const {
  DEFAULT_CONTROLS,
  SPECTRUM_FREQS,
  normalizeControls,
  normalizeProfile,
  createNarrationSettings,
  computeEqResponseDb,
  computeBeforeAfterCurves,
  computeVoiceScore,
  computeImprovementSummary,
  mergeMetrics,
  roomCheckNeeded,
  roomCheckConfirmsEcho,
  humNotchList,
} = requireLocal("narration-settings");
const { analyzePcmBytes, analyzeStereoSegments } = requireLocal("analyzer");
const { AF_LABEL, compileLavfiChain, diffLavfiChains } = requireLocal("lavfi-compiler");
const { resolveFfmpegBinary, sampleAudioToPcm } = requireLocal("ffmpeg-sampler");
const { METER_LABEL, METER_RATE, buildMeterAfValue, MeterDecoder, bytesToText, isSafeMeterPath } = requireLocal("live-meter");
const { createProfileStore } = requireLocal("profile-store");

const PROFILES = ["broadcast", "warm", "crisp"];
// Same length as the extension's room check: a second listen that alone has to show the echo.
const ROOM_CHECK_SECONDS = 8;
const profileStore = createProfileStore(file);

const state = {
  mediaPath: "",
  mediaTitle: "",
  enabled: false,
  analyzing: false,
  // Without ffmpeg, ClearVoice listens while the video plays: { heard, target, paused, phase }.
  listening: null,
  error: "",
  profile: normalizeProfile(preferences.get("defaultProfile")),
  controls: normalizeControls(DEFAULT_CONTROLS),
  settings: null,
  lastMetrics: null,
  savedScope: null,
  activeStageCount: 0,
  // A/B: every stage neutral while the graph keeps running, so switching is click-free.
  bypass: false,
};

let debounceTimer = null;
let saveTimer = null;
let toggleMenuItem = null;
let bypassMenuItem = null;
// Two views of the ClearVoice filter (compileLavfiChain results, null when none):
//  - optionChain: what mpv's `af` option holds. mpv recreates the lavfi graph from this on
//    every seek, track switch and file change.
//  - liveChain: the values the running graph uses right now. Knob moves retune it via
//    af-command (no rebuild), so it can run ahead of optionChain until the next commit.
let optionChain = null;
let liveChain = null;

function showOsd(message) {
  if (preferences.get("showOsd") === false) return;
  try {
    core.osd(message);
  } catch {
    // Ignore if OSD permission is unavailable.
  }
}

function removeClearVoiceFilter() {
  if (!optionChain) return;
  try {
    mpv.command("af", ["remove", AF_LABEL]);
  } catch {
    // Filter may not be present yet.
  }
  optionChain = null;
  liveChain = null;
}

function writeAfOption(compiled) {
  // `af add @label:...` replaces the filter with the same label in place (full graph rebuild).
  mpv.command("af", ["add", compiled.afValue]);
  optionChain = compiled;
  liveChain = compiled;
}

function isPaused() {
  try {
    return mpv.getFlag("pause");
  } catch {
    return false;
  }
}

function installChain(compiled, { rebuild = false } = {}) {
  if (liveChain && compiled.afValue === liveChain.afValue) return;

  // Same graph shape, different values: retune the running filters with af-command.
  // A rebuild would drop buffered audio and reset compressor/limiter/denoiser state
  // on every knob move. While paused nothing is audible, so just rebuild.
  const commands = rebuild || isPaused() ? null : diffLavfiChains(liveChain, compiled);
  if (commands) {
    try {
      for (const args of commands) mpv.command("af-command", args);
      liveChain = compiled;
      return;
    } catch (err) {
      console.warn(`ClearVoice af-command failed, rebuilding chain: ${err?.message || err}`);
    }
  }
  writeAfOption(compiled);
}

// Persist retuned values into mpv's `af` option. Called only where mpv is about to rebuild
// the graph anyway (seek, pause, audio reinit), so the rebuild is never heard on its own.
function commitLiveChain() {
  if (!liveChain || !optionChain || liveChain.afValue === optionChain.afValue) return;
  try {
    writeAfOption(liveChain);
  } catch (err) {
    console.warn(`ClearVoice commit failed: ${err?.message || err}`);
  }
}

function applyFilterChain(options) {
  const compiled = state.enabled && state.settings
    ? compileLavfiChain(state.settings, state.controls, { bypass: state.bypass })
    : null;
  if (!compiled?.afValue) {
    removeClearVoiceFilter();
    state.activeStageCount = 0;
  } else {
    installChain(compiled, options);
    state.activeStageCount = compiled.stages.length;
  }
  syncMenuState();
}

function syncMenuState() {
  if (toggleMenuItem) {
    toggleMenuItem.selected = Boolean(state.enabled && state.settings);
    toggleMenuItem.enabled = Boolean(state.settings);
  }
  if (bypassMenuItem) {
    bypassMenuItem.selected = Boolean(state.bypass);
    bypassMenuItem.enabled = Boolean(state.enabled && state.settings);
  }
}

// What the analysis found, as short phrases for the result card.
function describeFindings(settings) {
  if (!settings) return [];
  const found = [];
  const fix = settings.stereoFix;
  if (fix?.enabled) {
    found.push({
      "left-only": "Audio only on the left",
      "right-only": "Audio only on the right",
      panned: "Voice panned to one side",
      "phase-inverted": "Phase-inverted channel",
    }[fix.reason] || "Stereo problem");
  }
  if (settings.humNotch?.enabled) {
    const freqs = humNotchList(settings.humNotch).filter((n) => n.enabled).map((n) => Math.round(n.frequency));
    found.push(`Hum at ${(freqs.length ? freqs : [Math.round(settings.humNotch.frequency)]).join(", ")} Hz`);
  }
  // The room reading drives a room-aware EQ; ffmpeg has no dereverb stage to run.
  if (settings.dereverb?.enabled) found.push("Room echo (EQ eased)");
  const floor = settings.measurements?.noiseFloorDb;
  if (settings.denoiser?.enabled && Number.isFinite(floor)) found.push(`Noise floor ${Math.round(floor)} dB`);
  if (settings.dynamicEq?.mud?.enabled) found.push("Muddy low-mids");
  if (settings.dynamicEq?.harsh?.enabled) found.push("Harsh upper-mids");
  if (settings.deesser?.enabled) found.push("Sharp sibilance");
  if (settings.compressor?.enabled) found.push("Uneven levels");
  return found;
}

function buildUiPayload() {
  const settings = state.settings;
  const controls = state.controls;
  const score = settings ? computeVoiceScore(settings, controls) : null;
  const summary = score ? computeImprovementSummary(score) : null;
  const curves = settings ? computeBeforeAfterCurves(settings, controls, SPECTRUM_FREQS) : null;
  if (curves && settings) {
    // Provide unit-strength EQ (without Tone) so the sidebar can preview knob drags at 0 ms.
    curves.baseEqDb = computeEqResponseDb(
      settings,
      { ...controls, eqAmount: 1, toneDb: 0 },
      SPECTRUM_FREQS,
    );
    curves.freqs = SPECTRUM_FREQS;
  }

  return {
    mediaPath: state.mediaPath,
    mediaTitle: state.mediaTitle,
    hasMedia: Boolean(state.mediaPath),
    enabled: state.enabled,
    bypass: state.bypass,
    findings: describeFindings(settings),
    analyzing: state.analyzing,
    listening: state.listening,
    ffmpegAvailable: Boolean(resolveFfmpegBinary(preferences.get("ffmpegPath") || "", utils, file)),
    error: state.error,
    profile: state.profile,
    controls,
    savedScope: state.savedScope,
    activeStageCount: state.activeStageCount,
    hasSettings: Boolean(settings),
    confidence: settings?.confidence || null,
    measurements: settings?.measurements || null,
    recommended: settings
      ? {
          denoise: Boolean(settings.denoiser?.enabled),
          exciter: Boolean(settings.exciter?.enabled),
          gate: Boolean(settings.expander?.enabled),
          dynamicEq: Boolean(settings.dynamicEq?.mud?.enabled || settings.dynamicEq?.harsh?.enabled),
          deesser: Boolean(settings.deesser?.enabled),
          compressor: Boolean(settings.compressor?.enabled),
        }
      : {},
    // Chips for stages this analysis did not enable can't do anything: the UI disables them.
    available: settings
      ? {
          denoise: Boolean(settings.denoiser?.enabled),
          exciter: Boolean(settings.exciter?.enabled),
          gate: Boolean(settings.expander?.enabled),
          dynamicEq: Boolean(settings.dynamicEq?.mud?.enabled || settings.dynamicEq?.harsh?.enabled),
          deesser: Boolean(settings.deesser?.enabled),
          compressor: Boolean(settings.compressor?.enabled),
          loudness: true,
        }
      : null,
    score,
    summary,
    curves,
  };
}

function pushStateToSidebar() {
  try {
    sidebar.postMessage("state", buildUiPayload());
  } catch {
    // Sidebar WebView may not be loaded yet.
  }
}

function flushProfileSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!state.pendingSave) return;
  const { mediaPath, scope, payload } = state.pendingSave;
  state.pendingSave = null;
  profileStore.save(mediaPath, scope, payload);
}

// Knob tweaks arrive in bursts; coalesce the profiles.json rewrite into one trailing write.
function saveCurrentProfile({ immediate = false } = {}) {
  if (!state.mediaPath || !state.settings) return;
  const scope = preferences.get("autoApplyScope") === "file" ? "file" : "folder";
  state.pendingSave = {
    mediaPath: state.mediaPath,
    scope,
    payload: { profile: state.profile, controls: state.controls, settings: state.settings },
  };
  state.savedScope = scope;
  if (saveTimer) clearTimeout(saveTimer);
  if (immediate) {
    flushProfileSave();
  } else {
    saveTimer = setTimeout(flushProfileSave, 600);
  }
}

/** Where ffmpeg should read the audio mpv is actually playing. */
function getActiveAudioSource(mediaPath) {
  try {
    const tracks = mpv.getNative("track-list");
    if (!Array.isArray(tracks)) return { inputPath: mediaPath };
    const selected = tracks.find((t) => t.type === "audio" && t.selected);
    if (!selected) return { inputPath: mediaPath };
    // External audio (e.g. a loaded dub/commentary file) lives in its own file.
    if (selected.external && selected["external-filename"]) {
      return { inputPath: selected["external-filename"] };
    }
    if (Number.isInteger(selected["ff-index"]) && selected["ff-index"] >= 0) {
      return { inputPath: mediaPath, streamIndex: selected["ff-index"] };
    }
    const audioTracks = tracks.filter((t) => t.type === "audio" && !t.external);
    const idx = audioTracks.indexOf(selected);
    return { inputPath: mediaPath, audioStreamIndex: idx >= 0 ? idx : null };
  } catch {
    return { inputPath: mediaPath };
  }
}

function finishAnalysis(metrics, settings) {
  state.lastMetrics = metrics;
  state.settings = settings;
  state.enabled = true;
  state.error = "";

  applyFilterChain();
  saveCurrentProfile({ immediate: true });

  const label = state.profile.charAt(0).toUpperCase() + state.profile.slice(1);
  showOsd(`ClearVoice: ${label} applied`);
}

// Room check: the first listen leans echoey but heard too few phrase endings, so a second,
// separate listen decides. Only its own reading can confirm the echo (pooling lets a stray
// sound-effect tail in the first pass outvote a dry room).
function applyRoomCheck(metrics, settings, check) {
  if (!roomCheckConfirmsEcho(check)) return { metrics, settings };
  const merged = mergeMetrics(metrics, check);
  const next = createNarrationSettings(merged, { profile: state.profile });
  return next.dereverb?.enabled ? { metrics: merged, settings: next } : { metrics, settings };
}

function startAnalysisFor(mediaPath) {
  state.mediaPath = mediaPath;
  state.mediaTitle = mpv.getString("media-title") || mediaPath.split("/").pop() || "";
  state.error = "";
}

async function analyzeAndApply() {
  if (state.analyzing) return;
  // Analyze while listening: stop listening (the button reads "Stop listening").
  if (listen) {
    stopListening();
    showOsd("ClearVoice: Stopped listening");
    pushStateToSidebar();
    return;
  }

  const mediaPath = mpv.getString("path") || "";
  if (!mediaPath) {
    state.error = "Open a video or audio file first.";
    pushStateToSidebar();
    return;
  }

  const preferredFfmpegPath = preferences.get("ffmpegPath") || "";
  if (!resolveFfmpegBinary(preferredFfmpegPath, utils, file)) {
    startAnalysisFor(mediaPath);
    startListening();
    return;
  }

  startAnalysisFor(mediaPath);
  state.analyzing = true;
  pushStateToSidebar();
  showOsd("ClearVoice: Analyzing speech…");

  try {
    const timePos = Number(mpv.getNumber("time-pos")) || 0;
    const duration = Number(mpv.getNumber("duration")) || 0;
    const sampleSec = Number(preferences.get("sampleDurationSec")) || 12;
    const startSec = duration > sampleSec + 2
      ? Math.min(Math.max(0, timePos), Math.max(0, duration - sampleSec))
      : 0;

    const sampleAndAnalyze = async (fromSec, seconds) => {
      const pcm = await sampleAudioToPcm({
        ...getActiveAudioSource(mediaPath),
        startSec: fromSec,
        durationSec: seconds,
        preferredFfmpegPath,
        utils,
        file,
      });
      return analyzePcmBytes(pcm.bytes, {
        sampleRate: pcm.sampleRate,
        channels: pcm.channels,
        maxActiveSeconds: seconds,
      });
    };

    let metrics = await sampleAndAnalyze(startSec, sampleSec);
    let settings = createNarrationSettings(metrics, { profile: state.profile });

    const checkStart = startSec + sampleSec;
    if (roomCheckNeeded(metrics, settings) && (!duration || checkStart + 4 <= duration)) {
      try {
        const check = await sampleAndAnalyze(checkStart, ROOM_CHECK_SECONDS);
        ({ metrics, settings } = applyRoomCheck(metrics, settings, check));
      } catch (err) {
        console.warn("ClearVoice room check skipped:", err?.message || String(err));
      }
    }
    finishAnalysis(metrics, settings);
  } catch (err) {
    const msg = err?.message || String(err);
    console.error("ClearVoice analysis failed:", msg);
    state.error = msg;
    showOsd("ClearVoice: Analysis failed");
  } finally {
    state.analyzing = false;
    pushStateToSidebar();
  }
}

// --- Listening without ffmpeg (see live-meter.js) ---
// A measuring branch goes first in the audio filter chain, so it hears the original audio
// even while a ClearVoice chain is running. Pause, seek and audio changes make mpv rebuild
// the graph, which rewrites the meter file from the start; the decoder keeps what it had
// and starts a new stretch.
const LISTEN_POLL_MS = 500;
const LISTEN_STALL_SECONDS = 8;
const LISTEN_MAX_SECONDS = 60;
let listen = null;

function meterPaths() {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const rel = `@tmp/clearvoice-meter-${id}.txt`;
  let abs = "";
  try {
    abs = utils.resolvePath(rel);
  } catch {
    abs = "";
  }
  if (isSafeMeterPath(abs)) return { rel, abs };
  const fallback = `/private/tmp/clearvoice-meter-${id}.txt`;
  return { rel: fallback, abs: fallback };
}

function startListening() {
  const sampleSec = Number(preferences.get("sampleDurationSec")) || 12;
  const paths = meterPaths();
  try {
    mpv.command("af", ["pre", buildMeterAfValue(paths.abs)]);
  } catch (err) {
    state.error = `ClearVoice could not listen to this audio (${err?.message || err}). Installing ffmpeg fixes this: brew install ffmpeg`;
    pushStateToSidebar();
    return;
  }
  listen = {
    ...paths,
    decoder: new MeterDecoder(),
    offset: 0,
    target: sampleSec,
    firstTarget: sampleSec,
    phase: "first",
    firstMetrics: null,
    firstSettings: null,
    roomFromSamples: 0,
    lastHeard: 0,
    lastProgressAt: Date.now(),
    timer: setInterval(pollListening, LISTEN_POLL_MS),
  };
  updateListeningState();
  showOsd(isPaused() ? "ClearVoice: Press play so ClearVoice can listen" : "ClearVoice: Listening…");
}

function stopListening() {
  if (!listen) return;
  const { timer, rel } = listen;
  listen = null;
  clearInterval(timer);
  try {
    mpv.command("af", ["remove", METER_LABEL]);
  } catch {
    // Already gone (file change).
  }
  try {
    if (file.exists(rel)) file.delete(rel);
  } catch {
    // Ignore temp cleanup errors.
  }
  state.listening = null;
}

function updateListeningState() {
  if (!listen) {
    state.listening = null;
    return;
  }
  const heard = listen.decoder.seconds;
  state.listening = {
    heard: Math.min(heard, listen.target),
    target: listen.target,
    paused: isPaused(),
    phase: listen.phase,
  };
}

function readNewMeterText() {
  let handle = null;
  try {
    if (!file.exists(listen.rel)) return "";
    handle = file.handle(listen.rel, "read");
    if (!handle) return "";
    handle.seekToEnd();
    const size = handle.offset();
    if (size < listen.offset) {
      // The graph restarted and rewrote the file.
      listen.decoder.restart();
      listen.offset = 0;
    }
    if (size === listen.offset) return "";
    handle.seekTo(listen.offset);
    const bytes = handle.readToEnd();
    listen.offset += bytes ? bytes.length : 0;
    return bytesToText(bytes);
  } finally {
    if (handle) handle.close();
  }
}

function pollListening() {
  if (!listen) return;
  try {
    const text = readNewMeterText();
    listen.decoder.pushText(text);
    if (listen.decoder.needsRestart) {
      listen.decoder.restart();
      listen.offset = 0;
    }
  } catch (err) {
    console.warn(`ClearVoice meter read failed: ${err?.message || err}`);
  }

  const heard = listen.decoder.seconds;
  if (heard > listen.lastHeard + 0.05) {
    listen.lastHeard = heard;
    listen.lastProgressAt = Date.now();
  } else if (!isPaused() && (Date.now() - listen.lastProgressAt) / 1000 > LISTEN_STALL_SECONDS) {
    stopListening();
    state.error = "ClearVoice could not hear this audio track. Installing ffmpeg lets it read the file directly: brew install ffmpeg";
    showOsd("ClearVoice: Analysis failed");
    pushStateToSidebar();
    return;
  }

  if (heard >= listen.target) finishListeningPhase();
  updateListeningState();
  pushStateToSidebar();
}

// Stretches heard after `fromSamples` (per channel), for the room check's own reading.
function segmentsAfter(segments, fromSamples) {
  const out = [];
  let skipped = 0;
  for (const segment of segments) {
    if (skipped + segment.frames <= fromSamples) {
      skipped += segment.frames;
      continue;
    }
    const startFrame = Math.max(0, fromSamples - skipped);
    out.push({ samples: segment.samples.subarray(startFrame * 2, segment.frames * 2), frames: segment.frames - startFrame });
    skipped += segment.frames;
  }
  return out;
}

function finishListeningPhase() {
  const segments = listen.decoder.snapshot();
  if (listen.phase === "first") {
    let metrics;
    let settings;
    try {
      metrics = analyzeStereoSegments(segments, { sampleRate: METER_RATE, maxActiveSeconds: listen.firstTarget });
      settings = createNarrationSettings(metrics, { profile: state.profile });
    } catch (err) {
      // Mostly music or silence so far: keep listening a while before giving up.
      if (listen.target + 6 <= LISTEN_MAX_SECONDS) {
        listen.target += 6;
        listen.firstTarget += 6;
        return;
      }
      stopListening();
      state.error = err?.message || String(err);
      showOsd("ClearVoice: Analysis failed");
      return;
    }
    if (roomCheckNeeded(metrics, settings)) {
      listen.phase = "room";
      listen.firstMetrics = metrics;
      listen.firstSettings = settings;
      listen.roomFromSamples = listen.decoder.sampleCount;
      listen.target = listen.decoder.seconds + ROOM_CHECK_SECONDS;
      return;
    }
    stopListening();
    finishAnalysis(metrics, settings);
    return;
  }

  let { firstMetrics: metrics, firstSettings: settings } = listen;
  try {
    const check = analyzeStereoSegments(segmentsAfter(segments, listen.roomFromSamples), {
      sampleRate: METER_RATE,
      maxActiveSeconds: ROOM_CHECK_SECONDS,
    });
    ({ metrics, settings } = applyRoomCheck(metrics, settings, check));
  } catch (err) {
    console.warn("ClearVoice room check skipped:", err?.message || String(err));
  }
  stopListening();
  finishAnalysis(metrics, settings);
}

function toggleEnabled(nextValue) {
  if (!state.settings) {
    showOsd("ClearVoice: Run Analyze first");
    return;
  }
  state.enabled = typeof nextValue === "boolean" ? nextValue : !state.enabled;
  state.bypass = false;
  applyFilterChain();
  showOsd(state.enabled ? "ClearVoice: On" : "ClearVoice: Off");
  pushStateToSidebar();
}

function setBypass(nextValue, { osd = true } = {}) {
  if (!state.settings || !state.enabled) {
    if (osd) showOsd("ClearVoice: Run Analyze first");
    return;
  }
  const next = typeof nextValue === "boolean" ? nextValue : !state.bypass;
  if (next === state.bypass) return;
  state.bypass = next;
  applyFilterChain();
  if (osd) showOsd(state.bypass ? "ClearVoice: Original" : "ClearVoice: Processed");
  pushStateToSidebar();
}

function setProfile(nextProfile) {
  const normalized = normalizeProfile(nextProfile);
  if (normalized === state.profile) return;
  state.profile = normalized;

  if (state.lastMetrics) {
    try {
      state.settings = createNarrationSettings(state.lastMetrics, { profile: state.profile });
    } catch {
      // Keep existing settings if re-derivation fails.
    }
  }
  if (state.settings) {
    applyFilterChain();
    saveCurrentProfile();
    const label = state.profile.charAt(0).toUpperCase() + state.profile.slice(1);
    showOsd(`ClearVoice: ${label}`);
  }
  pushStateToSidebar();
}

function cycleProfile() {
  const idx = PROFILES.indexOf(state.profile);
  setProfile(PROFILES[(idx + 1) % PROFILES.length]);
}

function updateControls(patch, immediate = false) {
  state.controls = normalizeControls({ ...state.controls, ...patch });
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  if (immediate) {
    // Push UI state first so the sidebar never waits on mpv's filter rebuild.
    pushStateToSidebar();
    if (state.settings && state.enabled) {
      applyFilterChain();
    }
    if (state.settings) {
      saveCurrentProfile();
    }
  } else {
    // Trailing debounce for scroll-wheel tweaks so mpv only rebuilds once scrolling pauses.
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      pushStateToSidebar();
      if (state.settings && state.enabled) {
        applyFilterChain();
      }
      if (state.settings) {
        saveCurrentProfile();
      }
    }, 180);
  }
}

function resetControls() {
  state.controls = normalizeControls(DEFAULT_CONTROLS);
  if (state.settings) {
    applyFilterChain();
    saveCurrentProfile();
  }
  pushStateToSidebar();
}

function forgetSavedProfile() {
  state.pendingSave = null;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (state.mediaPath) {
    profileStore.remove(state.mediaPath);
  }
  state.savedScope = null;
  state.settings = null;
  state.lastMetrics = null;
  state.enabled = false;
  state.bypass = false;
  removeClearVoiceFilter();
  syncMenuState();
  showOsd("ClearVoice: Profile cleared");
  pushStateToSidebar();
}

// Resolve the saved profile for `mediaPath` and install its chain. Runs from mpv's on_load
// hook, i.e. before audio starts, so the first frames are already processed and moving
// between episodes of one folder keeps the identical chain live without any reinit.
function prepareForMedia(mediaPath) {
  stopListening();
  flushProfileSave();
  state.mediaPath = mediaPath;
  state.mediaTitle = mediaPath.split("/").pop() || "";
  state.error = "";
  state.lastMetrics = null;
  state.settings = null;
  state.enabled = false;
  state.bypass = false;
  state.savedScope = null;
  state.profile = normalizeProfile(preferences.get("defaultProfile"));
  state.controls = normalizeControls(DEFAULT_CONTROLS);
  state.preparedPath = mediaPath;
  // The new file's graph is built from the `af` option, so that is what will be live.
  liveChain = optionChain;

  if (mediaPath && preferences.get("autoApplySaved") !== false) {
    const scope = preferences.get("autoApplyScope") === "file" ? "file" : "folder";
    const match = profileStore.get(mediaPath, scope);
    if (match?.entry?.settings) {
      state.settings = match.entry.settings;
      state.profile = normalizeProfile(match.entry.profile);
      state.controls = normalizeControls(match.entry.controls);
      state.savedScope = match.scope;
      state.enabled = true;
      state.announceSaved = true;
    }
  }
  // Installs the saved chain, keeps an identical one untouched, or removes a stale one.
  applyFilterChain({ rebuild: true });
}

function onLoadHook() {
  try {
    prepareForMedia(mpv.getString("path") || mpv.getString("stream-open-filename") || "");
  } catch (err) {
    console.error("ClearVoice on_load failed:", err?.message || String(err));
  }
}

function onFileLoaded() {
  const mediaPath = mpv.getString("path") || "";
  // Fallback when the on_load hook did not run for this file (or the path was redirected).
  if (state.preparedPath !== mediaPath) prepareForMedia(mediaPath);
  state.preparedPath = null;
  state.mediaTitle = mpv.getString("media-title") || mediaPath.split("/").pop() || "";

  if (state.announceSaved) {
    state.announceSaved = false;
    const label = state.profile.charAt(0).toUpperCase() + state.profile.slice(1);
    showOsd(`ClearVoice: ${label} (saved)`);
  }
  syncMenuState();
  pushStateToSidebar();
}

function onEndFile() {
  stopListening();
  // Keep the chain installed: the next file's on_load decides whether it stays, changes or
  // goes. Removing it here would force a rebuild for every file in a saved folder.
  flushProfileSave();
}

// --- Sidebar setup ---
// IINA requires sidebar.loadFile() to run after iina.window-loaded,
// and loadFile() clears previous listeners, so onMessage() must come after it.
let sidebarMounted = false;

function mountSidebar() {
  if (sidebarMounted) return;
  try {
    sidebar.loadFile("ui/sidebar.html");
    sidebarMounted = true;
  } catch (err) {
    console.error("ClearVoice sidebar.loadFile failed:", err?.message || String(err));
    return;
  }

  sidebar.onMessage("ready", () => {
    pushStateToSidebar();
  });
  sidebar.onMessage("analyze", () => {
    analyzeAndApply();
  });
  sidebar.onMessage("toggle-enabled", (data) => {
    toggleEnabled(data?.enabled);
  });
  sidebar.onMessage("set-bypass", (data) => {
    // Hold-to-compare from the sidebar: no OSD flash on every press.
    setBypass(data?.bypass, { osd: false });
  });
  sidebar.onMessage("set-profile", (data) => {
    setProfile(data?.profile);
  });
  sidebar.onMessage("update-controls", (data) => {
    updateControls(data?.patch || {}, Boolean(data?.immediate));
  });
  sidebar.onMessage("reset-controls", () => {
    resetControls();
  });
  sidebar.onMessage("forget-profile", () => {
    forgetSavedProfile();
  });

  if (mpv.getString("path") && !state.mediaPath) {
    onFileLoaded();
  } else {
    pushStateToSidebar();
  }
}

event.on("iina.window-loaded", () => {
  mountSidebar();
});

// --- Native Menu setup ---
menu.addItem(
  menu.item("Analyze & Apply", () => analyzeAndApply(), {
    keyBinding: "Ctrl+Shift+a",
  }),
);
toggleMenuItem = menu.item("Enable ClearVoice", () => toggleEnabled(), {
  keyBinding: "Ctrl+Shift+v",
  enabled: false,
  selected: false,
});
menu.addItem(toggleMenuItem);
bypassMenuItem = menu.item("Compare with Original (A/B)", () => setBypass(), {
  keyBinding: "Ctrl+Shift+b",
  enabled: false,
  selected: false,
});
menu.addItem(bypassMenuItem);
menu.addItem(
  menu.item("Cycle Voice Target", () => cycleProfile(), {
    keyBinding: "Ctrl+Shift+t",
  }),
);
menu.addItem(menu.separator());
menu.addItem(
  menu.item("Open ClearVoice Sidebar", () => {
    mountSidebar();
    sidebar.show();
    pushStateToSidebar();
  }),
);

// --- Lifecycle events ---
try {
  mpv.addHook("on_load", 40, onLoadHook);
} catch (err) {
  console.warn(`ClearVoice: on_load hook unavailable, applying on file-loaded: ${err?.message || err}`);
}
event.on("mpv.file-loaded", onFileLoaded);
// mpv rebuilds the lavfi graph from the `af` option on these; commit retuned values first.
event.on("mpv.seek", commitLiveChain);
event.on("mpv.audio-reconfig", commitLiveChain);
event.on("mpv.pause.changed", () => {
  if (isPaused()) commitLiveChain();
});
event.on("mpv.end-file", onEndFile);
