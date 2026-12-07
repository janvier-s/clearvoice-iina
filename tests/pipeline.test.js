"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const { analyzePcmBytes } = require("../src/analyzer");
const {
  DEFAULT_CONTROLS,
  createNarrationSettings,
  computeVoiceScore,
} = require("../src/narration-settings");
const { AF_LABEL, RUNTIME_PARAMS, compileLavfiChain, diffLavfiChains } = require("../src/lavfi-compiler");
const { createProfileStore, getProfileKey } = require("../src/profile-store");
const { buildFfmpegSampleArgs } = require("../src/ffmpeg-sampler");

function synthesizeSpeechPcm({ sampleRate = 48000, durationSec = 5, withHum60 = false, withMud = false } = {}) {
  const frames = sampleRate * durationSec;
  const interleaved = new Float32Array(frames * 2);
  let seed = 1337;
  const nextNoise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  for (let i = 0; i < frames; i += 1) {
    const t = i / sampleRate;
    // 4 Hz syllable modulation with brief inter-phrase pauses
    const phraseGate = (t % 1.4) < 1.15 ? 1 : 0;
    const syllable = phraseGate * (0.25 + 0.75 * Math.max(0, Math.sin(2 * Math.PI * 4.2 * t)));
    const f0 = 140 + 12 * Math.sin(2 * Math.PI * 1.1 * t);
    let voice =
      0.14 * Math.sin(2 * Math.PI * f0 * t)
      + 0.11 * Math.sin(2 * Math.PI * f0 * 2 * t)
      + 0.08 * Math.sin(2 * Math.PI * f0 * 3 * t)
      + 0.04 * Math.sin(2 * Math.PI * 1800 * t)
      + 0.02 * Math.sin(2 * Math.PI * 6500 * t) * Math.max(0, Math.sin(2 * Math.PI * 7 * t));

    if (withMud) {
      voice += 0.16 * Math.sin(2 * Math.PI * 220 * t);
    }

    let sample = syllable * voice + 0.004 * nextNoise();
    if (withHum60) {
      sample += 0.04 * Math.sin(2 * Math.PI * 60 * t);
    }

    interleaved[i * 2] = sample;
    interleaved[i * 2 + 1] = sample;
  }

  return new Uint8Array(interleaved.buffer);
}

test("analyzer + narration-settings derives valid settings from synthetic speech", () => {
  const bytes = synthesizeSpeechPcm({ durationSec: 5, withHum60: true, withMud: true });
  const metrics = analyzePcmBytes(bytes, { sampleRate: 48000, channels: 2, maxActiveSeconds: 8 });

  assert.ok(metrics.activeSeconds >= 2.5, `expected activeSeconds >= 2.5, got ${metrics.activeSeconds}`);
  assert.ok(Number.isFinite(metrics.integratedLoudness), "integratedLoudness should be finite");
  assert.equal(metrics.hum.frequency, 60, "should detect 60 Hz hum");

  const settings = createNarrationSettings(metrics, { profile: "broadcast" });
  assert.equal(settings.profile, "broadcast");
  assert.equal(settings.humNotch.enabled, true);

  const score = computeVoiceScore(settings, DEFAULT_CONTROLS);
  assert.ok(score && Number.isFinite(score.before) && Number.isFinite(score.after));

  const warmScore = computeVoiceScore(settings, { ...DEFAULT_CONTROLS, toneDb: -5 });
  const brightScore = computeVoiceScore(settings, { ...DEFAULT_CONTROLS, toneDb: 5 });
  assert.equal(warmScore.after, score.after, "negative toneDb should not change voice score");
  assert.equal(brightScore.after, score.after, "positive toneDb should not change voice score");
});

test("compiled lavfi chain with all stages enabled is accepted by ffmpeg", () => {
  const bytes = synthesizeSpeechPcm({ durationSec: 5, withHum60: true, withMud: true });
  const metrics = analyzePcmBytes(bytes, { sampleRate: 48000, channels: 2 });
  const settings = createNarrationSettings(metrics, { profile: "crisp" });

  // Force all optional stages on to validate every filter's FFmpeg syntax.
  settings.stereoFix = { enabled: true, mode: "mono", reason: "panned" };
  settings.denoiser = { enabled: true, maxReductionDb: 6, overSubtraction: 1.4 };
  settings.expander = { enabled: true, threshold: -46, ratio: 2.0, maxAttenuation: 6, attack: 0.004, release: 0.18 };
  settings.exciter = { enabled: true, mix: 0.12 };
  settings.dynamicEq = {
    mud: { enabled: true, frequency: 220, q: 1.3, threshold: -28, maxReduction: 2.5, ratio: 2.4 },
    harsh: { enabled: true, frequency: 2900, q: 1.6, threshold: -30, maxReduction: 2.0, ratio: 2.4 },
  };
  settings.deesser = { enabled: true, frequency: 6500, threshold: -26, maxReduction: 3.0, ratio: 3.5 };
  settings.compressor = { enabled: true, threshold: -20, ratio: 2.5, attack: 0.018, release: 0.16, knee: 6 };

  const allOnControls = {
    ...DEFAULT_CONTROLS,
    denoise: true,
    exciter: true,
    loudness: true,
    toneDb: 2,
    outputTrimDb: -1,
  };

  const compiled = compileLavfiChain(settings, allOnControls);
  assert.ok(compiled.afValue.startsWith(`${AF_LABEL}:lavfi=[`));
  assert.match(compiled.filterGraph, /alimiter@cv\d+=/);
  assert.ok(compiled.filterGraph.includes("level=0"));

  // Run the generated filter graph through actual ffmpeg to prove syntax validity.
  execFileSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=220:sample_rate=48000:duration=0.25",
    "-af", compiled.filterGraph,
    "-f", "null",
    "-",
  ]);

  // Verify phase-coherent Dry/Wet (50% scales processing smoothly without parallel asplit/amix).
  const blended = compileLavfiChain(settings, { ...allOnControls, dryWet: 0.5 });
  assert.ok(!blended.filterGraph.includes("amix"), "should not use parallel amix (avoids phasing)");
  assert.ok(blended.filterGraph.length > 0);
  assert.notEqual(blended.filterGraph, compiled.filterGraph);
  execFileSync("ffmpeg", [
    "-v", "error",
    "-f", "lavfi",
    "-i", "sine=frequency=220:sample_rate=48000:duration=0.25",
    "-af", blended.filterGraph,
    "-f", "null",
    "-",
  ]);

  // 0% wet keeps the graph running with every stage neutral (no rebuild on the way back).
  const dryOnly = compileLavfiChain(settings, { ...allOnControls, dryWet: 0 });
  assert.deepEqual(dryOnly.stages, []);
  assert.equal(dryOnly.structureKey, compiled.structureKey);
});

test("profile store supports folder and file scoping with file precedence", () => {
  const mem = new Map();
  const fakeFile = {
    exists: (p) => mem.has(p),
    read: (p) => mem.get(p),
    write: (p, v) => mem.set(p, v),
  };

  const store = createProfileStore(fakeFile);
  store.save("/Users/me/Podcasts/ep1.mp4", "folder", { profile: "warm", settings: { v: 1 } });

  const matchEp2 = store.get("/Users/me/Podcasts/ep2.mp4", "folder");
  assert.equal(matchEp2?.scope, "folder");
  assert.equal(matchEp2?.entry?.profile, "warm");

  store.save("/Users/me/Podcasts/ep2.mp4", "file", { profile: "crisp", settings: { v: 2 } });
  const matchEp2Override = store.get("/Users/me/Podcasts/ep2.mp4", "folder");
  assert.equal(matchEp2Override?.scope, "file");
  assert.equal(matchEp2Override?.entry?.profile, "crisp");

  assert.equal(getProfileKey("https://example.com/watch?v=123", "folder"), "url:https://example.com");
});

test("ffmpeg sampler builds expected args", () => {
  const args = buildFfmpegSampleArgs({
    inputPath: "/tmp/talk.mkv",
    outputPath: "/tmp/out.pcm",
    startSec: 42.7,
    durationSec: 12,
    audioStreamIndex: 1,
  });
  assert.deepEqual(args, [
    "-hide_banner",
    "-nostdin",
    "-loglevel",
    "error",
    "-y",
    "-ss",
    "42",
    "-t",
    "12",
    "-i",
    "/tmp/talk.mkv",
    "-vn",
    "-sn",
    "-dn",
    "-map",
    "0:a:1?",
    "-ac",
    "2",
    "-ar",
    "48000",
    "-f",
    "f32le",
    "/tmp/out.pcm",
  ]);
});

function forcedStereoFixAndDeesser(settings) {
  return {
    ...settings,
    deesser: { enabled: true, frequency: 6500, threshold: -35, maxReduction: 4, ratio: 3.5 },
    stereoFix: { enabled: true, mode: "mono", reason: "test" },
  };
}

function settingsFromSynth(opts) {
  const metrics = analyzePcmBytes(synthesizeSpeechPcm(opts), { sampleRate: 48000, channels: 2 });
  return createNarrationSettings(metrics, { profile: "broadcast" });
}

test("knob moves retune the live graph via af-command instead of rebuilding it", () => {
  const settings = settingsFromSynth({ withHum60: true, withMud: true });
  const base = compileLavfiChain(settings, DEFAULT_CONTROLS);
  assert.ok(base.afValue);

  for (const patch of [{ toneDb: 3 }, { toneDb: -2 }, { outputTrimDb: -4 }, { eqAmount: 0.5 }, { dryWet: 0.6 }]) {
    const next = compileLavfiChain(settings, { ...DEFAULT_CONTROLS, ...patch });
    const cmds = diffLavfiChains(base, next);
    assert.ok(Array.isArray(cmds) && cmds.length > 0, `${JSON.stringify(patch)} should be an in-place update`);
    for (const [label, key, value, target] of cmds) {
      assert.equal(label, AF_LABEL.slice(1));
      const name = target.split("@")[0];
      assert.ok(RUNTIME_PARAMS[name]?.includes(key), `${name}:${key} must be a runtime option`);
      assert.ok(next.filterGraph.includes(`${target}=`) && value !== "");
    }
  }

  assert.deepEqual(diffLavfiChains(base, compileLavfiChain(settings, DEFAULT_CONTROLS)), []);
  // Scaling stages out parks them at neutral values instead of changing the graph's shape.
  assert.ok(Array.isArray(diffLavfiChains(base, compileLavfiChain(settings, { ...DEFAULT_CONTROLS, eqAmount: 0 }))));
  // A different analysis is a different shape: must rebuild.
  const other = compileLavfiChain(settingsFromSynth({}), DEFAULT_CONTROLS);
  assert.equal(diffLavfiChains(base, other), null);
  assert.equal(diffLavfiChains(null, base), null);
});

test("every af-command the diff can emit is accepted by ffmpeg at runtime", () => {
  const settings = settingsFromSynth({ withHum60: true, withMud: true });
  const allOn = { ...DEFAULT_CONTROLS, denoise: true, exciter: true, loudness: true, toneDb: 2 };
  const a = compileLavfiChain(forcedStereoFixAndDeesser(settings), allOn);
  const steps = [
    { ...allOn, dynamicsAmount: 0.85, eqAmount: 0.8, toneDb: 3, outputTrimDb: -2 },
    { ...allOn, deesser: false, gate: false, compressor: false, denoise: false, exciter: false, loudness: false },
    { ...allOn, denoiseAmount: 1.6 },
  ];
  const cmds = [];
  let prev = a;
  for (const controls of steps) {
    const next = compileLavfiChain(forcedStereoFixAndDeesser(settings), controls);
    cmds.push(...diffLavfiChains(prev, next));
    prev = next;
  }
  const bypassed = compileLavfiChain(forcedStereoFixAndDeesser(settings), allOn, { bypass: true });
  cmds.push(...diffLavfiChains(prev, bypassed));
  for (const key of ["enable", "mode"]) {
    assert.ok(cmds.some(([, k]) => k === key), `expected a runtime ${key} command`);
  }
  // asendcmd fires each command mid-stream; at verbose level ffmpeg logs one reply per command,
  // with ret 0 ("Success"/"Undefined error: 0") only when the filter accepted it.
  const script = cmds.map(([, key, value, target]) => `${target} ${key} ${value}`).join(", ");
  const { spawnSync } = require("node:child_process");
  const run = spawnSync("ffmpeg", [
    "-v", "verbose", "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=0.5,aformat=channel_layouts=stereo",
    "-af", `asendcmd=c='0.2 [enter] ${script}',${a.filterGraph}`, "-f", "null", "-",
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stderr.split("\n").filter((l) => l.includes("Command reply for command"));
  assert.equal(replies.length, cmds.length);
  const rejected = replies.filter((l) => !/ret:(Success|Undefined error: 0)/.test(l));
  assert.deepEqual(rejected, []);
});

test("ffmpeg sampler can target an absolute stream or an external audio file", () => {
  const args = buildFfmpegSampleArgs({ inputPath: "/tmp/a.mkv", outputPath: "/tmp/o.pcm", streamIndex: 3, audioStreamIndex: 1 });
  assert.deepEqual(args.slice(args.indexOf("-map"), args.indexOf("-map") + 2), ["-map", "0:3"]);
  const ext = buildFfmpegSampleArgs({ inputPath: "/tmp/dub.m4a", outputPath: "/tmp/o.pcm" });
  assert.ok(!ext.includes("-map"));
});

test("profile store keeps entries saved by another IINA window", () => {
  const mem = new Map();
  const fakeFile = { exists: (p) => mem.has(p), read: (p) => mem.get(p), write: (p, v) => mem.set(p, v) };
  const windowA = createProfileStore(fakeFile);
  const windowB = createProfileStore(fakeFile);
  windowA.get("/x/a.mp4", "folder"); // warm A's cache
  windowB.save("/y/b.mp4", "folder", { profile: "warm", settings: {} });
  windowA.save("/x/a.mp4", "folder", { profile: "crisp", settings: {} });
  assert.equal(createProfileStore(fakeFile).get("/y/b.mp4", "folder")?.entry?.profile, "warm");
});

test("dragging Dry/Wet never rebuilds the graph, even with stages that drop out or lack runtime options", () => {
  const base = settingsFromSynth({ withHum60: true, withMud: true });
  // Force a de-esser (no runtime options) and a stereo fix (pan) into the chain.
  const settings = {
    ...base,
    deesser: { enabled: true, frequency: 6500, threshold: -35, maxReduction: 4, ratio: 3.5 },
    stereoFix: { enabled: true, mode: "mono", reason: "test" },
  };
  const controls = { ...DEFAULT_CONTROLS, denoise: true, exciter: true, gate: true, loudness: true };
  let prev = compileLavfiChain(settings, { ...controls, dryWet: 1 });
  assert.ok(prev.filters.some((f) => f.name === "deesser"));
  for (const w of [0.9, 0.6, 0.3, 0.1, 0.04, 0.01, 0.2, 0.7, 1]) {
    const next = compileLavfiChain(settings, { ...controls, dryWet: w });
    const cmds = diffLavfiChains(prev, next);
    assert.ok(Array.isArray(cmds), `dryWet ${prev.effective && w} should retune in place`);
    for (const [, key, , target] of cmds) {
      assert.ok(RUNTIME_PARAMS[target.split("@")[0]]?.includes(key), `${target}:${key} must be a runtime option`);
    }
    prev = next;
  }
  // Near-dry, scaled-out stages are parked at neutral values.
  const nearDry = compileLavfiChain(settings, { ...controls, dryWet: 0.01 });
  const comp = nearDry.filters.find((f) => f.name === "acompressor");
  if (comp) assert.equal(comp.params.find(([k]) => k === "ratio")[1], 1);
  // Fully dry keeps the graph running with every stage neutral.
  const dry = compileLavfiChain(settings, { ...controls, dryWet: 0 });
  assert.deepEqual(dry.stages, []);
  assert.ok(Array.isArray(diffLavfiChains(prev, dry)));
});

test("stage switches, denoise strength and A/B bypass retune in place, never rebuild", () => {
  const settings = forcedStereoFixAndDeesser(settingsFromSynth({ withHum60: true, withMud: true }));
  let prev = compileLavfiChain(settings, DEFAULT_CONTROLS);
  const patches = [
    { deesser: false }, { deesser: true }, { gate: false }, { compressor: false }, { dynamicEq: false },
    { denoise: false }, { denoise: true, denoiseAmount: 0.5 }, { denoiseAmount: 1.6 }, { exciter: true },
    { loudness: true }, { eqAmount: 0 }, { dynamicsAmount: 0 }, { dryWet: 0 }, { dryWet: 1 },
  ];
  let controls = { ...DEFAULT_CONTROLS };
  for (const patch of patches) {
    controls = { ...controls, ...patch };
    const next = compileLavfiChain(settings, controls);
    assert.ok(Array.isArray(diffLavfiChains(prev, next)), `${JSON.stringify(patch)} should retune in place`);
    prev = next;
  }
  // A/B bypass: same shape, nothing active, de-esser off via its enable switch, stereo untouched.
  const bypass = compileLavfiChain(settings, controls, { bypass: true });
  assert.ok(Array.isArray(diffLavfiChains(prev, bypass)));
  assert.deepEqual(bypass.stages, []);
  assert.ok(bypass.filterGraph.includes("enable=0") && bypass.filterGraph.includes("mode=lr>lr"));
  assert.ok(Array.isArray(diffLavfiChains(bypass, prev)));
  // Switching the de-esser off uses enable, keeping its fixed strength options.
  const noDeess = compileLavfiChain(settings, { ...DEFAULT_CONTROLS, deesser: false });
  const cmds = diffLavfiChains(compileLavfiChain(settings, DEFAULT_CONTROLS), noDeess);
  assert.deepEqual(cmds.filter(([, , , t]) => t.startsWith("deesser")).map(([, k, v]) => `${k}=${v}`), ["enable=0"]);
});

test("denoise strength scales the recommended reduction", () => {
  const settings = settingsFromSynth({ withHum60: true, withMud: true });
  assert.ok(settings.denoiser.enabled);
  const nr = (amount) => Number(compileLavfiChain(settings, { ...DEFAULT_CONTROLS, dryWet: 1, denoiseAmount: amount })
    .filters.find((f) => f.name === "afftdn").params.find(([k]) => k === "nr")[1]);
  assert.ok(nr(0.5) < nr(1) && nr(1) < nr(1.6));
});
