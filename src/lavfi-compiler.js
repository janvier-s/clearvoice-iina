"use strict";

function loadNarrationSettings() {
  try {
    return require("./narration-settings.js");
  } catch {
    return require("./src/narration-settings.js");
  }
}

const { clamp, humNotchList, scaleSettings } = loadNarrationSettings();

const AF_LABEL = "@clearvoice";
// mpv's af-command takes the label without the leading "@".
const AF_COMMAND_LABEL = AF_LABEL.slice(1);
const INSTANCE_PREFIX = "cv";

// Options each filter accepts as runtime commands (flag "T" in `ffmpeg -h filter=X`,
// verified against the FFmpeg 9.0 build bundled with IINA 1.5). Changing only these lets
// mpv's `af-command` retune the live graph instead of tearing it down and rebuilding it,
// which drops buffered audio and resets compressor/limiter/denoiser state.
const RUNTIME_PARAMS = {
  equalizer: ["f", "w", "g"],
  bass: ["f", "w", "g"],
  treble: ["f", "w", "g"],
  highpass: ["f"],
  volume: ["volume"],
  afftdn: ["nr", "nf"],
  agate: ["threshold", "range", "ratio", "attack", "release", "knee"],
  acompressor: ["threshold", "ratio", "attack", "release", "knee"],
  adynamicequalizer: ["threshold", "dfrequency", "dqfactor", "tfrequency", "tqfactor", "attack", "release", "ratio", "range"],
  aexciter: ["amount"],
  alimiter: ["limit"],
  stereotools: ["mode"],
  // deesser's own options are fixed, but its generic timeline `enable` switch is a command.
  deesser: ["enable"],
};

function dbToLinear(db) {
  return 10 ** (db / 20);
}

function fmt(value, digits = 3) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0";
  const rounded = Number(num.toFixed(digits));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function filter(name, params) {
  return { name, params };
}

// stereotools modes are sample-identical to the equivalent `pan` matrices (verified with
// ffmpeg null tests) and, unlike pan, can be switched at runtime ("lr>lr" = untouched).
const STEREO_FIX_MODES = {
  "left-only": "lr>ll",
  "right-only": "lr>rr",
  mono: "lr>l+r",
  "invert-right-mono": "lr>l-r",
};

function compileStereoFix(stereoFix) {
  if (!stereoFix?.enabled) return null;
  const mode = STEREO_FIX_MODES[stereoFix.mode];
  return mode ? filter("stereotools", [["mode", mode]]) : null;
}

function compileEqBand(band) {
  if (!band?.enabled || Math.abs(band.gain) < 0.1) return null;
  const f = Math.round(clamp(band.frequency, 20, 18000));
  const q = fmt(clamp(band.q || 1, 0.3, 12), 2);
  const g = fmt(clamp(band.gain, -12, 12), 2);

  const name = band.type === "highshelf" ? "treble" : band.type === "lowshelf" ? "bass" : "equalizer";
  return filter(name, [["f", f], ["t", "q"], ["w", q], ["g", g]]);
}

function compileDynamicEqBand(band, attackMs, releaseMs) {
  if (!band?.enabled || Number(band.maxReduction) < 0.5) return null;
  const freq = Math.round(clamp(band.frequency, 80, 12000));
  const q = fmt(clamp(band.q || 1.4, 0.5, 6), 2);
  const range = fmt(clamp(band.maxReduction, 1.0, 6.0), 2);
  const ratio = fmt(clamp(band.ratio || 2.4, 1.2, 6.0), 2);
  // Map ClearVoice's dBFS band threshold (-42..-12 dBFS) into FFmpeg's 0..100 scale.
  const threshold = fmt(clamp((Number(band.threshold ?? -28) + 48) * 0.45, 2, 35), 1);
  return filter("adynamicequalizer", [
    ["threshold", threshold], ["dfrequency", freq], ["dqfactor", q], ["tfrequency", freq],
    ["tqfactor", q], ["attack", attackMs], ["release", releaseMs], ["ratio", ratio],
    ["range", range], ["mode", "cutabove"],
  ]);
}

/**
 * Translate ClearVoice settings + user controls into an mpv lavfi audio filter chain.
 */
const STAGE_SWITCH_KEYS = ["loudness", "denoise", "exciter", "gate", "dynamicEq", "deesser", "compressor"];

/**
 * Translate ClearVoice settings + user controls into an mpv lavfi audio filter chain.
 *
 * The graph's shape is fixed per analysis: every stage the analysis enabled, at full
 * strength (the "anchor"). Knobs, stage switches, Dry/Wet and the A/B bypass only change
 * runtime-tunable values within that shape, parking unused stages at neutral values, so
 * none of them forces mpv to rebuild the graph (which is an audible dropout and resets the
 * compressor/limiter/denoiser state).
 *
 * options.bypass — every stage neutral: the A/B "original" with the graph kept running.
 */
function compileLavfiChain(settings, controls = {}, { bypass = false } = {}) {
  const empty = { filterGraph: "", afValue: "", stages: [], filters: [], structureKey: "", effective: null };
  const mix = clamp(Number(controls?.dryWet ?? 1), 0, 1);

  const anchorControls = { ...controls, eqAmount: 1, dynamicsAmount: 1, toneDb: 6, dryWet: 1, denoiseAmount: 2 };
  for (const key of STAGE_SWITCH_KEYS) anchorControls[key] = true;
  const anchor = buildFilters(settings, anchorControls, 1).filters;
  if (!anchor.some((f) => !f.placeholder)) return empty;

  const built = mix <= 0.005 || bypass ? { filters: [], effective: null } : buildFilters(settings, controls, mix);
  const merged = mergeOntoAnchor(anchor, built.filters);
  // Unreachable with the anchor above (it is a superset); kept as a safe fallback.
  if (!merged) return finishChain(built.filters, built.effective);
  return finishChain(merged, built.effective, { keepNeutral: true });
}

// Values that make a filter pass audio through unchanged (verified with ffmpeg null tests:
// bit-exact for agate/acompressor/aexciter/volume/stereotools/deesser-disabled,
// phase-only for the biquads, latency-only for afftdn and alimiter).
const NEUTRAL_PARAMS = {
  equalizer: { g: 0 },
  bass: { g: 0 },
  treble: { g: 0 },
  highpass: { f: 5 },
  volume: { volume: "0dB" },
  afftdn: { nr: 0.01 },
  agate: { range: 1 },
  acompressor: { ratio: 1 },
  adynamicequalizer: { ratio: 0 },
  aexciter: { amount: 0 },
  alimiter: { limit: 1 },
  stereotools: { mode: "lr>lr" },
  deesser: { enable: 0 },
};

/**
 * Lay the current filters onto the anchor chain. A stage present now takes its runtime
 * values from the current build (fixed options stay at the anchor's, e.g. deesser strength);
 * a stage absent now becomes a neutral placeholder. Returns null when the current chain has
 * a stage the anchor lacks.
 */
function mergeOntoAnchor(anchor, current) {
  const byStage = new Map(current.map((f) => [f.stage, f]));
  const anchorStages = new Set(anchor.map((a) => a.stage));
  if (current.some((f) => !anchorStages.has(f.stage))) return null;
  return anchor.map((a) => {
    const runtime = RUNTIME_PARAMS[a.name] || [];
    const cur = byStage.get(a.stage);
    if (cur) {
      const curParams = new Map(cur.params);
      return {
        ...a,
        placeholder: cur.placeholder,
        params: a.params.map(([k, v]) => [k, runtime.includes(k) && curParams.has(k) ? curParams.get(k) : v]),
      };
    }
    const neutral = NEUTRAL_PARAMS[a.name] || {};
    return { ...a, placeholder: true, params: a.params.map(([k, v]) => [k, k in neutral ? neutral[k] : v]) };
  });
}

function buildFilters(settings, controls, mix) {

  // Phase-coherent Dry/Wet: scale all processing intensity smoothly toward dry
  // instead of parallel asplit/amix (which comb-filters with IIR EQ & afftdn latency).
  const mixedControls = mix >= 0.995
    ? controls
    : {
        ...controls,
        eqAmount: Number(controls?.eqAmount ?? 1) * mix,
        dynamicsAmount: Number(controls?.dynamicsAmount ?? 0.85) * mix,
        toneDb: Number(controls?.toneDb ?? 0) * mix,
        outputTrimDb: Number(controls?.outputTrimDb ?? 0) * mix,
      };

  const effective = scaleSettings(settings, mixedControls);
  if (!effective) return { filters: [], effective: null };

  const filters = [];
  // push(stage, spec, { placeholder }) — placeholders are neutral filters kept in the
  // graph so the knobs that drive them can be retuned in place via af-command.
  const push = (stage, spec, { placeholder = false } = {}) => {
    if (!spec) return;
    filters.push({ stage, placeholder, ...spec });
  };

  // 1. Stereo / phase repair
  push("stereoFix", compileStereoFix(effective.stereoFix));

  // 2. High-pass rumble filter (12 dB/oct Butterworth)
  if (effective.highpass?.enabled) {
    const f = Math.round(clamp(effective.highpass.frequency || 80, 40, 140));
    push("highpass", filter("highpass", [["f", f], ["p", 2]]));
  }

  // 3. Mains hum notches: the fundamental and/or its 2nd/3rd harmonics (50-180 Hz).
  // One stage per frequency, so a knob that drops a shallow notch parks it at neutral.
  for (const notch of humNotchList(effective.humNotch)) {
    if (!notch.enabled || Math.abs(notch.gain) < 0.2) continue;
    const f = Math.round(clamp(notch.frequency || 60, 45, 190));
    const q = fmt(clamp(notch.q || 8, 2, 16), 2);
    const g = fmt(clamp(notch.gain, -12, -0.2), 2);
    push(`humNotch:${f}`, filter("equalizer", [["f", f], ["t", "q"], ["w", q], ["g", g]]));
  }

  // 4. FFT Denoiser (opt-in)
  if (effective.denoiser?.enabled && effective.denoiser.maxReductionDb >= 0.5) {
    const nr = fmt(clamp(effective.denoiser.maxReductionDb, 1, 18), 1);
    const nf = fmt(clamp(effective.measurements?.noiseFloorDb ?? -45, -75, -22), 1);
    push("denoiser", filter("afftdn", [["nr", nr], ["nf", nf]]));
  }

  // 5. Gentle downward expander / noise gate
  if (effective.expander?.enabled && effective.expander.maxAttenuation >= 0.5) {
    const threshold = fmt(clamp(dbToLinear(effective.expander.threshold ?? -48), 0.0005, 0.5), 5);
    const range = fmt(clamp(dbToLinear(-effective.expander.maxAttenuation), 0.02, 0.98), 4);
    const ratio = fmt(clamp(effective.expander.ratio || 1.8, 1.1, 6), 2);
    const attack = fmt(clamp((effective.expander.attack || 0.004) * 1000, 1, 50), 1);
    const release = fmt(clamp((effective.expander.release || 0.18) * 1000, 30, 600), 1);
    push("expander", filter("agate", [
      ["threshold", threshold], ["range", range], ["ratio", ratio], ["attack", attack],
      ["release", release], ["knee", 2.5], ["detection", "rms"], ["link", "average"],
    ]));
  }

  // 6. 6-band parametric EQ
  for (const band of effective.eqBands || []) {
    push(`eq:${band.id}`, compileEqBand(band));
  }

  // 7. Tone tilt — always present (0 dB when neutral) so the Tone knob never rebuilds the graph.
  const lowTone = effective.tone?.lowGain || 0;
  const highTone = effective.tone?.highGain || 0;
  push("tone:low", filter("bass", [["f", 300], ["t", "q"], ["w", 0.707], ["g", fmt(Math.abs(lowTone) >= 0.1 ? lowTone : 0, 2)]]), {
    placeholder: Math.abs(lowTone) < 0.1,
  });
  push("tone:high", filter("treble", [["f", 2500], ["t", "q"], ["w", 0.707], ["g", fmt(Math.abs(highTone) >= 0.1 ? highTone : 0, 2)]]), {
    placeholder: Math.abs(highTone) < 0.1,
  });

  // 8. Optional loudness contour (scaled by mix)
  if (effective.loudness?.enabled) {
    const l = effective.loudness;
    push("loudness:low", filter("bass", [["f", l.lowFreq], ["t", "q"], ["w", 0.707], ["g", fmt(l.lowGain * mix, 2)]]));
    push("loudness:mid", filter("equalizer", [["f", l.midFreq], ["t", "q"], ["w", fmt(l.midQ, 2)], ["g", fmt(l.midGain * mix, 2)]]));
    push("loudness:high", filter("treble", [["f", l.highFreq], ["t", "q"], ["w", 0.707], ["g", fmt(l.highGain * mix, 2)]]));
  }

  // 9. Harmonic exciter (opt-in)
  if (effective.exciter?.enabled && effective.exciter.mix >= 0.03) {
    const amount = fmt(clamp(effective.exciter.mix * 4.5, 0.1, 1.5), 2);
    push("exciter", filter("aexciter", [["amount", amount], ["drive", 4.5], ["blend", 0], ["freq", 4500], ["ceil", 16000]]));
  }

  // 10. 2-band Dynamic EQ (mud & harshness bursts)
  push("dynamicEq:mud", compileDynamicEqBand(effective.dynamicEq?.mud, 18, 160));
  push("dynamicEq:harsh", compileDynamicEqBand(effective.dynamicEq?.harsh, 8, 110));

  // 11. De-esser
  if (effective.deesser?.enabled && effective.deesser.maxReduction >= 0.4) {
    const intensity = fmt(clamp(effective.deesser.maxReduction / 8, 0.12, 0.7), 2);
    const maxDeess = fmt(clamp(effective.deesser.maxReduction / 7, 0.2, 0.85), 2);
    // FFmpeg deesser 'f' is 0..1 (~3 kHz..10 kHz, default 0.5 ≈ 6.5 kHz).
    const normFreq = fmt(clamp((Number(effective.deesser.frequency || 6500) - 3500) / 6000, 0.15, 0.9), 2);
    push("deesser", filter("deesser", [["i", intensity], ["m", maxDeess], ["f", normFreq], ["s", "o"], ["enable", 1]]));
  }

  // 12. Compressor
  if (effective.compressor?.enabled && effective.compressor.ratio > 1.05) {
    const threshold = fmt(clamp(dbToLinear(effective.compressor.threshold ?? -22), 0.001, 0.95), 5);
    const ratio = fmt(clamp(effective.compressor.ratio, 1.05, 8), 2);
    const attack = fmt(clamp((effective.compressor.attack || 0.018) * 1000, 2, 100), 1);
    const release = fmt(clamp((effective.compressor.release || 0.16) * 1000, 40, 800), 1);
    const knee = fmt(clamp(dbToLinear((effective.compressor.knee || 6) * 0.5), 1, 8), 2);
    push("compressor", filter("acompressor", [
      ["threshold", threshold], ["ratio", ratio], ["attack", attack], ["release", release],
      ["knee", knee], ["detection", "rms"], ["link", "average"],
    ]));
  }

  // 13. Makeup / output gain — always present so Trim/Dynamics never rebuild the graph.
  const gainDb = Number(effective.output?.gain || 0);
  const hasRealStage = filters.some((f) => !f.placeholder);
  if (hasRealStage || Math.abs(gainDb) >= 0.1) {
    const db = Math.abs(gainDb) >= 0.1 ? clamp(gainDb, -24, 16) : 0;
    push("volume", filter("volume", [["volume", `${fmt(db, 2)}dB`]]), { placeholder: db === 0 });
  }

  // 14. True-peak safety limiter (level=0 disables auto-leveling!)
  if (filters.some((f) => !f.placeholder)) {
    const ceilingDb = Number(effective.output?.limiterThreshold ?? -0.3);
    const limitLin = fmt(clamp(dbToLinear(ceilingDb), 0.5, 0.99), 4);
    push("limiter", filter("alimiter", [["limit", limitLin], ["attack", 3], ["release", 50], ["level", 0]]));
  }

  return { filters, effective };
}

function finishChain(filters, effective, { keepNeutral = false } = {}) {
  // A chain of only neutral placeholders does nothing: emit no filter at all — unless it is
  // the anchored shape, kept running so returning from Dry/Wet 0 or A/B is seamless.
  if (!filters.length || (!keepNeutral && !filters.some((f) => !f.placeholder))) {
    return { filterGraph: "", afValue: "", stages: [], filters: [], structureKey: "", effective };
  }

  filters.forEach((f, i) => {
    f.instance = `${f.name}@${INSTANCE_PREFIX}${i}`;
  });
  const filterGraph = filters.map(filterExpr).join(",");
  const afValue = `${AF_LABEL}:lavfi=[${filterGraph}]`;
  const stages = filters
    .filter((f) => !f.placeholder)
    .map((f) => ({ stage: f.stage, expr: filterExpr(f) }));
  return { filterGraph, afValue, stages, filters, structureKey: structureKey(filters), effective };
}

function paramValue(value) {
  return typeof value === "number" ? fmt(value, 5) : String(value);
}

function filterExpr(f) {
  const args = f.params.map(([k, v]) => (k === null ? paramValue(v) : `${k}=${paramValue(v)}`)).join(":");
  return `${f.instance || f.name}=${args}`;
}

/** Identity of a graph minus its runtime-tunable values: equal keys ⇒ af-command can morph one into the other. */
function structureKey(filters) {
  return filters
    .map((f) => {
      const runtime = RUNTIME_PARAMS[f.name] || [];
      const fixed = f.params
        .filter(([k]) => !runtime.includes(k))
        .map(([k, v]) => `${k}=${paramValue(v)}`)
        .join(":");
      return `${f.instance}|${fixed}`;
    })
    .join(",");
}

/**
 * Runtime commands that turn the live graph `prev` into `next`, or null when the
 * structure differs and the chain must be rebuilt with `af add`.
 * Each command is the arg list for mpv's `af-command <label> <option> <value> <target>`.
 */
function diffLavfiChains(prev, next) {
  if (!prev?.afValue || !next?.afValue || prev.structureKey !== next.structureKey) return null;
  const commands = [];
  next.filters.forEach((f, i) => {
    const before = new Map(prev.filters[i].params.map(([k, v]) => [k, paramValue(v)]));
    for (const [k, v] of f.params) {
      const value = paramValue(v);
      if (before.get(k) !== value) {
        commands.push([AF_COMMAND_LABEL, k, value, f.instance]);
      }
    }
  });
  return commands;
}

module.exports = {
  AF_LABEL,
  AF_COMMAND_LABEL,
  RUNTIME_PARAMS,
  compileLavfiChain,
  diffLavfiChains,
};
