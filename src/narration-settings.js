"use strict";

const TARGET_LOUDNESS = -14;
const LIMITER_CEILING_DB = -0.3;
const DEFAULT_F0_HZ = 145;

// Denoise and the exciter are the costliest optional stages, so they stay off
// after analysis until the user opts in (the analysis still records whether it
// recommends them in settings.denoiser.enabled / settings.exciter.enabled).
const DEFAULT_CONTROLS = {
  eqAmount: 1,
  dynamicsAmount: 0.85,
  toneDb: 0,
  dryWet: 0.85,
  outputTrimDb: 0,
  loudness: false,
  denoise: true,
  // Denoise strength relative to the analysis' recommendation (Light 0.5 / Medium 1 / Strong 1.6).
  denoiseAmount: 1,
  exciter: false,
  // Off in IINA: ffmpeg has no late-reverb suppressor, so the stage never runs and
  // the voice score must not credit it. The room reading still drives the room EQ.
  dereverb: false,
  // Dynamics stage switches (on by default; switching one off also skips its DSP).
  gate: true,
  dynamicEq: true,
  deesser: true,
  compressor: true,
};

// Per-stage on/off switches shown in the popup's effects rack.
// No "dereverb" here: ffmpeg has no late-reverb suppressor, so the plugin never runs
// that stage. Its room reading still drives the room-aware EQ.
const STAGE_SWITCHES = ["denoise", "gate", "dynamicEq", "deesser", "compressor", "exciter", "loudness"];

const SPECTRUM_FREQS = Array.from({ length: 33 }, (_, i) => (
  Math.round(50 * (16000 / 50) ** (i / 32))
));

function normalizeControls(controls) {
  const legacyAmount = controls?.amount;
  const rawEq = controls?.eqAmount ?? legacyAmount ?? DEFAULT_CONTROLS.eqAmount;
  const rawDynamics = controls?.dynamicsAmount ?? legacyAmount ?? DEFAULT_CONTROLS.dynamicsAmount;
  return {
    eqAmount: Math.min(1, Math.max(0, Number(rawEq))),
    dynamicsAmount: Math.min(1, Math.max(0, Number(rawDynamics))),
    toneDb: Math.min(6, Math.max(-6, Number(controls?.toneDb ?? 0))),
    dryWet: Math.min(1, Math.max(0, Number(controls?.dryWet ?? DEFAULT_CONTROLS.dryWet))),
    outputTrimDb: Math.min(6, Math.max(-6, Number(controls?.outputTrimDb ?? 0))),
    loudness: Boolean(controls?.loudness),
    denoise: Boolean(controls?.denoise ?? DEFAULT_CONTROLS.denoise),
    exciter: Boolean(controls?.exciter ?? DEFAULT_CONTROLS.exciter),
    dereverb: Boolean(controls?.dereverb ?? DEFAULT_CONTROLS.dereverb),
    gate: Boolean(controls?.gate ?? DEFAULT_CONTROLS.gate),
    dynamicEq: Boolean(controls?.dynamicEq ?? DEFAULT_CONTROLS.dynamicEq),
    deesser: Boolean(controls?.deesser ?? DEFAULT_CONTROLS.deesser),
    compressor: Boolean(controls?.compressor ?? DEFAULT_CONTROLS.compressor),
    denoiseAmount: clampDenoiseAmount(controls?.denoiseAmount),
  };
}

function clampDenoiseAmount(value) {
  const num = Number(value ?? DEFAULT_CONTROLS.denoiseAmount);
  return Number.isFinite(num) ? Math.min(2, Math.max(0.25, num)) : DEFAULT_CONTROLS.denoiseAmount;
}

function normalizeProfile(profile) {
  return (profile === "warm" || profile === "crisp") ? profile : "broadcast";
}

function normalizeMode(mode) {
  return mode === "adaptive" ? "adaptive" : "locked";
}

// Industry-standard ITU-T P.50 / Byrne et al. LTASS baseline with broadcast studio polish.
const SPEECH_TARGET_ANCHORS = [
  [50, -34],
  [80, -24],
  [120, -14],
  [180, -6.5],
  [300, -1.5],
  [500, -2.5],
  [800, -4],
  [1200, -5.5],
  [2000, -7],
  [3200, -9],
  [5000, -13.5],
  [8000, -19.5],
  [12000, -26],
  [16000, -33],
];

// Subtle tonal offsets for selectable industry-standard voice profiles.
const PROFILE_OFFSETS = {
  broadcast: [],
  warm: [
    [120, 1.5],
    [220, 1.2],
    [500, 0.3],
    [2500, -1.0],
    [5000, -1.2],
    [10000, -0.5],
  ],
  crisp: [
    [140, -1.0],
    [350, -1.2],
    [1000, 0],
    [2800, 1.4],
    [5500, 1.5],
    [10000, 1.2],
  ],
};

const EQ_BAND_SPECS = [
  { id: "low", label: "Low / mud", type: "peaking", minHz: 110, maxHz: 240, maxCut: 4.5, maxBoost: 3.5, minCutScore: 2.2, boostQ: 0.9, loudnessWeight: 0.22 },
  { id: "lowMid", label: "Low-mid", type: "peaking", minHz: 250, maxHz: 600, maxCut: 4.5, maxBoost: 1.2, minBoostScore: 3.0, boostQ: 0.95, loudnessWeight: 0.30 },
  { id: "mid", label: "Mid / nasal", type: "peaking", minHz: 600, maxHz: 1600, maxCut: 3.5, maxBoost: 0, boostQ: 1.0, loudnessWeight: 0.25 },
  { id: "presence", label: "Presence", type: "peaking", minHz: 1600, maxHz: 3800, maxCut: 3.2, maxBoost: 3.5, minCutScore: 2.2, boostQ: 1.05, loudnessWeight: 0.15 },
  { id: "brilliance", label: "Brilliance", type: "peaking", minHz: 3800, maxHz: 7500, maxCut: 2.5, maxBoost: 3, minCutScore: 3.2, boostQ: 1.15, loudnessWeight: 0.06 },
  { id: "air", label: "Air shelf", type: "highshelf", minHz: 7500, maxHz: 13000, fixedHz: 8500, maxCut: 1.5, maxBoost: 3, boostQ: 0.707, loudnessWeight: 0.02 },
];

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function percentile(values, fraction) {
  const finite = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (finite.length === 0) return Number.NaN;
  const position = clamp(fraction, 0, 1) * (finite.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const mix = position - lower;
  return finite[lower] * (1 - mix) + finite[upper] * mix;
}

function round(value, digits = 1) {
  const scale = 10 ** digits;
  const rounded = Math.round(value * scale) / scale;
  return rounded === 0 ? 0 : rounded;
}

function interpolateAnchors(anchors, frequency) {
  if (!anchors || anchors.length === 0) return 0;
  if (frequency <= anchors[0][0]) return anchors[0][1];
  for (let index = 1; index < anchors.length; index += 1) {
    const [rightFrequency, rightDb] = anchors[index];
    const [leftFrequency, leftDb] = anchors[index - 1];
    if (frequency <= rightFrequency) {
      const ratio = Math.log(frequency / leftFrequency) / Math.log(rightFrequency / leftFrequency);
      return leftDb + ratio * (rightDb - leftDb);
    }
  }
  return anchors.at(-1)[1];
}

function speechTargetAt(frequency, fundamentalHz = DEFAULT_F0_HZ, profile = "broadcast") {
  // Warp low-frequency contour (< 420 Hz) smoothly to match the speaker's F0 pitch.
  const f0 = clamp(Number(fundamentalHz) || DEFAULT_F0_HZ, 95, 240);
  let lookupFreq = frequency;
  if (frequency < 420) {
    const blend = clamp((420 - frequency) / 240, 0, 1);
    const ratio = (DEFAULT_F0_HZ / f0) ** blend;
    lookupFreq = frequency * ratio;
  }
  const base = interpolateAnchors(SPEECH_TARGET_ANCHORS, lookupFreq);
  const offsets = PROFILE_OFFSETS[profile] || PROFILE_OFFSETS.broadcast;
  return base + interpolateAnchors(offsets, frequency);
}

function smooth(values, radius) {
  return values.map((_, index) => {
    let sum = 0;
    let count = 0;
    for (let offset = -radius; offset <= radius; offset += 1) {
      const sample = values[index + offset];
      if (Number.isFinite(sample)) {
        sum += sample;
        count += 1;
      }
    }
    return count > 0 ? sum / count : Number.NaN;
  });
}

function indicesInRange(frequencies, minimum, maximum) {
  const indices = [];
  frequencies.forEach((frequency, index) => {
    if (frequency >= minimum && frequency <= maximum) indices.push(index);
  });
  return indices;
}

function extremeIndex(values, indices, direction) {
  let selected = -1;
  for (const index of indices) {
    if (!Number.isFinite(values[index])) continue;
    if (selected === -1 || (direction === "min" ? values[index] < values[selected] : values[index] > values[selected])) {
      selected = index;
    }
  }
  return selected;
}

function disabledBand(spec) {
  return {
    id: spec.id,
    label: spec.label,
    type: spec.type,
    enabled: false,
    frequency: spec.fixedHz || Math.round(Math.sqrt(spec.minHz * spec.maxHz)),
    gain: 0,
    q: spec.type === "highshelf" ? 0.707 : 1,
  };
}

// 0 for a dry or treated room; 0.4-1 when dereverb switches on, rising with the
// room's decay. A bare room piles its echo into the low-mids, so there the
// "excess" over the speech target is mostly room, not voice, and can be cut
// deeper and wider than a clean voice should be.
const ROOM_MID_MIN_DIP_DB = 5;
const ROOM_MID_MAX_BOOST_DB = 3.5;

function roomEqWeight(metrics) {
  const dereverb = makeDereverb(metrics);
  if (!dereverb.enabled) return 0;
  const decay = Number(metrics.reverb.decaySeconds);
  return round(0.4 + 0.6 * clamp((decay - 0.3) / (DEREVERB_FULL_DECAY - 0.3), 0, 1), 2);
}

function fitParametricBands(metrics, highpass, profile = "broadcast") {
  const room = roomEqWeight(metrics);
  const frequencies = metrics.bandFrequencies;
  const measured = metrics.bandMedianDb;
  const f0 = clamp(Number(metrics.fundamentalHz) || DEFAULT_F0_HZ, 95, 240);
  const normalizationIndices = indicesInRange(frequencies, 200, 4000)
    .filter((index) => Number.isFinite(measured[index]) && measured[index] > -95);
  const offset = percentile(
    normalizationIndices.map((index) => measured[index] - speechTargetAt(frequencies[index], f0, profile)),
    0.5,
  );

  if (!Number.isFinite(offset)) {
    throw new Error("The narration spectrum did not contain enough measurable speech.");
  }

  const residual = frequencies.map((frequency, index) => (
    Number.isFinite(measured[index]) ? measured[index] - speechTargetAt(frequency, f0, profile) - offset : Number.NaN
  ));
  const smoothedResidual = smooth(residual, 1);
  const broadResidual = smooth(residual, 4);
  const prominence = residual.map((value, index) => (
    Number.isFinite(value) && Number.isFinite(broadResidual[index]) ? value - broadResidual[index] : Number.NaN
  ));

  const eqBands = EQ_BAND_SPECS.map((spec) => {
    if (spec.type === "highshelf") {
      const shelfIndices = indicesInRange(frequencies, spec.minHz, spec.maxHz)
        .filter((index) => Number.isFinite(smoothedResidual[index]));
      if (shelfIndices.length === 0) return disabledBand(spec);
      const medianResidual = percentile(shelfIndices.map((index) => smoothedResidual[index]), 0.5);
      if (!Number.isFinite(medianResidual)) return disabledBand(spec);

      if (medianResidual < -1.0) {
        const gain = clamp((-medianResidual - 0.5) * 0.55, 0, spec.maxBoost);
        if (gain >= 0.6) {
          return {
            id: spec.id,
            label: spec.label,
            type: "highshelf",
            enabled: true,
            frequency: spec.fixedHz,
            gain: round(gain),
            q: 0.707,
          };
        }
      } else if (medianResidual > 4.5) {
        // Only cut air shelf when genuinely shrill/hissy; preserve natural openness on crisp mics.
        const cut = clamp((medianResidual - 3.5) * 0.4, 0, Math.min(1.5, spec.maxCut));
        if (cut >= 0.6) {
          return {
            id: spec.id,
            label: spec.label,
            type: "highshelf",
            enabled: true,
            frequency: spec.fixedHz,
            gain: -round(cut),
            q: 0.707,
          };
        }
      }
      return disabledBand(spec);
    }

    const cutIndices = indicesInRange(frequencies, spec.minHz, spec.maxHz);
    const boostMinHz = spec.id === "low" && highpass?.enabled
      ? Math.max(spec.minHz, highpass.frequency + 25)
      : spec.minHz;
    const boostIndices = indicesInRange(frequencies, boostMinHz, spec.maxHz);

    // Evaluate cut candidate: require the band to actually exceed the target (prevents hollowing out dips).
    const peakIdx = extremeIndex(
      residual.map((val, idx) => {
        if (!Number.isFinite(val)) return Number.NaN;
        const smoothVal = smoothedResidual[idx];
        if (!Number.isFinite(smoothVal) || smoothVal <= 0.8) return Number.NaN;
        const local = Number.isFinite(prominence[idx]) ? Math.max(0, prominence[idx]) : 0;
        const broad = smoothVal * 0.75;
        return Math.min(smoothVal * 1.15, Math.max(local, broad));
      }),
      cutIndices,
      "max",
    );
    let cutScore = 0;
    let cutSharpness = 0;
    if (peakIdx !== -1) {
      const smoothVal = smoothedResidual[peakIdx];
      const local = Number.isFinite(prominence[peakIdx]) ? Math.max(0, prominence[peakIdx]) : 0;
      // Broad excess normally counts at 75% (it may be the voice's own warmth);
      // in an echoey low end it is mostly room, so it counts in full.
      const roomBroad = room > 0 && (spec.id === "low" || spec.id === "lowMid");
      const broad = smoothVal * (roomBroad ? 0.75 + 0.2 * room : 0.75);
      cutScore = Math.min(smoothVal * 1.15, Math.max(local, broad));
      cutSharpness = local;
    }

    // Evaluate boost candidate: deepest smooth deficiency in band.
    const dipIdx = extremeIndex(smoothedResidual, boostIndices, "min");
    let boostScore = dipIdx !== -1 && Number.isFinite(smoothedResidual[dipIdx])
      ? Math.max(0, -smoothedResidual[dipIdx])
      : 0;
    // In an echoey room, lift presence a little so the direct voice reads over the echo.
    const roomPresence = room > 0 && (spec.id === "presence" || spec.id === "brilliance");
    if (roomPresence && dipIdx !== -1) boostScore += 1.5 * room;
    const roomBody = room > 0 && (spec.id === "low" || spec.id === "lowMid");

    // Asymmetric Q: cut narrow (1.25–2.2), boost wide (0.9–1.15).
    // Respect per-band deadzones so studio chest warmth, mid scoops, and crisp highs aren't undone.
    const minCutScore = spec.minCutScore ?? 1.4;
    const minBoostScore = spec.minBoostScore ?? 1.2;
    if (cutScore >= boostScore && cutScore > minCutScore && peakIdx !== -1) {
      const depth = roomBody ? 0.75 + 0.15 * room : 0.75;
      const maxCut = roomBody ? spec.maxCut + 2 * room : spec.maxCut;
      const gain = clamp((cutScore - (minCutScore - 1.05)) * depth, 0, maxCut);
      if (gain >= 0.7) {
        const narrowQ = clamp(1.25 + cutSharpness * 0.14, 1.25, 2.2);
        // Room build-up is broad, so widen the cut towards Q 1.2 as the room gets worse
        // (any wider and its skirt digs into the room's 800 Hz-1 kHz hole: thin).
        const q = roomBody ? narrowQ + (1.2 - narrowQ) * room : narrowQ;
        return {
          id: spec.id,
          label: spec.label,
          type: "peaking",
          enabled: true,
          frequency: Math.round(frequencies[peakIdx]),
          gain: -round(gain),
          q: round(q, 2),
        };
      }
    } else if (spec.maxBoost > 0 && boostScore > minBoostScore && dipIdx !== -1) {
      const gain = clamp((boostScore - (minBoostScore - 0.9)) * 0.62, 0, spec.maxBoost);
      if (gain >= 0.7) {
        return {
          id: spec.id,
          label: spec.label,
          type: "peaking",
          enabled: true,
          frequency: Math.round(frequencies[dipIdx]),
          gain: round(gain),
          q: spec.boostQ || 0.95,
        };
      }
    } else if (spec.id === "mid" && room > 0 && boostScore > ROOM_MID_MIN_DIP_DB && dipIdx !== -1) {
      // The mid band never boosts a clean voice (that sounds nasal). A bare room,
      // though, scoops a broad hole around 1 kHz under its low-mid build-up: the
      // "hollow, boxy" sound. Fill only a deep, broad hole, gently and wide.
      const gain = clamp((boostScore - ROOM_MID_MIN_DIP_DB + 1) * 0.4, 0, ROOM_MID_MAX_BOOST_DB * room);
      if (gain >= 0.7) {
        return {
          id: spec.id,
          label: spec.label,
          type: "peaking",
          enabled: true,
          frequency: Math.round(frequencies[dipIdx]),
          gain: round(gain),
          q: 0.9,
        };
      }
    }

    return disabledBand(spec);
  });

  // Protect speaker fundamental (F0) from excessive static low-band cuts that thin out rich voices.
  const lowBand = eqBands.find((b) => b.id === "low");
  if (lowBand?.enabled && lowBand.gain < 0 && Math.abs(lowBand.frequency - f0) / f0 < 0.22) {
    lowBand.gain = Math.max(lowBand.gain, -2.0 - 1 * room);
  }

  // Sibilance-aware guard: never pile brilliance/air/exciter onto an already sibilant voice,
  // while ignoring quiet unvoiced consonants on genuinely muffled recordings (highP75 << speech).
  const sibP90 = metrics.sibilance?.ratioP90Db;
  const sibHighRelDb = Number.isFinite(metrics.sibilance?.highP75Db) && Number.isFinite(metrics.rms?.p50)
    ? metrics.sibilance.highP75Db - metrics.rms.p50
    : Number.NaN;
  const sibilantRecording = Number.isFinite(sibP90) && sibP90 > -20
    && (!Number.isFinite(sibHighRelDb) || sibHighRelDb > -30);
  if (sibilantRecording) {
    const brilliance = eqBands.find((b) => b.id === "brilliance");
    if (brilliance?.enabled && brilliance.gain > 0) {
      brilliance.enabled = false;
      brilliance.gain = 0;
    }
    const air = eqBands.find((b) => b.id === "air");
    if (air?.enabled && air.gain > 1.5) {
      air.gain = 1.5;
    }
  }

  // Prevent adjacent high-band boosts (presence + brilliance + air) from stacking past +5.0 dB combined.
  const highBandIds = new Set(["presence", "brilliance", "air"]);
  const highBoostBands = eqBands.filter((b) => highBandIds.has(b.id) && b.enabled && b.gain > 0);
  if (highBoostBands.length > 1) {
    const checkFreqs = [2000, 2800, 4000, 5500, 7000, 9000, 12000];
    const stages = highBoostBands.map((b) => biquadCoeffs(b.type, b.frequency, b.q || 1, b.gain, 48000));
    let maxCombinedDb = 0;
    for (const f of checkFreqs) {
      let sum = 0;
      for (const s of stages) sum += biquadMagDb(s, f, 48000);
      if (sum > maxCombinedDb) maxCombinedDb = sum;
    }
    const maxAllowedHighDb = sibilantRecording ? 3.5 : 5.0;
    if (maxCombinedDb > maxAllowedHighDb) {
      const scale = maxAllowedHighDb / maxCombinedDb;
      for (const band of highBoostBands) {
        band.gain = round(band.gain * scale);
        if (band.gain < 0.5) {
          band.enabled = false;
          band.gain = 0;
        }
      }
    }
  }

  // Prevent adjacent high-band cuts (presence + brilliance + air) from stacking past -3.5 dB combined,
  // which otherwise makes bright modern mics sound dull or closed in.
  const highCutBands = eqBands.filter((b) => highBandIds.has(b.id) && b.enabled && b.gain < 0);
  if (highCutBands.length > 1) {
    const checkFreqs = [2000, 2800, 4000, 5500, 7000, 9000, 12000];
    const stages = highCutBands.map((b) => biquadCoeffs(b.type, b.frequency, b.q || 1, b.gain, 48000));
    let maxCombinedCutDb = 0;
    for (const f of checkFreqs) {
      let sum = 0;
      for (const s of stages) sum += biquadMagDb(s, f, 48000);
      if (-sum > maxCombinedCutDb) maxCombinedCutDb = -sum;
    }
    const maxAllowedCutDb = 2.2;
    if (maxCombinedCutDb > maxAllowedCutDb) {
      const scale = maxAllowedCutDb / maxCombinedCutDb;
      for (const band of highCutBands) {
        band.gain = round(band.gain * scale);
        if (Math.abs(band.gain) < 0.5) {
          band.enabled = false;
          band.gain = 0;
        }
      }
    }
  }

  // Synthesize subtle upper harmonics ONLY when high end is genuinely dull and NOT already sibilant.
  const airIndices = indicesInRange(frequencies, 6000, 12000)
    .filter((index) => Number.isFinite(smoothedResidual[index]));
  const airDeficiency = airIndices.length > 0
    ? percentile(airIndices.map((index) => smoothedResidual[index]), 0.5)
    : 0;

  let exciter = { enabled: false, mix: 0 };
  if (!sibilantRecording && Number.isFinite(airDeficiency) && airDeficiency < -1.5) {
    const mix = clamp((-airDeficiency - 1.2) * 0.02, 0, 0.12);
    if (mix >= 0.03) {
      exciter = { enabled: true, mix: round(mix, 2) };
    }
  }

  // Sample smoothed spectral residual onto 33 log-spaced anchors against the neutral
  // broadcast reference so the Before curve never shifts when switching target profiles.
  let beforeSmoothed = smoothedResidual;
  if (profile !== "broadcast") {
    const baseOffset = percentile(
      normalizationIndices.map((index) => measured[index] - speechTargetAt(frequencies[index], f0, "broadcast")),
      0.5,
    );
    if (Number.isFinite(baseOffset)) {
      const baseResidual = frequencies.map((frequency, index) => (
        Number.isFinite(measured[index]) ? measured[index] - speechTargetAt(frequency, f0, "broadcast") - baseOffset : Number.NaN
      ));
      beforeSmoothed = smooth(baseResidual, 1);
    }
  }
  const validPairs = [];
  for (let i = 0; i < frequencies.length; i += 1) {
    if (Number.isFinite(frequencies[i]) && Number.isFinite(beforeSmoothed[i])) {
      validPairs.push([frequencies[i], clamp(beforeSmoothed[i], -12, 12)]);
    }
  }
  const beforeSpectrumDb = validPairs.length >= 2
    ? SPECTRUM_FREQS.map((f) => round(interpolateAnchors(validPairs, f), 1))
    : SPECTRUM_FREQS.map(() => 0);

  return { eqBands, exciter, beforeSpectrumDb };
}

function makeHighPass(metrics) {
  if (!Number.isFinite(metrics.rumbleRatioDb) || metrics.rumbleRatioDb <= -26) {
    return { enabled: false, frequency: 50, q: 0.707 };
  }

  const f0 = clamp(Number(metrics.fundamentalHz) || DEFAULT_F0_HZ, 95, 240);
  const maxSafeCutoff = clamp(Math.round(f0 * 0.78), 65, 110);
  return {
    enabled: true,
    frequency: Math.round(clamp(58 + (metrics.rumbleRatioDb + 26) * 1.8, 55, maxSafeCutoff)),
    q: 0.707,
  };
}

function makeExpander(metrics) {
  const noiseFloorDb = metrics.noiseFloorDb;
  const speechP50 = metrics.rms?.p50;
  const snrDb = Number.isFinite(speechP50) && Number.isFinite(noiseFloorDb)
    ? speechP50 - noiseFloorDb
    : 0;
  // Only gate genuinely audible room noise (> -48 dBFS) so clean studio recordings stay transparent.
  const enabled = Number.isFinite(noiseFloorDb) && noiseFloorDb > -48 && noiseFloorDb < -28 && snrDb >= 10;

  if (!enabled) {
    return {
      enabled: false,
      threshold: -50,
      ratio: 1.8,
      maxAttenuation: 0,
      attack: 0.003,
      hold: 0.06,
      release: 0.18,
    };
  }

  return {
    enabled: true,
    threshold: round(clamp(noiseFloorDb + 3.5, -56, -26)),
    ratio: 1.9,
    maxAttenuation: round(clamp((noiseFloorDb + 54) * 0.42, 3, 8)),
    attack: 0.003,
    hold: 0.06,
    release: 0.18,
  };
}

function makeStereoFix(metrics) {
  const stereo = metrics.stereo;
  if (!stereo) return { enabled: false, mode: "stereo", reason: "none" };
  const balance = Number(stereo.lrBalanceDb);
  const correlation = Number(stereo.phaseCorrelation);

  if (Number.isFinite(balance) && Math.abs(balance) >= 6) {
    if (balance >= 18) return { enabled: true, mode: "left-only", reason: "left-only", lrBalanceDb: round(balance) };
    if (balance <= -18) return { enabled: true, mode: "right-only", reason: "right-only", lrBalanceDb: round(balance) };
    return { enabled: true, mode: "mono", reason: "panned", lrBalanceDb: round(balance) };
  }
  if (Number.isFinite(correlation) && correlation < -0.35) {
    return { enabled: true, mode: "invert-right-mono", reason: "phase-inverted", phaseCorrelation: round(correlation, 2) };
  }
  return { enabled: false, mode: "stereo", reason: "none" };
}

function makeDenoiser(metrics) {
  const noiseFloorDb = metrics.noiseFloorDb;
  const speechP50 = metrics.rms?.p50;
  const snrDb = Number.isFinite(speechP50) && Number.isFinite(noiseFloorDb)
    ? speechP50 - noiseFloorDb
    : 0;
  // Require genuinely audible noise (> -48 dBFS) so clean studio mics stay untouched,
  // while still rescuing heavily noisy recordings (down to ~6 dB SNR / -22 dBFS floor).
  const enabled = Number.isFinite(noiseFloorDb) && noiseFloorDb > -48 && noiseFloorDb < -22 && snrDb >= 6;
  if (!enabled) {
    return { enabled: false, maxReductionDb: 0, overSubtraction: 1.15 };
  }
  return {
    enabled: true,
    maxReductionDb: round(clamp((noiseFloorDb + 50) * 0.35, 3, 6.5)),
    overSubtraction: 1.15,
  };
}

// Late-reverb suppression for bare, echoey rooms. metrics.reverb.decaySeconds is
// the room's decay time read from the fast end of speech offsets (dry speech
// ~0.1 s, treated rooms < 0.3 s). The worklet's model wants the true T60, which
// that reading underestimates by ~15%.
const DEREVERB_MIN_DECAY = 0.35;
const DEREVERB_FULL_DECAY = 0.6;
const DEREVERB_MIN_OFFSETS = 3;
// A 4 s analysis holds too few phrase endings to tell a room from a voice that
// simply fades its word endings (dry speech read as "roomy" in 14-28% of 4 s
// windows, never in 8 s ones). Refine and Adaptive pool enough speech.
const DEREVERB_MIN_ACTIVE_SECONDS = 6;
const DISABLED_DEREVERB = Object.freeze({ enabled: false, decaySeconds: 0, maxReductionDb: 0, amount: 0 });

// After a short analysis: the room reading leans echoey but there was too little
// speech to be sure. Worth a second, longer listen before deciding.
function roomCheckNeeded(metrics, settings) {
  if (!metrics || settings?.dereverb?.enabled) return false;
  const decay = Number(metrics.reverb?.decaySeconds);
  return Number.isFinite(decay) && decay >= DEREVERB_MIN_DECAY && Number(metrics.reverb?.offsets) >= 1;
}

// After the room check: its own reading has to show the echo. Pooling it with the
// short pass lets two stray tails there (a sound effect or music fading out)
// outvote a dry longer listen, which then strips body from a dry voice.
function roomCheckConfirmsEcho(checkMetrics) {
  const decay = Number(checkMetrics?.reverb?.decaySeconds);
  return Number.isFinite(decay) && decay >= DEREVERB_MIN_DECAY
    && Number(checkMetrics.reverb.offsets) >= DEREVERB_MIN_OFFSETS;
}

function makeDereverb(metrics) {
  const reverb = metrics.reverb;
  const decay = Number(reverb?.decaySeconds);
  if (!reverb || !Number.isFinite(decay) || decay < DEREVERB_MIN_DECAY
    || !(Number(reverb.offsets) >= DEREVERB_MIN_OFFSETS)
    || !(Number(metrics.activeSeconds) >= DEREVERB_MIN_ACTIVE_SECONDS)) {
    return { ...DISABLED_DEREVERB };
  }
  const strength = clamp((decay - 0.3) / (DEREVERB_FULL_DECAY - 0.3), 0, 1);
  return {
    enabled: true,
    decaySeconds: round(clamp(decay * 1.15, 0.3, 1.2), 2),
    maxReductionDb: round(8 + 7 * strength),
    amount: round(0.8 + 0.2 * strength, 2),
  };
}

function makeDynamicEq(metrics) {
  const dyn = metrics.dynamicEq || {};
  const buildBand = (bandMetrics, minHz, maxHz, defaultHz, q, ratioMinDb, minVarDb, threshOffsetDb, maxCapDb) => {
    const m = bandMetrics || {};
    const p90 = m.ratioP90Db;
    const med = m.ratioMedianDb;
    const variation = Number.isFinite(p90) && Number.isFinite(med) ? p90 - med : 0;
    const enabled = Number.isFinite(p90) && p90 > ratioMinDb && variation > minVarDb;
    const rawCenter = Number.isFinite(m.centerHz) ? m.centerHz : defaultHz;
    const rawThreshold = Number.isFinite(m.levelP75Db) ? m.levelP75Db + threshOffsetDb : -26;
    return {
      enabled,
      frequency: Math.round(clamp(rawCenter, minHz, maxHz)),
      q,
      threshold: round(clamp(rawThreshold, -46, -14)),
      maxReduction: enabled ? round(clamp(1.5 + (variation - minVarDb) * 0.4, 1.5, maxCapDb)) : 0,
      ratio: 2.5,
    };
  };

  return {
    // Only engage on true proximity boom spikes or genuinely piercing upper-mid shouts,
    // never on normal articulate consonants.
    mud: buildBand(dyn.mud, 140, 320, 220, 1.3, -2.5, 5.0, 3.0, 3.0),
    harsh: buildBand(dyn.harsh, 2200, 3800, 2900, 1.6, -5.5, 6.5, 3.5, 3.0),
  };
}

const HUM_MAINS = [50, 60];
const HUM_ORDERS = [1, 2, 3];
const HUM_NOTCH_Q = 8;
const MAX_HUM_NOTCHES = HUM_ORDERS.length;
const DISABLED_HUM_NOTCH = Object.freeze({ enabled: false, frequency: 60, gain: 0, q: HUM_NOTCH_Q, notches: [] });

function isMainsHarmonic(frequency) {
  return HUM_MAINS.some((mains) => HUM_ORDERS.some((order) => mains * order === frequency));
}

// The individual notches of a hum filter. Settings saved before harmonic
// support carry a single top-level notch and no `notches` list.
function humNotchList(humNotch) {
  if (!humNotch) return [];
  if (Array.isArray(humNotch.notches)) return humNotch.notches;
  return humNotch.enabled
    ? [{ enabled: true, frequency: humNotch.frequency, gain: humNotch.gain, q: humNotch.q || HUM_NOTCH_Q }]
    : [];
}

// Top-level fields mirror the deepest active notch so older readers (labels,
// penalties) keep working; `notches` holds every harmonic being cut.
function buildHumNotch(notches) {
  const active = notches.filter((notch) => notch.enabled);
  if (active.length === 0) return { ...DISABLED_HUM_NOTCH, notches: [] };
  const deepest = active.reduce((a, b) => (b.gain < a.gain ? b : a));
  return { enabled: true, frequency: deepest.frequency, gain: deepest.gain, q: HUM_NOTCH_Q, notches: active };
}

function makeHumNotch(metrics) {
  const hum = metrics.hum;
  if (!hum || !HUM_MAINS.includes(hum.frequency)) return buildHumNotch([]);
  const harmonics = Array.isArray(hum.harmonics)
    ? hum.harmonics
    : [{ order: 1, frequency: hum.frequency, prominenceDb: hum.prominenceDb }];
  const notches = harmonics
    .filter((h) => isMainsHarmonic(h.frequency) && Number.isFinite(h.prominenceDb) && h.prominenceDb > 9)
    .sort((a, b) => a.frequency - b.frequency)
    .slice(0, MAX_HUM_NOTCHES)
    .map((h) => ({
      enabled: true,
      frequency: h.frequency,
      gain: -round(clamp((h.prominenceDb - 6) * 0.7, 3, 12)),
      q: HUM_NOTCH_Q,
    }));
  return buildHumNotch(notches);
}

function makeDeesser(metrics) {
  const sibilance = metrics.sibilance || {};
  const ratioP90 = sibilance.ratioP90Db;
  const ratioMedian = sibilance.ratioMedianDb;
  const variation = Number.isFinite(ratioP90) && Number.isFinite(ratioMedian)
    ? ratioP90 - ratioMedian
    : 0;
  const highRelDb = Number.isFinite(sibilance.highP75Db) && Number.isFinite(metrics.rms?.p50)
    ? sibilance.highP75Db - metrics.rms.p50
    : Number.NaN;
  // Require genuine, audible sibilant energy relative to speech (not quiet unvoiced consonants).
  const audibleHigh = !Number.isFinite(highRelDb) || highRelDb > -22.5;
  const enabled = Number.isFinite(ratioP90) && ratioP90 > -18.5 && variation > 3.2 && audibleHigh;
  const rawCenter = Number.isFinite(sibilance.centerHz) ? sibilance.centerHz : 6500;
  const rawThreshold = Number.isFinite(sibilance.highP75Db) ? sibilance.highP75Db + 3.0 : -32;

  return {
    enabled,
    frequency: Math.round(clamp(rawCenter, 5000, 9500)),
    threshold: round(clamp(rawThreshold, -48, -20)),
    maxReduction: enabled ? round(clamp(2.0 + (variation - 3.0) * 0.35, 2.0, 5.5)) : 0,
    ratio: 3.2,
  };
}

function effectiveDynamicRange(rms) {
  if (!rms || !Number.isFinite(rms.p90) || !Number.isFinite(rms.p10)) return 0;
  const fullRange = Math.max(0, rms.p90 - rms.p10);
  if (!Number.isFinite(rms.p50)) return fullRange;
  // Weight upper-half speech dynamics so soft trailing syllables (low p10) don't make
  // an already-mastered studio voice look wildly uncompressed.
  const upperSpread = Math.max(0, rms.p90 - rms.p50);
  return Math.min(fullRange, upperSpread * 1.9 + 2.5);
}

function makeCompressor(metrics) {
  const rms = metrics.rms || {};
  const range = effectiveDynamicRange(rms);
  const enabled = Number.isFinite(range) && range > 7.5 && Number.isFinite(rms.p50);
  const levelerEnabled = Number.isFinite(range) && range > 11.5 && Number.isFinite(rms.p50);
  const noiseFloorDb = Number.isFinite(metrics.noiseFloorDb) ? metrics.noiseFloorDb : -55;
  const levelerGateDb = round(clamp(Math.max(noiseFloorDb + 8, (rms.p50 || -24) - 18), -52, -26));

  if (!enabled) {
    return {
      enabled: false,
      threshold: 0,
      knee: 0,
      ratio: 1,
      attack: 0.018,
      release: 0.16,
      levelerEnabled: false,
      levelerTargetDb: -22,
      levelerGateDb,
      levelerMaxBoostDb: 0,
      levelerMaxCutDb: 0,
    };
  }

  return {
    enabled: true,
    threshold: round(clamp(rms.p50 + 0.5, -45, -10)),
    knee: 6,
    ratio: round(clamp(1.4 + (range - 7.5) * 0.11, 1.4, 2.8), 2),
    // 18 ms attack preserves consonant transients ("t", "k", "p") for crisp intelligibility.
    attack: 0.018,
    release: round(clamp(0.11 + range * 0.004, 0.12, 0.22), 3),
    levelerEnabled,
    // Target active speech average (above p50) so the leveler doesn't pull mastered voices down.
    levelerTargetDb: round(clamp(rms.p50 + 2.0, -36, -12)),
    levelerGateDb,
    levelerMaxBoostDb: levelerEnabled ? round(clamp((range - 9.5) * 0.35, 2, 4)) : 0,
    levelerMaxCutDb: levelerEnabled ? round(clamp((range - 9.5) * 0.35, 2, 4)) : 0,
  };
}

function normalizeEqBands(settings) {
  if (Array.isArray(settings?.eqBands) && settings.eqBands.length === EQ_BAND_SPECS.length) {
    return settings.eqBands;
  }
  // Migrate legacy v1/v2 presets seamlessly.
  return EQ_BAND_SPECS.map((spec) => {
    if (spec.id === "low" && settings?.warmth?.enabled) {
      return { ...disabledBand(spec), ...settings.warmth, id: spec.id, label: spec.label, type: "peaking" };
    }
    if (spec.id === "lowMid" && settings?.resonance?.enabled) {
      return { ...disabledBand(spec), ...settings.resonance, id: spec.id, label: spec.label, type: "peaking" };
    }
    if (spec.id === "presence" && settings?.presence?.enabled) {
      return { ...disabledBand(spec), ...settings.presence, id: spec.id, label: spec.label, type: "peaking" };
    }
    if (spec.id === "air" && settings?.air?.enabled) {
      return { ...disabledBand(spec), ...settings.air, id: spec.id, label: spec.label, type: "highshelf", q: 0.707 };
    }
    return disabledBand(spec);
  });
}

function computeOutputGain(metrics, eqBands, compressor) {
  // Estimate net broadband loudness shift from EQ so cuts are automatically compensated.
  let eqLoudnessShiftDb = 0;
  let lowMidBoostHeadroom = 0;
  for (let i = 0; i < eqBands.length; i += 1) {
    const band = eqBands[i];
    const spec = EQ_BAND_SPECS[i];
    if (!band.enabled) continue;
    eqLoudnessShiftDb += band.gain * (spec?.loudnessWeight ?? 0.1);
    // Only low/lowMid/mid boosts meaningfully raise broadband sample peaks;
    // high-frequency boosts sit 15–30 dB below vocal fundamentals.
    if (band.gain > 0 && (band.id === "low" || band.id === "lowMid" || band.id === "mid")) {
      lowMidBoostHeadroom = Math.max(lowMidBoostHeadroom, band.gain * 0.5);
    }
  }

  // Compensate for vocal compressor gain reduction so compressed speech stays at full
  // broadcast loudness and pushes cleanly toward the -0.3 dBTP limiter ceiling.
  let compLoudnessReductionDb = 0;
  let compPeakReductionDb = 0;
  if (compressor?.enabled && compressor.ratio > 1.05 && Number.isFinite(metrics.rms?.p50) && Number.isFinite(metrics.rms?.p90)) {
    const slope = 1 - 1 / compressor.ratio;
    const avgSpeechDb = 0.5 * (metrics.rms.p50 + metrics.rms.p90) + 1.2;
    const avgExcess = Math.max(0, avgSpeechDb - compressor.threshold);
    compLoudnessReductionDb = clamp(avgExcess * slope, 0, 5.5);

    const peakSpeechDb = metrics.rms.p90 + 2.5;
    const peakExcess = Math.max(0, peakSpeechDb - compressor.threshold);
    compPeakReductionDb = clamp(peakExcess * slope, 0, 6.5);
  }

  const estimatedPostChainLoudness = metrics.integratedLoudness + eqLoudnessShiftDb - compLoudnessReductionDb;
  const requestedGain = clamp(TARGET_LOUDNESS - estimatedPostChainLoudness, -18, 15);
  const peakDb = Number.isFinite(metrics.peakDb) ? metrics.peakDb : -12;
  // With the 3 ms lookahead true-peak limiter at -0.3 dBTP, allow up to 3.5 dB of
  // transparent transient limiting on normal inputs while strictly attenuating >0 dBFS inputs.
  const limiterAllowance = peakDb > 0 ? 0 : 3.5;
  const peakSafeGain = (LIMITER_CEILING_DB + limiterAllowance) - (peakDb + lowMidBoostHeadroom - compPeakReductionDb);
  const outputGain = Math.min(requestedGain, peakSafeGain);
  return {
    gain: Math.floor(outputGain * 10) / 10,
    peakDb,
    eqLoudnessShiftDb,
    compLoudnessReductionDb,
  };
}

function createNarrationSettings(metrics, options = {}) {
  if (!metrics || metrics.activeSeconds < 2.2 || !Number.isFinite(metrics.integratedLoudness)) {
    throw new Error("Not enough narration was detected. Play at least 4 seconds of audible speech and try again.");
  }

  const profile = PROFILE_OFFSETS[options?.profile] ? options.profile : "broadcast";
  const stereoFix = makeStereoFix(metrics);
  const highpass = makeHighPass(metrics);
  const humNotch = makeHumNotch(metrics);
  const denoiser = makeDenoiser(metrics);
  const dereverb = makeDereverb(metrics);
  const expander = makeExpander(metrics);
  const { eqBands, exciter, beforeSpectrumDb } = fitParametricBands(metrics, highpass, profile);
  const dynamicEq = makeDynamicEq(metrics);
  const deesser = makeDeesser(metrics);
  const compressor = makeCompressor(metrics);

  const outputCalc = computeOutputGain(metrics, eqBands, compressor);
  const dynamicRange = effectiveDynamicRange(metrics.rms);
  const snrDb = Number.isFinite(metrics.rms?.p50) && Number.isFinite(metrics.noiseFloorDb)
    ? clamp(metrics.rms.p50 - metrics.noiseFloorDb, 0, 70)
    : 35;
  const rumbleRatioDb = Number.isFinite(metrics.rumbleRatioDb) ? metrics.rumbleRatioDb : -35;

  // Keep a profile-independent broadcast baseline for scoring so switching Target
  // (Broadcast / Warm / Crisp) never alters the Before/After quality score.
  let scoreEqBands = eqBands;
  let scoreOutputCalc = outputCalc;
  if (profile !== "broadcast") {
    const baseFit = fitParametricBands(metrics, highpass, "broadcast");
    scoreEqBands = baseFit.eqBands;
    scoreOutputCalc = computeOutputGain(metrics, scoreEqBands, compressor);
  }

  return {
    version: 4,
    createdAt: new Date().toISOString(),
    profile,
    targetLoudness: TARGET_LOUDNESS,
    confidence: metrics.activeSeconds >= 6 ? "high" : metrics.activeSeconds >= 3.5 ? "medium" : "low",
    stereoFix,
    highpass,
    humNotch,
    denoiser,
    dereverb,
    expander,
    eqBands,
    exciter,
    dynamicEq,
    deesser,
    compressor,
    output: {
      // Round downward so serialization cannot add back unsafe gain.
      gain: outputCalc.gain,
      limiterThreshold: LIMITER_CEILING_DB,
    },
    scoreReference: {
      eqBands: scoreEqBands,
      outputGain: scoreOutputCalc.gain,
      netLoudnessGainDb: round(
        scoreOutputCalc.gain + scoreOutputCalc.eqLoudnessShiftDb - scoreOutputCalc.compLoudnessReductionDb,
        1,
      ),
    },
    measurements: {
      integratedLoudness: round(metrics.integratedLoudness),
      peakDb: round(outputCalc.peakDb),
      dynamicRange: round(dynamicRange),
      snrDb: round(snrDb),
      noiseFloorDb: Number.isFinite(metrics.noiseFloorDb) ? round(metrics.noiseFloorDb) : -55,
      rumbleRatioDb: round(rumbleRatioDb),
      reverbDecaySeconds: Number.isFinite(metrics.reverb?.decaySeconds) ? round(metrics.reverb.decaySeconds, 2) : 0,
      fundamentalHz: Math.round(clamp(Number(metrics.fundamentalHz) || DEFAULT_F0_HZ, 95, 240)),
      activeSeconds: round(metrics.activeSeconds),
      analyzedSeconds: round(Number.isFinite(metrics.durationSeconds) ? metrics.durationSeconds : metrics.activeSeconds),
      beforeSpectrumDb,
    },
  };
}

function scaleSettings(settings, controls = {}) {
  if (!settings) return null;
  const eqAmount = clamp(Number(controls.eqAmount ?? controls.amount ?? DEFAULT_CONTROLS.eqAmount), 0, 1);
  const dynamicsAmount = clamp(Number(controls.dynamicsAmount ?? controls.amount ?? DEFAULT_CONTROLS.dynamicsAmount), 0, 1);
  const toneDb = clamp(Number(controls.toneDb ?? 0), -6, 6);
  const outputTrimDb = clamp(Number(controls.outputTrimDb ?? 0), -6, 6);
  const loudnessOn = Boolean(controls.loudness);
  const denoiseOn = Boolean(controls.denoise ?? DEFAULT_CONTROLS.denoise);
  const exciterOn = Boolean(controls.exciter ?? DEFAULT_CONTROLS.exciter);
  const dereverbOn = Boolean(controls.dereverb ?? DEFAULT_CONTROLS.dereverb);
  const gateOn = Boolean(controls.gate ?? DEFAULT_CONTROLS.gate);
  const dynamicEqOn = Boolean(controls.dynamicEq ?? DEFAULT_CONTROLS.dynamicEq);
  const deesserOn = Boolean(controls.deesser ?? DEFAULT_CONTROLS.deesser);
  const compressorOn = Boolean(controls.compressor ?? DEFAULT_CONTROLS.compressor);

  const scaleBand = (band) => {
    const scaledGain = band.enabled ? round(band.gain * eqAmount) : 0;
    return {
      ...band,
      enabled: Boolean(band.enabled && Math.abs(scaledGain) >= 0.1),
      gain: scaledGain,
    };
  };

  const eqBands = normalizeEqBands(settings).map(scaleBand);
  const humNotch = buildHumNotch(humNotchList(settings.humNotch).map(scaleBand));

  const baseComp = settings.compressor || {
    enabled: false,
    threshold: 0,
    knee: 0,
    ratio: 1,
    attack: 0.018,
    release: 0.16,
    levelerEnabled: false,
    levelerTargetDb: -22,
    levelerGateDb: -48,
    levelerMaxBoostDb: 0,
    levelerMaxCutDb: 0,
  };
  const scaledRatio = (baseComp.enabled && compressorOn) ? round(1 + (baseComp.ratio - 1) * dynamicsAmount, 2) : 1;
  const scaledLevelerBoost = (baseComp.levelerEnabled && compressorOn) ? round((baseComp.levelerMaxBoostDb || 0) * dynamicsAmount) : 0;
  const scaledLevelerCut = (baseComp.levelerEnabled && compressorOn) ? round((baseComp.levelerMaxCutDb || 0) * dynamicsAmount) : 0;
  const baseDeesser = settings.deesser || { enabled: false, frequency: 6500, threshold: -35, maxReduction: 0, ratio: 3.5 };
  const scaledReduction = (baseDeesser.enabled && deesserOn) ? round(baseDeesser.maxReduction * dynamicsAmount) : 0;
  const baseOutput = settings.output || { gain: 0, limiterThreshold: LIMITER_CEILING_DB };
  const loudnessCompDb = loudnessOn ? -0.8 : 0;
  const scaledGain = round(clamp(baseOutput.gain * dynamicsAmount + outputTrimDb + loudnessCompDb, -24, 16));

  const baseDenoiser = settings.denoiser || { enabled: false, maxReductionDb: 0, overSubtraction: 1.4 };
  const scaledDenoise = (baseDenoiser.enabled && denoiseOn) ? round(baseDenoiser.maxReductionDb * dynamicsAmount * clampDenoiseAmount(controls.denoiseAmount)) : 0;
  const baseDereverb = settings.dereverb || DISABLED_DEREVERB;
  const scaledDereverb = (baseDereverb.enabled && dereverbOn) ? round(baseDereverb.maxReductionDb * dynamicsAmount) : 0;

  const scaleDynBand = (band, fallbackFreq, fallbackQ) => {
    const b = band || { enabled: false, frequency: fallbackFreq, q: fallbackQ, threshold: -30, maxReduction: 0, ratio: 2.6 };
    const red = (b.enabled && dynamicEqOn) ? round(b.maxReduction * dynamicsAmount) : 0;
    return { ...b, enabled: Boolean(b.enabled && red >= 0.3), maxReduction: red >= 0.3 ? red : 0 };
  };
  const dynamicEq = {
    mud: scaleDynBand(settings.dynamicEq?.mud, 220, 1.3),
    harsh: scaleDynBand(settings.dynamicEq?.harsh, 2900, 1.6),
  };

  const baseStereoFix = settings.stereoFix || { enabled: false, mode: "stereo", reason: "none" };
  const stereoFix = {
    ...baseStereoFix,
    enabled: Boolean(baseStereoFix.enabled && (eqAmount >= 0.05 || dynamicsAmount >= 0.05)),
  };

  const baseExciter = settings.exciter || { enabled: false, mix: 0 };
  const toneExciterBonus = (exciterOn && baseExciter.enabled && toneDb > 0) ? (toneDb / 6) * 0.08 : 0;
  const scaledExciterMix = round(clamp(
    (exciterOn && baseExciter.enabled ? baseExciter.mix * eqAmount : 0) + toneExciterBonus,
    0,
    0.28,
  ), 2);

  const baseExpander = settings.expander || {
    enabled: false,
    threshold: -50,
    ratio: 1.8,
    maxAttenuation: 0,
    attack: 0.004,
    hold: 0.06,
    release: 0.18,
  };
  const scaledAttenuation = (baseExpander.enabled && gateOn) ? round(baseExpander.maxAttenuation * dynamicsAmount) : 0;

  return {
    ...settings,
    stereoFix,
    highpass: {
      ...settings.highpass,
      enabled: Boolean(settings.highpass?.enabled && eqAmount >= 0.05),
    },
    humNotch,
    denoiser: {
      ...baseDenoiser,
      enabled: Boolean(baseDenoiser.enabled && scaledDenoise >= 0.5),
      maxReductionDb: scaledDenoise >= 0.5 ? scaledDenoise : 0,
    },
    dereverb: {
      ...baseDereverb,
      enabled: Boolean(baseDereverb.enabled && scaledDereverb >= 1),
      maxReductionDb: scaledDereverb >= 1 ? scaledDereverb : 0,
    },
    expander: {
      ...baseExpander,
      enabled: Boolean(baseExpander.enabled && scaledAttenuation >= 0.5),
      maxAttenuation: scaledAttenuation,
    },
    eqBands,
    exciter: {
      enabled: scaledExciterMix >= 0.03,
      mix: scaledExciterMix >= 0.03 ? scaledExciterMix : 0,
    },
    dynamicEq,
    deesser: {
      ...baseDeesser,
      enabled: Boolean(baseDeesser.enabled && scaledReduction >= 0.2),
      maxReduction: scaledReduction,
    },
    compressor: {
      ...baseComp,
      enabled: Boolean(baseComp.enabled && scaledRatio > 1.05),
      ratio: scaledRatio,
      levelerEnabled: Boolean(baseComp.levelerEnabled && scaledLevelerBoost >= 0.4),
      levelerMaxBoostDb: scaledLevelerBoost >= 0.4 ? scaledLevelerBoost : 0,
      levelerMaxCutDb: scaledLevelerCut >= 0.4 ? scaledLevelerCut : 0,
    },
    output: {
      ...baseOutput,
      gain: scaledGain,
    },
    tone: {
      highGain: round(toneDb),
      lowGain: round(-toneDb * 0.65),
    },
    loudness: {
      enabled: loudnessOn,
      lowFreq: 150,
      lowGain: loudnessOn ? 2.5 : 0,
      midFreq: 850,
      midQ: 0.9,
      midGain: loudnessOn ? -1.0 : 0,
      highFreq: 6500,
      highGain: loudnessOn ? 2.0 : 0,
    },
  };
}

function lerp(a, b, alpha) {
  return a + (b - a) * alpha;
}

function lerpDeadband(a, b, alpha, deadband = 0.3) {
  if (Math.abs(b - a) < deadband) return a;
  return lerp(a, b, alpha);
}

function blendBand(current, target, alpha) {
  const curGain = current.enabled ? current.gain : 0;
  const tgtGain = target.enabled ? target.gain : 0;
  const gain = round(lerpDeadband(curGain, tgtGain, alpha, 0.25));
  const enabled = Math.abs(gain) >= 0.3;
  const frequency = current.enabled && target.enabled
    ? Math.round(lerp(current.frequency, target.frequency, alpha))
    : target.enabled ? target.frequency : current.frequency;
  const q = round(current.enabled && target.enabled ? lerp(current.q, target.q, alpha) : (target.enabled ? target.q : current.q), 2);
  return {
    ...target,
    enabled,
    frequency,
    gain: enabled ? gain : 0,
    q,
  };
}

function mergeMetrics(base, incoming) {
  if (!base) return incoming;
  if (!incoming) return base;

  const w1 = Math.max(0.1, Number(base.activeSeconds) || 0);
  const w2 = Math.max(0.1, Number(incoming.activeSeconds) || 0);
  const totalWeight = w1 + w2;

  const wAvg = (a, b) => {
    const aOk = Number.isFinite(a);
    const bOk = Number.isFinite(b);
    if (aOk && bOk) return (a * w1 + b * w2) / totalWeight;
    return bOk ? b : a;
  };

  const mergeLoudness = (a, b) => {
    const aOk = Number.isFinite(a);
    const bOk = Number.isFinite(b);
    if (!aOk) return b;
    if (!bOk) return a;
    const lin = (w1 * (10 ** (a / 10)) + w2 * (10 ** (b / 10))) / totalWeight;
    return 10 * Math.log10(Math.max(1e-12, lin));
  };

  const bandMedianDb = (base.bandMedianDb || []).map((val, idx) => wAvg(val, incoming.bandMedianDb?.[idx]));

  const mergeBurst = (a, b) => ({
    centerHz: wAvg(a?.centerHz, b?.centerHz),
    ratioMedianDb: wAvg(a?.ratioMedianDb, b?.ratioMedianDb),
    ratioP90Db: wAvg(a?.ratioP90Db, b?.ratioP90Db),
    levelP75Db: wAvg(a?.levelP75Db, b?.levelP75Db),
  });

  const mergeHum = (a, b) => {
    if (a?.frequency && a.frequency === b?.frequency) {
      const listOf = (h) => (Array.isArray(h.harmonics)
        ? h.harmonics
        : [{ order: 1, frequency: h.frequency, prominenceDb: h.prominenceDb }]);
      const byOrder = new Map();
      for (const h of listOf(a)) byOrder.set(h.order, h);
      for (const h of listOf(b)) {
        const prev = byOrder.get(h.order);
        byOrder.set(h.order, prev ? { ...h, prominenceDb: wAvg(prev.prominenceDb, h.prominenceDb) } : h);
      }
      const harmonics = [...byOrder.values()].sort((x, y) => x.order - y.order);
      return {
        frequency: a.frequency,
        prominenceDb: Math.max(0, ...harmonics.map((h) => h.prominenceDb)),
        harmonics,
      };
    }
    if ((b?.prominenceDb || 0) > (a?.prominenceDb || 0)) return b;
    if (a?.frequency) return a;
    return { frequency: null, prominenceDb: 0, harmonics: [] };
  };
  const hum = mergeHum(base.hum, incoming.hum);

  // Room decay: pool the two readings by how many offsets each one saw.
  const mergeReverb = (a, b) => {
    const na = Number.isFinite(a?.decaySeconds) ? Number(a.offsets) || 0 : 0;
    const nb = Number.isFinite(b?.decaySeconds) ? Number(b.offsets) || 0 : 0;
    if (na + nb === 0) return { decaySeconds: null, decayMedianSeconds: null, offsets: 0 };
    const pool = (key) => {
      const va = Number(a?.[key]);
      const vb = Number(b?.[key]);
      if (!Number.isFinite(va) || na === 0) return Number.isFinite(vb) ? vb : null;
      if (!Number.isFinite(vb) || nb === 0) return va;
      return (va * na + vb * nb) / (na + nb);
    };
    return { decaySeconds: pool("decaySeconds"), decayMedianSeconds: pool("decayMedianSeconds"), offsets: na + nb };
  };
  const reverb = mergeReverb(base.reverb, incoming.reverb);

  return {
    ...incoming,
    durationSeconds: (Number(base.durationSeconds) || 0) + (Number(incoming.durationSeconds) || 0),
    activeSeconds: (Number(base.activeSeconds) || 0) + (Number(incoming.activeSeconds) || 0),
    speechFrameRatio: wAvg(base.speechFrameRatio, incoming.speechFrameRatio),
    fundamentalHz: Math.round(wAvg(base.fundamentalHz, incoming.fundamentalHz)),
    peakDb: Number.isFinite(base.peakDb) && Number.isFinite(incoming.peakDb)
      ? Math.max(base.peakDb, incoming.peakDb)
      : (Number.isFinite(incoming.peakDb) ? incoming.peakDb : base.peakDb),
    integratedLoudness: mergeLoudness(base.integratedLoudness, incoming.integratedLoudness),
    noiseFloorDb: wAvg(base.noiseFloorDb, incoming.noiseFloorDb),
    activeThresholdDb: wAvg(base.activeThresholdDb, incoming.activeThresholdDb),
    stereo: {
      lrBalanceDb: wAvg(base.stereo?.lrBalanceDb, incoming.stereo?.lrBalanceDb),
      phaseCorrelation: wAvg(base.stereo?.phaseCorrelation, incoming.stereo?.phaseCorrelation),
    },
    rms: {
      p10: wAvg(base.rms?.p10, incoming.rms?.p10),
      p50: wAvg(base.rms?.p50, incoming.rms?.p50),
      p90: wAvg(base.rms?.p90, incoming.rms?.p90),
    },
    bandFrequencies: base.bandFrequencies || incoming.bandFrequencies,
    bandMedianDb,
    rumbleRatioDb: wAvg(base.rumbleRatioDb, incoming.rumbleRatioDb),
    hum,
    reverb,
    dynamicEq: {
      mud: mergeBurst(base.dynamicEq?.mud, incoming.dynamicEq?.mud),
      harsh: mergeBurst(base.dynamicEq?.harsh, incoming.dynamicEq?.harsh),
    },
    sibilance: {
      centerHz: wAvg(base.sibilance?.centerHz, incoming.sibilance?.centerHz),
      ratioMedianDb: wAvg(base.sibilance?.ratioMedianDb, incoming.sibilance?.ratioMedianDb),
      ratioP90Db: wAvg(base.sibilance?.ratioP90Db, incoming.sibilance?.ratioP90Db),
      highP75Db: wAvg(base.sibilance?.highP75Db, incoming.sibilance?.highP75Db),
    },
  };
}

// Closed-loop post-chain refinement: measures residual issues in the *processed* audio
// and applies gentle, damped corrections (pulling back harshness, over-loudness, or
// over-compression, and only nudging bands that still deviate meaningfully from target).
function refineSettingsFromProcessed(baseSettings, processedMetrics, options = {}) {
  if (!baseSettings) {
    return createNarrationSettings(processedMetrics, options);
  }
  if (!processedMetrics || processedMetrics.activeSeconds < 2.2 || !Number.isFinite(processedMetrics.integratedLoudness)) {
    throw new Error("Not enough narration was detected. Play at least 4 seconds of audible speech and try again.");
  }

  const profile = normalizeProfile(options?.profile || baseSettings.profile);
  const frequencies = processedMetrics.bandFrequencies || [];
  const measured = processedMetrics.bandMedianDb || [];
  const f0 = clamp(
    Number(processedMetrics.fundamentalHz) || Number(baseSettings.measurements?.fundamentalHz) || DEFAULT_F0_HZ,
    95,
    240,
  );

  const normIndices = indicesInRange(frequencies, 200, 4000)
    .filter((i) => Number.isFinite(measured[i]) && measured[i] > -95);
  const offset = percentile(
    normIndices.map((i) => measured[i] - speechTargetAt(frequencies[i], f0, profile)),
    0.5,
  );
  if (!Number.isFinite(offset)) {
    throw new Error("The narration spectrum did not contain enough measurable speech.");
  }

  const residual = frequencies.map((freq, i) => (
    Number.isFinite(measured[i]) ? measured[i] - speechTargetAt(freq, f0, profile) - offset : Number.NaN
  ));
  const smoothedResidual = smooth(residual, 1);

  const sibP90 = Number.isFinite(processedMetrics.sibilance?.ratioP90Db) ? processedMetrics.sibilance.ratioP90Db : -12;
  const harshP90 = Number.isFinite(processedMetrics.dynamicEq?.harsh?.ratioP90Db) ? processedMetrics.dynamicEq.harsh.ratioP90Db : 0;
  const mudP90 = Number.isFinite(processedMetrics.dynamicEq?.mud?.ratioP90Db) ? processedMetrics.dynamicEq.mud.ratioP90Db : 0;
  const isHarshOrSibilant = sibP90 > -6.5 || harshP90 > 4.0;

  const DEADBAND_DB = 1.8;
  const DAMPING = 0.35;
  const MAX_PULLBACK_DB = 1.5;
  const MAX_SAME_DIR_CUT = 0.8;
  const MAX_SAME_DIR_BOOST = 0.7;

  const currentBands = normalizeEqBands(baseSettings);
  const bandResiduals = {};
  const bandDeltas = [];

  const refinedEqBands = EQ_BAND_SPECS.map((spec, idx) => {
    const cur = currentBands[idx] || disabledBand(spec);
    const curGain = cur.enabled ? Number(cur.gain || 0) : 0;
    const bandIndices = indicesInRange(frequencies, spec.minHz, spec.maxHz)
      .filter((i) => Number.isFinite(smoothedResidual[i]));
    const medianRes = bandIndices.length > 0
      ? percentile(bandIndices.map((i) => smoothedResidual[i]), 0.5)
      : 0;
    const resDb = Number.isFinite(medianRes) ? medianRes : 0;
    bandResiduals[spec.id] = resDb;

    let delta = 0;
    if (resDb > DEADBAND_DB) {
      // Cutting: allow stronger pullback if we over-boosted (curGain > 0), gentler if already cutting.
      const maxCut = curGain > 0 ? MAX_PULLBACK_DB : MAX_SAME_DIR_CUT;
      delta = -clamp((resDb - DEADBAND_DB) * DAMPING, 0, maxCut);
    } else if (resDb < -DEADBAND_DB) {
      const upperBand = spec.id === "presence" || spec.id === "brilliance" || spec.id === "air";
      if (spec.id === "mid") {
        // Only back off an existing nasal cut; never boost nasal mids.
        delta = curGain < 0 ? Math.min(-curGain, clamp((-resDb - DEADBAND_DB) * DAMPING, 0, MAX_PULLBACK_DB)) : 0;
      } else if (upperBand && isHarshOrSibilant) {
        // Never boost highs when sibilance/harshness is still present.
        delta = 0;
      } else {
        // Allow stronger pullback if we over-cut (curGain < 0), very gentle if already boosting.
        const maxBoost = curGain < 0 ? MAX_PULLBACK_DB : MAX_SAME_DIR_BOOST;
        delta = clamp((-resDb - DEADBAND_DB) * DAMPING, 0, maxBoost);
      }
    }

    // A room-widened cut may sit deeper than the band's usual limit; keep it.
    const nextGain = round(clamp(curGain + delta, Math.min(-spec.maxCut, curGain), Math.max(spec.maxBoost, curGain)));
    const appliedDelta = nextGain - curGain;
    bandDeltas.push(appliedDelta);

    if (Math.abs(nextGain) < 0.5) {
      return { ...cur, enabled: false, gain: 0 };
    }
    return { ...cur, enabled: true, gain: nextGain };
  });

  // Apply the same gentle deltas to scoreEqBands so Voice Score stays consistent.
  const baseScoreBands = Array.isArray(baseSettings.scoreEqBands) && baseSettings.scoreEqBands.length === EQ_BAND_SPECS.length
    ? baseSettings.scoreEqBands
    : currentBands;
  const refinedScoreEqBands = EQ_BAND_SPECS.map((spec, idx) => {
    const cur = baseScoreBands[idx] || disabledBand(spec);
    const curGain = cur.enabled ? Number(cur.gain || 0) : 0;
    const nextGain = round(clamp(curGain + (bandDeltas[idx] || 0), Math.min(-spec.maxCut, curGain), Math.max(spec.maxBoost, curGain)));
    if (Math.abs(nextGain) < 0.5) return { ...cur, enabled: false, gain: 0 };
    return { ...cur, enabled: true, gain: nextGain };
  });

  // High-pass: gently back off if lows are thin, or gently nudge up if rumble remains.
  const highpass = { ...(baseSettings.highpass || { enabled: false, frequency: 80, q: 0.707 }) };
  const rumbleDb = Number.isFinite(processedMetrics.rumbleRatioDb) ? processedMetrics.rumbleRatioDb : -30;
  if (bandResiduals.low < -2.4 && highpass.enabled && highpass.frequency > 70) {
    highpass.frequency = Math.max(65, Math.round(highpass.frequency - 10));
  } else if (rumbleDb > -18) {
    highpass.enabled = true;
    highpass.frequency = Math.min(100, Math.round((highpass.frequency || 75) + 10));
  }

  // Exciter: pull back if processed audio is harsh, sibilant, or bright.
  const exciter = { ...(baseSettings.exciter || { enabled: false, mix: 0 }) };
  if (exciter.enabled && (isHarshOrSibilant || bandResiduals.brilliance > 1.2 || bandResiduals.air > 1.2)) {
    const nextMix = round((exciter.mix || 0) * 0.4, 2);
    exciter.mix = nextMix >= 0.04 ? nextMix : 0;
    exciter.enabled = exciter.mix >= 0.04;
  }

  // De-esser: only gently tighten if sibilance is still audible in the processed audio.
  const deesser = { ...(baseSettings.deesser || { enabled: false, frequency: 6500, threshold: -26, maxReduction: 0, ratio: 3.5 }) };
  if (sibP90 > -6.5) {
    const nudge = clamp((sibP90 + 6.5) * 0.35, 0.5, 1.2);
    const curRed = deesser.enabled ? Number(deesser.maxReduction || 0) : 0;
    const nextRed = round(clamp(curRed + nudge, 1.2, 4.5));
    deesser.enabled = true;
    deesser.maxReduction = nextRed;
    if (Number.isFinite(processedMetrics.sibilance?.centerHz)) {
      deesser.frequency = Math.round(clamp(processedMetrics.sibilance.centerHz, 5000, 9000));
    }
  }

  // Dynamic EQ: gently address remaining mud or harshness bursts.
  const dynamicEq = {
    mud: { ...(baseSettings.dynamicEq?.mud || { enabled: false, frequency: 240, q: 1.4, threshold: -28, maxReduction: 0, ratio: 2.2 }) },
    harsh: { ...(baseSettings.dynamicEq?.harsh || { enabled: false, frequency: 2900, q: 1.8, threshold: -30, maxReduction: 0, ratio: 2.2 }) },
  };
  if (mudP90 > 4.5) {
    const curRed = dynamicEq.mud.enabled ? Number(dynamicEq.mud.maxReduction || 0) : 0;
    dynamicEq.mud.maxReduction = round(clamp(curRed + 0.8, 1.2, 3.5));
    dynamicEq.mud.enabled = true;
  }
  if (harshP90 > 4.0) {
    const curRed = dynamicEq.harsh.enabled ? Number(dynamicEq.harsh.maxReduction || 0) : 0;
    dynamicEq.harsh.maxReduction = round(clamp(curRed + 0.8, 1.2, 3.5));
    dynamicEq.harsh.enabled = true;
  }

  // Compressor & Output Gain: ease off if over-compressed or too loud; gently lift if still quiet.
  const compressor = { ...(baseSettings.compressor || { enabled: false, threshold: -22, ratio: 2, attack: 0.018, release: 0.16, knee: 6, levelerEnabled: false }) };
  const procDynRange = effectiveDynamicRange(processedMetrics.rms);
  if (compressor.enabled && procDynRange < 5.0) {
    compressor.ratio = round(Math.max(1.5, Number(compressor.ratio || 2) - 0.35), 2);
    compressor.threshold = round(Math.min(-12, Number(compressor.threshold || -22) + 1.5), 1);
  } else if (procDynRange > 11.5) {
    compressor.enabled = true;
    compressor.ratio = round(Math.min(3.0, Number(compressor.ratio || 1.8) + 0.25), 2);
  }

  const output = { ...(baseSettings.output || { gain: 0, limiterThreshold: LIMITER_CEILING_DB }) };
  const procLufs = processedMetrics.integratedLoudness;
  const procPeak = Number.isFinite(processedMetrics.peakDb) ? processedMetrics.peakDb : -1;
  if (procLufs > -13.2 || (procPeak >= -0.6 && procLufs > -14.2)) {
    const excessLufs = Math.max(0, procLufs - (-13.8));
    const peakPenalty = procPeak >= -0.6 ? 0.6 : 0;
    const cutDb = clamp(excessLufs * 0.55 + peakPenalty, 0.5, 2.5);
    output.gain = round(clamp(Number(output.gain || 0) - cutDb, -6, 12));
  } else if (procLufs < -16.8 && procPeak < -2.0) {
    const headroom = Math.max(0, -1.2 - procPeak);
    const liftDb = Math.min(headroom, clamp((-15.5 - procLufs) * 0.45, 0.3, 1.5));
    output.gain = round(clamp(Number(output.gain || 0) + liftDb, -6, 12));
  }

  // Denoiser: only gently nudge for stationary room hiss (-45..-34 dBFS with clean SNR).
  // If the measured floor is very high (> -32 dBFS, e.g., background music/ambience),
  // ease off heavy denoising instead of cranking it up into underwater artifacts.
  const denoiser = { ...(baseSettings.denoiser || { enabled: false, maxReductionDb: 0, noiseFloorDb: -55 }) };
  const procFloor = processedMetrics.noiseFloorDb;
  const procSnr = Number.isFinite(processedMetrics.rms?.p50) && Number.isFinite(procFloor)
    ? processedMetrics.rms.p50 - procFloor
    : 30;
  if (Number.isFinite(procFloor)) {
    if (procFloor > -32 && denoiser.enabled && Number(denoiser.maxReductionDb || 0) > 4.5) {
      denoiser.maxReductionDb = round(Math.max(4.0, Number(denoiser.maxReductionDb) - 1.5));
    } else if (procFloor > -45 && procFloor <= -34 && procSnr > 14) {
      const curRed = denoiser.enabled ? Number(denoiser.maxReductionDb || 0) : 0;
      denoiser.maxReductionDb = round(clamp(curRed + 1.0, 2.5, 7.5));
      denoiser.enabled = true;
    }
  }

  const prevActive = Number(baseSettings.measurements?.activeSeconds) || 0;
  const prevAnalyzed = Number(baseSettings.measurements?.analyzedSeconds) || prevActive;

  return {
    ...baseSettings,
    createdAt: new Date().toISOString(),
    profile,
    confidence: "high",
    refined: true,
    highpass,
    denoiser,
    eqBands: refinedEqBands,
    scoreEqBands: refinedScoreEqBands,
    exciter,
    dynamicEq,
    deesser,
    compressor,
    output,
    measurements: {
      ...(baseSettings.measurements || {}),
      activeSeconds: round(prevActive + (Number(processedMetrics.activeSeconds) || 0)),
      analyzedSeconds: round(prevAnalyzed + (Number(processedMetrics.durationSeconds) || Number(processedMetrics.activeSeconds) || 0)),
    },
  };
}

function blendSettings(current, target, alpha = 0.25) {
  if (!current) return target;
  if (!target) return current;
  const a = clamp(alpha, 0.05, 1);

  const highpass = {
    enabled: target.highpass.enabled || (current.highpass.enabled && a < 0.5),
    frequency: Math.round(lerp(current.highpass.frequency, target.highpass.frequency, a)),
    q: 0.707,
  };
  if (!target.highpass.enabled && Math.abs(current.highpass.frequency - target.highpass.frequency) < 10) {
    highpass.enabled = false;
  }

  const curBands = normalizeEqBands(current);
  const tgtBands = normalizeEqBands(target);
  const eqBands = tgtBands.map((tgt, i) => blendBand(curBands[i], tgt, a));

  // Hum notches are matched by frequency: one that only exists on one side
  // fades in or out against a disabled notch at the same frequency.
  const curHum = humNotchList(current.humNotch);
  const tgtHum = humNotchList(target.humNotch);
  const humFrequencies = [...new Set([...curHum, ...tgtHum].map((n) => n.frequency))].sort((x, y) => x - y);
  const findHum = (list, frequency) => list.find((n) => n.frequency === frequency)
    || { enabled: false, frequency, gain: 0, q: HUM_NOTCH_Q };
  const humNotch = buildHumNotch(humFrequencies
    .map((frequency) => blendBand(findHum(curHum, frequency), findHum(tgtHum, frequency), a))
    .slice(0, MAX_HUM_NOTCHES));

  const curDeesser = current.deesser;
  const tgtDeesser = target.deesser;
  const maxReduction = round(lerpDeadband(
    curDeesser.enabled ? curDeesser.maxReduction : 0,
    tgtDeesser.enabled ? tgtDeesser.maxReduction : 0,
    a,
    0.25,
  ));
  const deesser = {
    enabled: maxReduction >= 0.5,
    frequency: Math.round(lerp(curDeesser.frequency, tgtDeesser.frequency, a)),
    threshold: round(lerp(curDeesser.threshold, tgtDeesser.threshold, a)),
    maxReduction: maxReduction >= 0.5 ? maxReduction : 0,
    ratio: tgtDeesser.ratio || 3.5,
  };

  const curComp = current.compressor;
  const tgtComp = target.compressor;
  const compRatio = round(lerp(curComp.enabled ? curComp.ratio : 1, tgtComp.enabled ? tgtComp.ratio : 1, a), 2);
  const levelerBoost = round(lerp(
    curComp.levelerEnabled ? (curComp.levelerMaxBoostDb || 0) : 0,
    tgtComp.levelerEnabled ? (tgtComp.levelerMaxBoostDb || 0) : 0,
    a,
  ));
  const levelerCut = round(lerp(
    curComp.levelerEnabled ? (curComp.levelerMaxCutDb || 0) : 0,
    tgtComp.levelerEnabled ? (tgtComp.levelerMaxCutDb || 0) : 0,
    a,
  ));
  const compressor = {
    enabled: compRatio > 1.1,
    threshold: round(lerp(curComp.enabled ? curComp.threshold : tgtComp.threshold, tgtComp.threshold, a)),
    knee: compRatio > 1.1 ? 6 : 0,
    ratio: compRatio > 1.1 ? compRatio : 1,
    attack: tgtComp.attack || 0.018,
    release: round(lerp(curComp.release, tgtComp.release, a), 3),
    levelerEnabled: levelerBoost >= 0.5 || levelerCut >= 0.5,
    levelerTargetDb: round(lerp(curComp.levelerTargetDb ?? tgtComp.levelerTargetDb ?? -22, tgtComp.levelerTargetDb ?? -22, a)),
    levelerGateDb: round(lerp(curComp.levelerGateDb ?? tgtComp.levelerGateDb ?? -48, tgtComp.levelerGateDb ?? -48, a)),
    levelerMaxBoostDb: levelerBoost >= 0.5 ? levelerBoost : 0,
    levelerMaxCutDb: levelerCut >= 0.5 ? levelerCut : 0,
  };

  const curDen = current.denoiser || { enabled: false, maxReductionDb: 0, overSubtraction: 1.4 };
  const tgtDen = target.denoiser || curDen;
  const denRed = round(lerpDeadband(
    curDen.enabled ? curDen.maxReductionDb : 0,
    tgtDen.enabled ? tgtDen.maxReductionDb : 0,
    a,
    0.3,
  ));
  const denoiser = {
    enabled: denRed >= 0.5,
    maxReductionDb: denRed >= 0.5 ? denRed : 0,
    overSubtraction: tgtDen.overSubtraction || 1.4,
  };

  const curDer = current.dereverb?.enabled ? current.dereverb : null;
  const tgtDer = target.dereverb?.enabled ? target.dereverb : null;
  const derRed = round(lerpDeadband(curDer ? curDer.maxReductionDb : 0, tgtDer ? tgtDer.maxReductionDb : 0, a, 0.3));
  // A side that is off keeps the other side's room model while its depth fades.
  const derFrom = curDer || tgtDer || DISABLED_DEREVERB;
  const derTo = tgtDer || curDer || DISABLED_DEREVERB;
  const dereverb = derRed >= 1
    ? {
      enabled: true,
      maxReductionDb: derRed,
      decaySeconds: round(derFrom.decaySeconds + (derTo.decaySeconds - derFrom.decaySeconds) * a, 2),
      amount: round(derFrom.amount + (derTo.amount - derFrom.amount) * a, 2),
    }
    : { ...DISABLED_DEREVERB };

  const blendDynBand = (cur, tgt, defaultFreq, defaultQ) => {
    const c = cur || { enabled: false, frequency: defaultFreq, q: defaultQ, threshold: -30, maxReduction: 0, ratio: 2.6 };
    const t = tgt || c;
    const red = round(lerpDeadband(c.enabled ? c.maxReduction : 0, t.enabled ? t.maxReduction : 0, a, 0.25));
    return {
      enabled: red >= 0.4,
      frequency: Math.round(lerp(c.frequency, t.frequency, a)),
      q: t.q || defaultQ,
      threshold: round(lerp(c.threshold, t.threshold, a)),
      maxReduction: red >= 0.4 ? red : 0,
      ratio: t.ratio || 2.6,
    };
  };
  const dynamicEq = {
    mud: blendDynBand(current.dynamicEq?.mud, target.dynamicEq?.mud, 220, 1.3),
    harsh: blendDynBand(current.dynamicEq?.harsh, target.dynamicEq?.harsh, 2900, 1.6),
  };

  const stereoFix = target.stereoFix || current.stereoFix || { enabled: false, mode: "stereo", reason: "none" };

  const curExc = current.exciter || { enabled: false, mix: 0 };
  const tgtExc = target.exciter || { enabled: false, mix: 0 };
  const excMix = round(lerp(curExc.enabled ? curExc.mix : 0, tgtExc.enabled ? tgtExc.mix : 0, a), 2);
  const exciter = { enabled: excMix >= 0.03, mix: excMix >= 0.03 ? excMix : 0 };

  const curExp = current.expander || { enabled: false, threshold: -50, ratio: 1.8, maxAttenuation: 0, attack: 0.003, hold: 0.06, release: 0.18 };
  const tgtExp = target.expander || curExp;
  const expAtten = round(lerpDeadband(
    curExp.enabled ? curExp.maxAttenuation : 0,
    tgtExp.enabled ? tgtExp.maxAttenuation : 0,
    a,
    0.3,
  ));
  const expander = {
    ...tgtExp,
    enabled: expAtten >= 0.5,
    threshold: round(lerp(curExp.threshold, tgtExp.threshold, a)),
    maxAttenuation: expAtten >= 0.5 ? expAtten : 0,
  };

  const gain = Math.floor(lerpDeadband(current.output.gain, target.output.gain, a, 0.3) * 10) / 10;

  return {
    ...target,
    stereoFix,
    highpass,
    humNotch,
    denoiser,
    dereverb,
    expander,
    eqBands,
    exciter,
    dynamicEq,
    deesser,
    compressor,
    output: {
      ...target.output,
      gain,
    },
  };
}

// RBJ biquad magnitude response in dB at frequency f (for exact live EQ curve display).
function biquadCoeffs(type, frequency, q, gainDb, sampleRate) {
  const omega = 2 * Math.PI * clamp(frequency, 20, sampleRate * 0.45) / sampleRate;
  const cos = Math.cos(omega);
  const sin = Math.sin(omega);
  let b0 = 1; let b1 = 0; let b2 = 0; let a0 = 1; let a1 = 0; let a2 = 0;

  if (type === "highpass") {
    const alpha = sin / (2 * Math.max(0.1, q));
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = b0;
    a0 = 1 + alpha;
    a1 = -2 * cos;
    a2 = 1 - alpha;
  } else if (type === "peaking") {
    const A = 10 ** (gainDb / 40);
    const alpha = sin / (2 * Math.max(0.1, q));
    b0 = 1 + alpha * A;
    b1 = -2 * cos;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cos;
    a2 = 1 - alpha / A;
  } else if (type === "highshelf") {
    const A = 10 ** (gainDb / 40);
    const alpha = (sin / 2) * Math.sqrt(2);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cos + twoSqrtAAlpha);
    b1 = -2 * A * ((A - 1) + (A + 1) * cos);
    b2 = A * ((A + 1) + (A - 1) * cos - twoSqrtAAlpha);
    a0 = (A + 1) - (A - 1) * cos + twoSqrtAAlpha;
    a1 = 2 * ((A - 1) - (A + 1) * cos);
    a2 = (A + 1) - (A - 1) * cos - twoSqrtAAlpha;
  } else if (type === "lowshelf") {
    const A = 10 ** (gainDb / 40);
    const alpha = (sin / 2) * Math.sqrt(2);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cos + twoSqrtAAlpha);
    b1 = 2 * A * ((A - 1) - (A + 1) * cos);
    b2 = A * ((A + 1) - (A - 1) * cos - twoSqrtAAlpha);
    a0 = (A + 1) + (A - 1) * cos + twoSqrtAAlpha;
    a1 = -2 * ((A - 1) + (A + 1) * cos);
    a2 = (A + 1) + (A - 1) * cos - twoSqrtAAlpha;
  }

  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function biquadMagDb(c, frequency, sampleRate) {
  const w = 2 * Math.PI * frequency / sampleRate;
  const cosW = Math.cos(w);
  const cos2W = Math.cos(2 * w);
  const sinW = Math.sin(w);
  const sin2W = Math.sin(2 * w);
  const numRe = c.b0 + c.b1 * cosW + c.b2 * cos2W;
  const numIm = -c.b1 * sinW - c.b2 * sin2W;
  const denRe = 1 + c.a1 * cosW + c.a2 * cos2W;
  const denIm = -c.a1 * sinW - c.a2 * sin2W;
  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, magSq));
}

function computeEqResponseDb(settings, controls, frequencies, sampleRate = 48000) {
  const effective = scaleSettings(settings, controls);
  if (!effective) return frequencies.map(() => 0);

  const stages = [];
  if (effective.highpass?.enabled) {
    stages.push(biquadCoeffs("highpass", effective.highpass.frequency, effective.highpass.q || 0.707, 0, sampleRate));
  }
  for (const notch of humNotchList(effective.humNotch)) {
    if (notch.enabled && Math.abs(notch.gain) > 0.05) {
      stages.push(biquadCoeffs("peaking", notch.frequency, notch.q || HUM_NOTCH_Q, notch.gain, sampleRate));
    }
  }
  for (const band of effective.eqBands) {
    if (band.enabled && Math.abs(band.gain) > 0.05) {
      stages.push(biquadCoeffs(band.type, band.frequency, band.q || 1, band.gain, sampleRate));
    }
  }
  if (Math.abs(effective.tone?.lowGain || 0) > 0.05) {
    stages.push(biquadCoeffs("lowshelf", 300, 0.707, effective.tone.lowGain, sampleRate));
  }
  if (Math.abs(effective.tone?.highGain || 0) > 0.05) {
    stages.push(biquadCoeffs("highshelf", 2500, 0.707, effective.tone.highGain, sampleRate));
  }
  if (effective.loudness?.enabled) {
    stages.push(biquadCoeffs("lowshelf", effective.loudness.lowFreq, 0.707, effective.loudness.lowGain, sampleRate));
    stages.push(biquadCoeffs("peaking", effective.loudness.midFreq, effective.loudness.midQ, effective.loudness.midGain, sampleRate));
    stages.push(biquadCoeffs("highshelf", effective.loudness.highFreq, 0.707, effective.loudness.highGain, sampleRate));
  }

  return frequencies.map((freq) => {
    let totalDb = 0;
    for (let i = 0; i < stages.length; i += 1) {
      totalDb += biquadMagDb(stages[i], freq, sampleRate);
    }
    return totalDb;
  });
}

function computeBeforeAfterCurves(settings, controls, frequencies, sampleRate = 48000) {
  const eqDb = computeEqResponseDb(settings, controls, frequencies, sampleRate);
  const storedBefore = settings?.measurements?.beforeSpectrumDb;
  let beforeDb;
  if (Array.isArray(storedBefore) && storedBefore.length === SPECTRUM_FREQS.length) {
    const anchors = SPECTRUM_FREQS.map((f, i) => [f, Number.isFinite(storedBefore[i]) ? storedBefore[i] : 0]);
    beforeDb = frequencies.map((f) => clamp(interpolateAnchors(anchors, f), -12, 12));
  } else {
    // Graceful fallback for older saved profiles that predate beforeSpectrumDb.
    const baseEq = computeEqResponseDb(settings, DEFAULT_CONTROLS, frequencies, sampleRate);
    beforeDb = baseEq.map((db) => clamp(-db * 0.9, -12, 12));
  }
  const afterDb = beforeDb.map((db, i) => clamp(db + eqDb[i], -12, 12));
  return { beforeDb, afterDb, eqDb };
}

function meanSpectrumInRange(curve, loHz, hiHz) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < SPECTRUM_FREQS.length; i += 1) {
    const f = SPECTRUM_FREQS[i];
    if (f >= loHz && f <= hiHz) {
      sum += curve[i];
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

// Perceptually asymmetric tonal error: penalizes real vocal defects (mud/boxiness,
// nasal honk, muffled presence loss, piercing harshness) while tolerating desirable
// studio traits (baritone chest warmth, clean 700–1500 Hz mid-scoop, smooth de-essed
// 5–7.5 kHz, and mild broadcast presence).
function evaluateTonalCurve(curve) {
  let sumSq = 0;
  let weightSum = 0;
  for (let i = 0; i < SPECTRUM_FREQS.length; i += 1) {
    const f = SPECTRUM_FREQS[i];
    if (f < 100 || f > 12000) continue;
    const db = curve[i];
    let w = 1.0;
    let err = 0;
    if (f < 160) {
      w = 0.35;
      err = db >= 0 ? Math.max(0, db - 2.5) * 0.9 : Math.max(0, -db - 2.0) * 0.7;
    } else if (f < 650) {
      w = 1.0;
      err = db >= 0 ? Math.max(0, db - 1.2) * 1.15 : Math.max(0, -db - 2.0) * 0.65;
    } else if (f < 1600) {
      w = 0.9;
      err = db >= 0 ? Math.max(0, db - 1.2) * 1.1 : Math.max(0, -db - 5.0) * 0.5;
    } else if (f < 4500) {
      w = 1.15;
      err = db >= 0 ? Math.max(0, db - 2.5) * 0.85 : Math.max(0, -db - 1.2) * 1.25;
    } else if (f < 8000) {
      w = 0.65;
      err = db >= 0 ? Math.max(0, db - 1.5) * 1.0 : Math.max(0, -db - 3.5) * 0.7;
    } else {
      w = 0.25;
      err = Math.max(0, Math.abs(db) - 2.5) * 0.8;
    }
    sumSq += w * (err ** 2);
    weightSum += w;
  }
  const rms = weightSum > 0 ? Math.sqrt(sumSq / weightSum) : 0;
  const boxyMean = meanSpectrumInRange(curve, 150, 650);
  const presMean = meanSpectrumInRange(curve, 2000, 5000);
  const muffledTilt = Math.max(0, (boxyMean - presMean) - 4.0);
  return { rms, boxyMean, presMean, muffledTilt };
}

function computeVoiceScore(settings, controls = DEFAULT_CONTROLS) {
  if (!settings) return null;
  const effective = scaleSettings(settings, controls);
  const measured = settings.measurements || {};
  const eqAmount = clamp(Number(controls?.eqAmount ?? controls?.amount ?? DEFAULT_CONTROLS.eqAmount), 0, 1);
  const dynamicsAmount = clamp(Number(controls?.dynamicsAmount ?? controls?.amount ?? DEFAULT_CONTROLS.dynamicsAmount), 0, 1);

  // Evaluate tonal balance and loudness against the profile-independent broadcast baseline
  // so switching Target (Broadcast / Warm / Crisp) never alters the voice quality score.
  const scoreSettings = settings.scoreReference?.eqBands
    ? { ...settings, eqBands: settings.scoreReference.eqBands }
    : settings;

  // 1. Tonal Balance (0–10): perceptually asymmetric vocal deviation + muffled tilt.
  // Exclude subjective user Tone tilt so adjusting Tone never alters the voice score.
  const scoreControls = { ...(controls || DEFAULT_CONTROLS), toneDb: 0 };
  const { beforeDb, afterDb } = computeBeforeAfterCurves(scoreSettings, scoreControls, SPECTRUM_FREQS);
  const tonalBefore = evaluateTonalCurve(beforeDb);
  const tonalAfter = evaluateTonalCurve(afterDb);
  const balanceBefore = round(clamp(10 - tonalBefore.rms * 1.05 - tonalBefore.muffledTilt * 0.22, 1.5, 10), 1);
  const balanceAfter = round(clamp(10 - tonalAfter.rms * 1.05 - tonalAfter.muffledTilt * 0.22, 1.5, 10), 1);

  // 2. Loudness & Level (0–10): proximity to -14 LUFS broadcast target with natural +/-2 LU zone
  const lufsBefore = Number.isFinite(measured.integratedLoudness) ? measured.integratedLoudness : TARGET_LOUDNESS;
  const outputTrimDb = clamp(Number(controls?.outputTrimDb ?? 0), -6, 6);
  const netGain = Number.isFinite(settings.scoreReference?.netLoudnessGainDb)
    ? settings.scoreReference.netLoudnessGainDb * dynamicsAmount + outputTrimDb
    : (effective?.output?.gain || 0);
  const lufsAfter = lufsBefore + netGain;
  const loudnessBefore = round(clamp(10 - Math.max(0, Math.abs(lufsBefore - TARGET_LOUDNESS) - 2.0) * 0.36, 1.5, 10), 1);
  const loudnessAfter = round(clamp(10 - Math.max(0, Math.abs(lufsAfter - TARGET_LOUDNESS) - 2.0) * 0.36, 1.5, 10), 1);

  // 3. Clarity & Noise (0–10): room noise (SNR + floor), muffledness, rumble & corrective defects
  const measuredSnr = Number.isFinite(measured.snrDb) ? measured.snrDb : 35;
  const snrPenalty = measuredSnr < 30 ? clamp((30 - measuredSnr) * 0.24, 0, 4.0) : 0;
  const floorPenalty = Number.isFinite(measured.noiseFloorDb) && measured.noiseFloorDb > -48
    ? clamp((measured.noiseFloorDb + 48) * 0.22, 0, 2.4)
    : 0;
  const noisePenalty = clamp(snrPenalty + floorPenalty, 0, 5.0);
  const rumblePenalty = Number.isFinite(measured.rumbleRatioDb) && measured.rumbleRatioDb > -24
    ? clamp((measured.rumbleRatioDb + 24) * 0.16, 0, 1.4)
    : 0;
  const muffleDeficitBefore =
    Math.max(0, -tonalBefore.presMean - 3.0)
    + Math.max(0, (tonalBefore.boxyMean - tonalBefore.presMean) - 5.0) * 0.45;
  const muffleDeficitAfter =
    Math.max(0, -tonalAfter.presMean - 3.0)
    + Math.max(0, (tonalAfter.boxyMean - tonalAfter.presMean) - 5.0) * 0.45;
  const mufflePenaltyBefore = clamp(muffleDeficitBefore * 0.22, 0, 2.8);
  const mufflePenaltyAfter = clamp(muffleDeficitAfter * 0.22, 0, 2.8);
  const stereoPenalty = settings.stereoFix?.enabled ? 2.2 : 0;
  const humPenalty = settings.humNotch?.enabled ? 1.8 : 0;
  // Room echo: only scored when the analysis found enough to switch dereverb on,
  // so clean recordings score exactly as before. Dereverb removes the late tail,
  // not the early reflections, so it only recovers part of the penalty.
  const reverbPenalty = settings.dereverb?.enabled
    ? clamp(((Number(settings.dereverb.decaySeconds) || 0) - 0.3) * 3, 0.3, 1.6)
    : 0;
  const reverbRecoveryRatio = (controls?.dereverb ?? DEFAULT_CONTROLS.dereverb) ? 0.4 : 0;
  const deessPenalty = settings.deesser?.enabled ? clamp((settings.deesser.maxReduction || 0) * 0.22, 0, 1.2) : 0;
  const dynMudPenalty = settings.dynamicEq?.mud?.enabled ? clamp((settings.dynamicEq.mud.maxReduction || 0) * 0.14, 0, 0.5) : 0;
  const dynHarshPenalty = settings.dynamicEq?.harsh?.enabled ? clamp((settings.dynamicEq.harsh.maxReduction || 0) * 0.14, 0, 0.5) : 0;
  const dynamicsStagePenalty = deessPenalty + dynMudPenalty + dynHarshPenalty;
  const stagePenalty = stereoPenalty + humPenalty + reverbPenalty + dynamicsStagePenalty;

  const clarityBefore = round(
    clamp(10 - (noisePenalty + rumblePenalty + mufflePenaltyBefore + stagePenalty), 1.5, 10),
    1,
  );

  // Real-time browser DSP genuinely helps but cannot erase severe room noise or
  // unrecovered muffling; score residual defects directly from post-EQ curves & realistic recovery.
  const noiseRecoveryRatio = Math.min(
    0.55,
    ((settings.denoiser?.enabled && (controls?.denoise ?? DEFAULT_CONTROLS.denoise)) ? 0.38 : 0) + ((settings.expander?.enabled && (controls?.gate ?? DEFAULT_CONTROLS.gate)) ? 0.18 : 0),
  );
  const rumbleRecoveryRatio = settings.highpass?.enabled ? 0.75 : 0;
  const stereoAmount = Math.max(eqAmount, dynamicsAmount);
  const clarityPenaltyAfter =
    noisePenalty * (1 - noiseRecoveryRatio * dynamicsAmount)
    + rumblePenalty * (1 - rumbleRecoveryRatio * eqAmount)
    + mufflePenaltyAfter
    + stereoPenalty * (1 - 0.70 * stereoAmount)
    + humPenalty * (1 - 0.70 * eqAmount)
    + reverbPenalty * (1 - reverbRecoveryRatio * dynamicsAmount)
    + dynamicsStagePenalty * (1 - 0.70 * dynamicsAmount);
  const clarityAfter = round(
    clamp(10 - clarityPenaltyAfter, 1.5, Math.max(clarityBefore, 9.8)),
    1,
  );

  // 4. Dynamics (0–10): level steadiness before vs after compression/leveler
  const dynRange = Number.isFinite(measured.dynamicRange) ? measured.dynamicRange : 6;
  const dynExcess = Math.max(0, dynRange - 9);
  const dynamicsBefore = round(clamp(10 - dynExcess * 0.42, 2.5, 10), 1);
  const compFactor = effective?.compressor?.enabled
    ? clamp((effective.compressor.ratio - 1) * 0.35 + (effective.compressor.levelerEnabled ? 0.3 : 0), 0, 0.8)
    : 0;
  const dynamicsAfter = round(clamp(10 - dynExcess * (1 - compFactor) * 0.42, dynamicsBefore, Math.max(dynamicsBefore, 9.8)), 1);

  // Weighted overall score (0–10): tonal balance & clarity (78%) dominate perceived voice quality
  const before = round(
    0.42 * balanceBefore + 0.36 * clarityBefore + 0.12 * loudnessBefore + 0.10 * dynamicsBefore,
    1,
  );
  const overallAmount = 0.5 * (eqAmount + dynamicsAmount);
  const confidenceBonus = settings.confidence === "high" ? 0.2 * overallAmount : 0;
  const afterRaw = 0.42 * balanceAfter + 0.36 * clarityAfter + 0.12 * loudnessAfter + 0.10 * dynamicsAfter + confidenceBonus;
  const after = round(clamp(afterRaw, 1.5, 9.9), 1);

  return {
    before,
    after,
    delta: round(after - before, 1),
    boosted: settings.confidence === "high",
    breakdown: {
      balance: { label: "Tonal balance", before: balanceBefore, after: balanceAfter },
      loudness: { label: "Broadcast level", before: loudnessBefore, after: loudnessAfter },
      clarity: { label: "Clarity & noise", before: clarityBefore, after: clarityAfter },
      dynamics: { label: "Dynamics", before: dynamicsBefore, after: dynamicsAfter },
    },
  };
}

// Derives an intuitive, mathematically honest improvement headline from a voice score
// by comparing remaining vocal defects before vs after processing: (10 - before) / (10 - after).
function computeImprovementSummary(score) {
  if (!score || !Number.isFinite(score.before) || !Number.isFinite(score.after)) return null;

  const before = clamp(score.before, 0, 10);
  const after = clamp(score.after, 0, 10);
  const delta = round(after - before, 1);

  const defectBefore = Math.max(0.25, 10 - before);
  const defectAfter = Math.max(0.25, 10 - after);
  const rawMultiplier = defectBefore / defectAfter;
  const multiplier = round(clamp(rawMultiplier, 1, 9.9), 1);
  const percentGain = Math.max(0, Math.round((rawMultiplier - 1) * 100));
  const defectReductionPct = Math.max(0, Math.min(99, Math.round((1 - defectAfter / defectBefore) * 100)));

  const bonusStar = Boolean(score.boosted);

  if (delta <= 0.05 || rawMultiplier < 1.08) {
    return {
      kind: "optimal",
      value: after,
      headline: `${after.toFixed(1)}/10`,
      sublabel: "Studio-ready",
      rank: "STUDIO READY",
      stars: 3,
      bonusStar,
      multiplier: 1,
      percentGain: 0,
      defectReductionPct: 0,
    };
  }

  if (rawMultiplier >= 1.5) {
    const isMax = rawMultiplier >= 2.3 || after >= 9.0;
    return {
      kind: "multiplier",
      value: multiplier,
      headline: `×${multiplier.toFixed(1)}`,
      sublabel: "clearer",
      rank: isMax ? "MAX CLARITY" : "VOICE UPGRADED",
      stars: isMax ? 3 : 2,
      bonusStar,
      multiplier,
      percentGain,
      defectReductionPct,
    };
  }

  const isUpgraded = after >= 8.0;
  return {
    kind: "percent",
    value: percentGain,
    headline: `+${percentGain}%`,
    sublabel: "clearer",
    rank: isUpgraded ? "VOICE UPGRADED" : "VOICE POLISHED",
    stars: isUpgraded ? 2 : 1,
    bonusStar,
    multiplier,
    percentGain,
    defectReductionPct,
  };
}

module.exports = {
  DEFAULT_CONTROLS,
  STAGE_SWITCHES,
  SPECTRUM_FREQS,
  normalizeControls,
  normalizeProfile,
  normalizeMode,
  clamp,
  percentile,
  normalizeEqBands,
  createNarrationSettings,
  scaleSettings,
  mergeMetrics,
  refineSettingsFromProcessed,
  blendSettings,
  computeEqResponseDb,
  computeBeforeAfterCurves,
  computeVoiceScore,
  computeImprovementSummary,
  roomCheckNeeded,
  roomCheckConfirmsEcho,
  humNotchList,
  MAX_HUM_NOTCHES,
};
