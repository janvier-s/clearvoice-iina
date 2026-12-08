"use strict";

// Live listening without an ffmpeg binary.
//
// IINA ships FFmpeg's libraries (libavfilter) but not the ffmpeg program, and a plugin
// cannot read the player's audio directly. So ClearVoice puts a measuring branch in the
// player's own audio filter chain while the video plays and gets the exact samples back
// out through filter metadata:
//
//   1. The branch is split into COPIES copies; copy k drops its first k samples.
//   2. amerge stacks them (L0 R0 L1 R1 ...) and aresample with filter_size=0 keeps every
//      COPIES-th sample without filtering, so channel pair k at step m holds the stereo
//      sample at time COPIES*m + k.
//   3. aeval packs each pair into one double: q(L) + q(R)/1e6, q(x) = round((x+1)*5e5),
//      plus an offset by position in a 3-value frame (+4e6, +2e6, 0).
//   4. astats on 3-value frames reports Max (always value 0), Min (always value 2) and the
//      mean (which gives value 1), and ametadata prints them to a text file.
//
// Cost is set by how many values astats reports (about 3 us each), so packing two samples
// per value and three values per frame keeps it near 15% of one core while listening.
// Samples come back quantized to 2e-6 (about -114 dBFS), well under any recording's floor.
//
// The audio the viewer hears passes through the branch's first asplit output untouched.

const METER_LABEL = "@clearvoice-meter";
const METER_RATE = 48000;
const METER_COPIES = 16;
const VALUES_PER_FRAME = 3;
const POSITION_OFFSETS = [4e6, 2e6, 0];
const QUANT = 5e5;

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
  const offset = `${POSITION_OFFSETS[0]}*eq(mod(n\\,3)\\,0)+${POSITION_OFFSETS[1]}*eq(mod(n\\,3)\\,1)`;
  const exprs = [];
  for (let j = 0; j < K; j += 1) {
    exprs.push(`round((val(${2 * j})+1)*${QUANT})+round((val(${2 * j + 1})+1)*${QUANT})*1e-6+${offset}`);
  }
  parts.push(
    `${merged}amerge=inputs=${K}`
    + `,aresample=${METER_RATE / K}:filter_size=0:phase_shift=0`
    + `,aeval='${exprs.join("|")}':c=${K}c`
    + `,asetnsamples=n=${VALUES_PER_FRAME}:p=0`
    + ",astats=metadata=1:reset=1:measure_overall=none:measure_perchannel=DC_offset+Min_level+Max_level"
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

function unpackValue(value, out, index) {
  let hi = Math.floor(value);
  let lo = Math.round((value - hi) * 1e6);
  if (lo >= 1e6) {
    hi += 1;
    lo -= 1e6;
  } else if (lo < 0) {
    hi -= 1;
    lo += 1e6;
  }
  out[index] = hi / QUANT - 1;
  out[index + 1] = lo / QUANT - 1;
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
        ? { number: Number(match[1]), pts: Number(match[2]), values: new Array(this.copies * 3), count: 0 }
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
    if (!(channel >= 0 && channel < this.copies)) return;
    const measure = key.slice(dot2 + 1);
    const slot = measure === "Max_level" ? 0 : measure === "Min_level" ? 1 : measure === "DC_offset" ? 2 : -1;
    if (slot < 0) return;
    const value = Number(line.slice(eq + 1));
    if (!Number.isFinite(value)) return;
    const index = channel * 3 + slot;
    if (this.frame.values[index] === undefined) this.frame.count += 1;
    this.frame.values[index] = value;
  }

  finishFrame() {
    const frame = this.frame;
    this.frame = null;
    if (!frame || frame.count !== this.copies * 3) return;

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
    for (let j = 0; j < K; j += 1) {
      const max = frame.values[j * 3];
      const min = frame.values[j * 3 + 1];
      const mean = frame.values[j * 3 + 2];
      const packed = [
        max - POSITION_OFFSETS[0],
        3 * mean - max - min - POSITION_OFFSETS[1],
        min - POSITION_OFFSETS[2],
      ];
      for (let p = 0; p < VALUES_PER_FRAME; p += 1) {
        const t = start + p * K + j;
        unpackValue(packed[p], out, t * 2);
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
