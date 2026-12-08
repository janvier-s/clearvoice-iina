"use strict";

// Live listening without an ffmpeg binary.
//
// IINA ships FFmpeg's libraries (libavfilter) but not the ffmpeg program, and a plugin
// cannot read the player's audio directly. So ClearVoice puts a measuring branch in the
// player's own audio filter chain while the video plays and gets the samples back
// out through filter metadata:
//
//   1. The branch is split into COPIES copies; copy k drops its first k samples.
//   2. amerge stacks them (L0 R0 L1 R1 ...) and aresample with filter_size=0 keeps every
//      COPIES-th sample without filtering, so channel pair k at step m holds the stereo
//      sample at time COPIES*m + k.
//   3. aeval packs every three of those 2*COPIES samples into one integer,
//      q(a)*2^30 + q(b)*2^15 + q(c) with q(x) = round(x*16383) + 16384 (15 bits each),
//      plus a large offset set by the value's position in a 6-value frame (FRAME_OFFSETS).
//   4. astats on 6-value frames reports six exact linear measures: min and max level, the
//      mean, and the min, max and mean absolute difference between neighbours. The offsets
//      fix which value is smallest/largest, which neighbour gap is smallest/largest and the
//      sign of every gap, so the six measures solve for the six values exactly (integers
//      under 2^50, so %f printing and the divisions by 6 and 5 round back losslessly).
//      ametadata prints them to a text file.
//
// astats costs a fixed ~10-25 us per channel per frame (it recomputes an 8192-bin entropy
// every frame, whatever is measured), so the cost is set by how many channel-frames carry
// the audio: 18 samples per channel-frame here. threads=1 keeps it from waking a thread
// pool for every tiny frame.
// Samples come back quantized to 15 bits (step 6e-5, about -84 dBFS; rounding noise near
// -95 dBFS), under the noise floor of the material ClearVoice is meant for.
//
// The audio the viewer hears passes through the branch's first asplit output untouched.

const METER_LABEL = "@clearvoice-meter";
const METER_RATE = 48000;
// aresample only picks samples exactly (filter_size=0) for power-of-two ratios.
const METER_COPIES = 16;
const VALUES_PER_FRAME = 6;
const SAMPLES_PER_VALUE = 3;
const QUANT = 16383;
const QZERO = 16384;
const B15 = 2 ** 15;
const B30 = 2 ** 30;
const SPAN = 2 ** 45;
// Offsets (in SPANs) by position in the frame. Every value spans less than one SPAN, so:
// value 0 is always the minimum and value 5 the maximum; neighbour gaps are
// +3, -1, +3, -3, +5 SPANs give or take one, so gap 2 is always the smallest and gap 5
// the largest, and every gap's sign is known.
const FRAME_OFFSETS = [0, 3, 2, 5, 2, 7];

// Values per step: 2*copies samples, three per value (the last value may carry fewer).
function meterChannels(copies) {
  if (!Number.isInteger(copies) || copies < 2) throw new Error(`Bad meter copies: ${copies}`);
  return Math.ceil((2 * copies) / SAMPLES_PER_VALUE);
}

// lavfi option values here are single-quoted; these characters would end or split them.
const UNSAFE_PATH = /['\\:,;[\]\n\r]/;

function isSafeMeterPath(path) {
  return typeof path === "string" && path.startsWith("/") && !UNSAFE_PATH.test(path);
}

/**
 * The lavfi graph for mpv's `af` (first input and the [cvout] output are the graph's pads).
 * The measuring branch ends in anullsink, so only [cvout] reaches the speakers.
 */
function buildMeterGraph(outputPath, copies = METER_COPIES) {
  if (!isSafeMeterPath(outputPath)) throw new Error(`Unsafe meter path: ${outputPath}`);
  const K = copies;
  const channels = meterChannels(K);
  const parts = [];
  let splits = "";
  let merged = "";
  for (let k = 0; k < K; k += 1) {
    splits += `[cvt${k}]`;
    merged += `[cvd${k}]`;
  }
  parts.push("asplit[cvout][cvm]");
  parts.push(`[cvm]aresample=${METER_RATE},aformat=sample_fmts=dblp:channel_layouts=stereo,asplit=${K}${splits}`);
  for (let k = 0; k < K; k += 1) {
    parts.push(k === 0
      ? "[cvt0]anull[cvd0]"
      : `[cvt${k}]atrim=start_sample=${k},asetpts=PTS-STARTPTS[cvd${k}]`);
  }
  const offsetTerms = FRAME_OFFSETS
    .map((units, position) => (units ? `${units}*eq(mod(n\\,${VALUES_PER_FRAME})\\,${position})` : ""))
    .filter(Boolean);
  const offset = `${SPAN}*(${offsetTerms.join("+")})`;
  const q = (sample) => `(round(clip(val(${sample})\\,-1\\,1)*${QUANT})+${QZERO})`;
  const exprs = [];
  for (let j = 0; j < channels; j += 1) {
    const i = SAMPLES_PER_VALUE * j;
    const slot = (sample) => (sample < 2 * K ? q(sample) : String(QZERO));
    exprs.push(`${slot(i)}*${B30}+${slot(i + 1)}*${B15}+${slot(i + 2)}+${offset}`);
  }
  parts.push(
    `${merged}amerge=inputs=${K}`
    + `,aresample=${METER_RATE / K}:filter_size=0:phase_shift=0`
    + `,aeval='${exprs.join("|")}'` // one output channel per expression
    + `,asetnsamples=n=${VALUES_PER_FRAME}:p=0`
    + ",astats=threads=1:metadata=1:reset=1:measure_overall=none:measure_perchannel=DC_offset+Min_level+Max_level+Min_difference+Max_difference+Mean_difference"
    + `,ametadata=mode=print:file='${outputPath}'`
    + ",anullsink",
  );
  return parts.join(";");
}

/** mpv `af` value with length-prefixed quoting, so mpv never unescapes the graph. */
function buildMeterAfValue(outputPath, copies = METER_COPIES) {
  const graph = buildMeterGraph(outputPath, copies);
  return `${METER_LABEL}:lavfi=graph=%${graph.length}%${graph}`;
}

// The three samples packed in one value (offset already removed), in order.
function unpackValue(value, out3) {
  const a = Math.floor(value / B30);
  const rest = value - a * B30;
  const b = Math.floor(rest / B15);
  out3[0] = (a - QZERO) / QUANT;
  out3[1] = (b - QZERO) / QUANT;
  out3[2] = (rest - b * B15 - QZERO) / QUANT;
}

// astats measures read per channel, by slot.
const MEASURE_SLOTS = {
  Min_level: 0,
  Max_level: 1,
  DC_offset: 2,
  Min_difference: 3,
  Max_difference: 4,
  Mean_difference: 5,
};
const MEASURES = 6;

/**
 * The six packed values of one channel's frame from its astats measures (see FRAME_OFFSETS):
 *   v0 = min, v5 = max, v5 - v4 = max gap, v1 - v2 = min gap,
 *   sum = 6 * mean, and the sum of |gaps| = 5 * mean gap = -v0 + 2v1 - 2v2 + 2v3 - 2v4 + v5.
 */
function solveFrame(values, base) {
  const v0 = values[base];
  const v5 = values[base + 1];
  const sum = Math.round(values[base + 2] * VALUES_PER_FRAME);
  const minGap = values[base + 3];
  const v4 = v5 - values[base + 4];
  const gapSum = Math.round(values[base + 5] * (VALUES_PER_FRAME - 1));
  const v3 = (gapSum + v0 - v5 + 2 * v4 - 2 * minGap) / 2;
  const v1PlusV2 = sum - v0 - v3 - v4 - v5;
  return [v0, (v1PlusV2 + minGap) / 2, (v1PlusV2 - minGap) / 2, v3, v4, v5];
}

function growFloat(array, needed) {
  if (array.length >= needed) return array;
  const next = new Float32Array(Math.max(needed, array.length * 2, 65536));
  next.set(array);
  return next;
}

/**
 * Streaming decoder for the metadata file. Feed it text as the file grows; it keeps
 * contiguous stretches ("segments") of interleaved stereo samples. A restarted filter
 * graph (pause, seek, audio change) rewrites the file from frame 0; any frame that does
 * not continue the current stretch exactly (frame number and timestamp) ends it, and
 * `needsRestart` tells the caller to read the file again from the start.
 */
class MeterDecoder {
  constructor(copies = METER_COPIES) {
    this.copies = copies;
    this.channels = meterChannels(copies);
    this.unpacked = new Float64Array(SAMPLES_PER_VALUE);
    this.segments = [];
    this.pendingText = "";
    this.needsRestart = false;
    this.current = null;
    this.frame = null;
    this.lastFrameNumber = -1;
    this.lastPts = null;
  }

  // Start of a fresh read of the file (graph restarted): drop partial state.
  restart() {
    this.closeSegment();
    this.pendingText = "";
    this.frame = null;
    this.lastFrameNumber = -1;
    this.lastPts = null;
    this.needsRestart = false;
  }

  // The last frame of a stretch can be short (end of stream, graph torn down), which breaks
  // the Max/Min/mean decoding; dropping it costs 1 ms of audio.
  closeSegment() {
    if (this.current) this.current.length = Math.max(0, this.current.length - VALUES_PER_FRAME * this.copies);
    if (this.current && this.current.length > 0) {
      this.segments.push({ samples: this.current.samples.subarray(0, this.current.length * 2), frames: this.current.length });
    }
    this.current = null;
  }

  // Samples (per channel) decoded so far, across segments.
  get sampleCount() {
    let total = this.current ? this.current.length : 0;
    for (const segment of this.segments) total += segment.frames;
    return total;
  }

  get seconds() {
    return this.sampleCount / METER_RATE;
  }

  // Completed segments plus the one being filled, as { samples: interleaved, frames }.
  snapshot() {
    const all = this.segments.slice();
    if (this.current && this.current.length > 0) {
      all.push({ samples: this.current.samples.subarray(0, this.current.length * 2), frames: this.current.length });
    }
    return all;
  }

  pushText(text) {
    if (!text) return;
    const combined = this.pendingText + text;
    const lastNewline = combined.lastIndexOf("\n");
    if (lastNewline < 0) {
      this.pendingText = combined;
      return;
    }
    this.pendingText = combined.slice(lastNewline + 1);
    const lines = combined.slice(0, lastNewline).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (this.needsRestart) return;
      this.pushLine(lines[i]);
    }
  }

  // Call when no more text will arrive for the current file (listening finished).
  flush() {
    if (this.pendingText) {
      this.pushLine(this.pendingText);
      this.pendingText = "";
    }
    this.finishFrame();
    this.closeSegment();
  }

  pushLine(line) {
    if (line.startsWith("frame:")) {
      this.finishFrame();
      const match = /^frame:(\d+)\s+pts:(-?\d+)/.exec(line);
      this.frame = match
        ? { number: Number(match[1]), pts: Number(match[2]), values: new Array(this.channels * MEASURES), count: 0 }
        : null;
      return;
    }
    if (!this.frame) return;
    const eq = line.indexOf("=");
    if (eq < 0) return;
    // lavfi.astats.<channel>.<Measure>=<value>
    const key = line.slice(0, eq);
    const dot2 = key.lastIndexOf(".");
    const dot1 = key.lastIndexOf(".", dot2 - 1);
    const channel = Number(key.slice(dot1 + 1, dot2)) - 1;
    if (!(channel >= 0 && channel < this.channels)) return;
    const measure = key.slice(dot2 + 1);
    const slot = MEASURE_SLOTS[measure];
    if (slot === undefined) return;
    const value = Number(line.slice(eq + 1));
    if (!Number.isFinite(value)) return;
    const index = channel * MEASURES + slot;
    if (this.frame.values[index] === undefined) this.frame.count += 1;
    this.frame.values[index] = value;
  }

  finishFrame() {
    const frame = this.frame;
    this.frame = null;
    if (!frame || frame.count !== this.channels * MEASURES) return;

    const continues = this.lastFrameNumber >= 0
      && frame.number === this.lastFrameNumber + 1
      && frame.pts === this.lastPts + VALUES_PER_FRAME;
    if (!continues) {
      if (frame.number !== 0) {
        // Read from the middle of a rewritten file: start over from its beginning.
        this.closeSegment();
        this.needsRestart = true;
        return;
      }
      this.closeSegment();
    }
    if (!this.current) this.current = { samples: new Float32Array(65536), length: 0 };

    const K = this.copies;
    const start = this.current.length;
    const needed = (start + VALUES_PER_FRAME * K) * 2;
    this.current.samples = growFloat(this.current.samples, needed);
    const out = this.current.samples;
    for (let j = 0; j < this.channels; j += 1) {
      const packed = solveFrame(frame.values, j * MEASURES);
      for (let p = 0; p < VALUES_PER_FRAME; p += 1) {
        unpackValue(packed[p] - FRAME_OFFSETS[p] * SPAN, this.unpacked);
        // Sample i of a step is channel (i & 1) of copy (i >> 1), heard at time p*K + copy.
        for (let s = 0; s < SAMPLES_PER_VALUE; s += 1) {
          const i = SAMPLES_PER_VALUE * j + s;
          if (i >= 2 * K) break;
          out[(start + p * K + (i >> 1)) * 2 + (i & 1)] = this.unpacked[s];
        }
      }
    }
    this.current.length = start + VALUES_PER_FRAME * K;
    this.lastFrameNumber = frame.number;
    this.lastPts = frame.pts;
  }
}

/** Bytes from IINA's FileHandle (ASCII text) to a string, in chunks to stay under arg limits. */
function bytesToText(bytes) {
  if (!bytes || bytes.length === 0) return "";
  let text = "";
  const CHUNK = 32768;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + CHUNK)));
  }
  return text;
}

module.exports = {
  METER_LABEL,
  METER_RATE,
  METER_COPIES,
  isSafeMeterPath,
  buildMeterGraph,
  buildMeterAfValue,
  MeterDecoder,
  bytesToText,
};
