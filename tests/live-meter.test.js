"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const {
  METER_LABEL,
  buildMeterGraph,
  buildMeterAfValue,
  isSafeMeterPath,
  MeterDecoder,
  bytesToText,
} = require("../src/live-meter");
const { analyzeStereoSegments } = require("../src/analyzer");
const { createNarrationSettings } = require("../src/narration-settings");

const RATE = 48000;

// Speech-like stereo: syllable bursts with harmonics, a slightly different right channel,
// a quiet noise floor and a short room tail, so every analysis path has something to read.
function synthStereo(seconds) {
  const frames = Math.round(seconds * RATE);
  const out = new Float32Array(frames * 2);
  let seed = 4242;
  const noise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  let tail = 0;
  for (let i = 0; i < frames; i += 1) {
    const t = i / RATE;
    const voiced = (t % 1.3) < 0.9 ? 1 : 0;
    tail = voiced ? 1 : tail * Math.exp(-6.9 / (0.25 * RATE));
    const env = (0.3 + 0.7 * Math.max(0, Math.sin(2 * Math.PI * 4.1 * t))) * (voiced || tail);
    const f0 = 150 + 15 * Math.sin(2 * Math.PI * 0.9 * t);
    const voice = 0.12 * Math.sin(2 * Math.PI * f0 * t) + 0.08 * Math.sin(2 * Math.PI * 2 * f0 * t)
      + 0.05 * Math.sin(2 * Math.PI * 3 * f0 * t) + 0.03 * Math.sin(2 * Math.PI * 1900 * t)
      + 0.02 * noise() * Math.max(0, Math.sin(2 * Math.PI * 6 * t));
    const floor = 0.0008 * noise();
    out[i * 2] = env * voice + floor;
    out[i * 2 + 1] = 0.8 * env * voice + floor + 0.01 * env * Math.sin(2 * Math.PI * 700 * t);
  }
  return out;
}

function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clearvoice-meter-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Runs the meter graph exactly as mpv would (first pad in, [cvout] out) through ffmpeg.
function runMeter(dir, samples) {
  const input = path.join(dir, "in.f32");
  const meterFile = path.join(dir, "meter.txt");
  fs.writeFileSync(input, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  try {
    execFileSync("ffmpeg", [
      "-hide_banner", "-v", "error", "-y",
      "-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", input,
      "-filter_complex", `[0]${buildMeterGraph(meterFile)}`,
      "-map", "[cvout]", "-f", "null", "-",
    ], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    throw new Error(`ffmpeg rejected the meter graph: ${String(err.stderr || err.message).trim()}`);
  }
  return fs.readFileSync(meterFile, "utf8");
}

// The meter starts a little after the input (resampler warm-up); find where.
function findShift(decoded, reference) {
  let best = { error: Infinity, shift: 0 };
  for (let shift = 0; shift < 12000; shift += 1) {
    let error = 0;
    for (let t = 0; t < 20000; t += 17) error += Math.abs(decoded[2 * t] - reference[2 * (t + shift)]);
    if (error < best.error) best = { error, shift };
  }
  return best.shift;
}

test("the meter graph hands back the stereo samples, rounded to 15 bits, through ffmpeg", () => {
  withTmpDir((dir) => {
    const reference = synthStereo(6);
    const decoder = new MeterDecoder();
    decoder.pushText(runMeter(dir, reference));
    decoder.flush();
    const segments = decoder.snapshot();
    assert.equal(segments.length, 1, "one uninterrupted stretch");
    const { samples, frames } = segments[0];
    assert.ok(frames / RATE > 5.7, `heard ${frames / RATE} s of 6 s`);

    const shift = findShift(samples, reference);
    let maxError = 0;
    let maxLeftRightGap = 0;
    for (let t = 0; t < frames; t += 1) {
      for (const c of [0, 1]) maxError = Math.max(maxError, Math.abs(samples[2 * t + c] - reference[2 * (t + shift) + c]));
      maxLeftRightGap = Math.max(maxLeftRightGap, Math.abs(samples[2 * t] - samples[2 * t + 1]));
    }
    // 15-bit transport: within half a step (0.5 / 16383), plus float32 storage.
    assert.ok(maxError <= 0.5 / 16383 + 1e-7, `max sample error ${maxError}`);
    assert.ok(maxLeftRightGap > 0.01, "left and right stay distinct");
  });
});

test("listening gives the same analysis as reading the file with ffmpeg", () => {
  withTmpDir((dir) => {
    const reference = synthStereo(10);
    const decoder = new MeterDecoder();
    decoder.pushText(runMeter(dir, reference));
    decoder.flush();
    const live = decoder.snapshot()[0];
    const shift = findShift(live.samples, reference);
    const aligned = { samples: reference.subarray(shift * 2, (shift + live.frames) * 2), frames: live.frames };

    const options = { sampleRate: RATE, maxActiveSeconds: 12 };
    const fromFile = analyzeStereoSegments([aligned], options);
    const fromMeter = analyzeStereoSegments([live], options);
    assert.ok(Math.abs(fromFile.integratedLoudness - fromMeter.integratedLoudness) < 0.01);
    assert.equal(fromMeter.fundamentalHz, fromFile.fundamentalHz);
    assert.deepEqual(fromMeter.reverb, fromFile.reverb);

    const a = createNarrationSettings(fromFile, { profile: "broadcast" });
    const b = createNarrationSettings(fromMeter, { profile: "broadcast" });
    assert.deepEqual(b.eqBands.map((x) => x.gain), a.eqBands.map((x) => x.gain));
    assert.equal(b.compressor.enabled, a.compressor.enabled);
    assert.equal(b.stereoFix.enabled, a.stereoFix.enabled);
  });
});

test("reading the meter file in arbitrary chunks decodes the same samples", () => {
  withTmpDir((dir) => {
    const text = runMeter(dir, synthStereo(3));
    const whole = new MeterDecoder();
    whole.pushText(text);
    const chunked = new MeterDecoder();
    for (let i = 0; i < text.length; i += 997) chunked.pushText(text.slice(i, i + 997));
    assert.equal(chunked.sampleCount, whole.sampleCount);
    assert.deepEqual(chunked.snapshot()[0].samples, whole.snapshot()[0].samples);
  });
});

test("a rewritten meter file read from the middle restarts cleanly without duplicating audio", () => {
  withTmpDir((dir) => {
    const first = runMeter(dir, synthStereo(3));
    const second = runMeter(dir, synthStereo(2));
    const decoder = new MeterDecoder();
    decoder.pushText(first);
    const heardBefore = decoder.sampleCount;

    // Graph rebuilt (pause/seek): the file now holds `second`, but the reader resumes at
    // its old byte offset, landing mid-file.
    decoder.pushText(second.slice(Math.floor(second.length / 2)));
    assert.equal(decoder.needsRestart, true);
    // The frame still pending when the old file ended gets decoded, then trimmed as the
    // stretch's last (possibly short) frame: nothing from the rewritten file is kept.
    assert.equal(decoder.sampleCount, heardBefore);

    decoder.restart();
    decoder.pushText(second);
    decoder.flush();
    const segments = decoder.snapshot();
    assert.equal(segments.length, 2);
    assert.ok(Math.abs(segments[1].frames / RATE - 2) < 0.2, `second stretch ${segments[1].frames / RATE} s`);
  });
});

test("meter paths that would break the filter graph are refused", () => {
  assert.equal(isSafeMeterPath("/Users/a/Library/Application Support/x/meter.txt"), true);
  for (const bad of ["relative.txt", "/tmp/it's.txt", "/tmp/a:b.txt", "/tmp/a,b.txt", "/tmp/a[1].txt", "/tmp/a;b.txt"]) {
    assert.equal(isSafeMeterPath(bad), false, bad);
    assert.throws(() => buildMeterGraph(bad));
  }
  const value = buildMeterAfValue("/tmp/meter.txt");
  const match = /^(@[\w-]+):lavfi=graph=%(\d+)%(.*)$/s.exec(value);
  assert.ok(match);
  assert.equal(match[1], METER_LABEL);
  assert.equal(Number(match[2]), match[3].length, "mpv length prefix matches the graph");
});

test("meter file bytes decode as text in chunks", () => {
  const text = "frame:0    pts:0\nlavfi.astats.1.Max_level=4123456.654321\n".repeat(5000);
  const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0));
  assert.equal(bytesToText(bytes), text);
  assert.equal(bytesToText(undefined), "");
});
