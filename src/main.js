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
const { analyzePcmBytes } = requireLocal("analyzer");
const { AF_LABEL, compileLavfiChain, diffLavfiChains } = requireLocal("lavfi-compiler");
const { sampleAudioToPcm } = requireLocal("ffmpeg-sampler");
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

async function analyzeAndApply() {
  if (state.analyzing) return;

  const mediaPath = mpv.getString("path") || "";
  if (!mediaPath) {
    state.error = "Open a video or audio file first.";
    pushStateToSidebar();
    return;
  }

  state.mediaPath = mediaPath;
  state.mediaTitle = mpv.getString("media-title") || mediaPath.split("/").pop() || "";
  state.analyzing = true;
  state.error = "";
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
        preferredFfmpegPath: preferences.get("ffmpegPath") || "",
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

    // Room check: the first listen leans echoey but heard too few phrase endings.
    // Read the next stretch of the file; only its own reading can confirm the echo
    // (pooling lets a stray sound-effect tail in the first pass outvote a dry room).
    const checkStart = startSec + sampleSec;
    if (roomCheckNeeded(metrics, settings) && (!duration || checkStart + 4 <= duration)) {
      try {
        const check = await sampleAndAnalyze(checkStart, ROOM_CHECK_SECONDS);
        if (roomCheckConfirmsEcho(check)) {
          const merged = mergeMetrics(metrics, check);
          const next = createNarrationSettings(merged, { profile: state.profile });
          if (next.dereverb?.enabled) {
            metrics = merged;
            settings = next;
          }
        }
      } catch (err) {
        console.warn("ClearVoice room check skipped:", err?.message || String(err));
      }
    }
    state.lastMetrics = metrics;
    state.settings = settings;
    state.enabled = true;
    state.error = "";

    applyFilterChain();
    saveCurrentProfile({ immediate: true });

    const label = state.profile.charAt(0).toUpperCase() + state.profile.slice(1);
    showOsd(`ClearVoice: ${label} applied`);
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
