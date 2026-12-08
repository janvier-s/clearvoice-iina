"use strict";

// Pure-JS port of ClearVoice's NarrationAnalyzerProcessor for offline PCM buffers.
// Computes 48-band LTASS spectrum, K-weighted LUFS, F0 pitch, 50/60 Hz hum probes,
// stereo balance/phase correlation, noise floor, dynamic range, mud/harsh bursts, and sibilance.

const EPSILON = 1e-12;
const FFT_SIZE = 4096;
const FFT_HALF = FFT_SIZE / 2;
const FFT_HOP = FFT_SIZE / 2;
const SILENCE_OPEN_POWER = 6.31e-6; // ~ -52 dBFS
const SILENCE_CLOSE_POWER = 2.51e-6; // ~ -56 dBFS
const SILENCE_HANGOVER_SECONDS = 0.35;
const SILENCE_ARM_SECONDS = 0.05;
const BAND_COUNT = 48;
const BLOCK_SIZE = 128;

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value));
}

function powerToDb(power) {
  return 10 * Math.log10(Math.max(EPSILON, power));
}

function quantileFromSorted(sorted, count, fraction) {
  if (count === 0) return Number.NaN;
  const position = clamp(fraction, 0, 1) * (count - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const mix = position - lower;
  return sorted[lower] * (1 - mix) + sorted[upper] * mix;
}

function biquadCoefficients(type, frequency, sampleRate, q = 0.707, gainDb = 0, shelfSlope = 1) {
  const omega = (2 * Math.PI * frequency) / sampleRate;
  const cosine = Math.cos(omega);
  const sine = Math.sin(omega);
  let b0;
  let b1;
  let b2;
  let a0;
  let a1;
  let a2;

  if (type === "lowpass") {
    const alpha = sine / (2 * q);
    b0 = (1 - cosine) / 2;
    b1 = 1 - cosine;
    b2 = b0;
    a0 = 1 + alpha;
    a1 = -2 * cosine;
    a2 = 1 - alpha;
  } else if (type === "highpass") {
    const alpha = sine / (2 * q);
    b0 = (1 + cosine) / 2;
    b1 = -(1 + cosine);
    b2 = b0;
    a0 = 1 + alpha;
    a1 = -2 * cosine;
    a2 = 1 - alpha;
  } else {
    const amplitude = 10 ** (gainDb / 40);
    const alpha = (sine / 2) * Math.sqrt((amplitude + 1 / amplitude) * (1 / shelfSlope - 1) + 2);
    const shelfTerm = 2 * Math.sqrt(amplitude) * alpha;
    b0 = amplitude * ((amplitude + 1) + (amplitude - 1) * cosine + shelfTerm);
    b1 = -2 * amplitude * ((amplitude - 1) + (amplitude + 1) * cosine);
    b2 = amplitude * ((amplitude + 1) + (amplitude - 1) * cosine - shelfTerm);
    a0 = (amplitude + 1) - (amplitude - 1) * cosine + shelfTerm;
    a1 = 2 * ((amplitude - 1) - (amplitude + 1) * cosine);
    a2 = (amplitude + 1) - (amplitude - 1) * cosine - shelfTerm;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
  };
}

class StereoBiquad {
  constructor(type, frequency, sampleRate, q = 0.707, gainDb = 0) {
    const c = biquadCoefficients(type, frequency, sampleRate, q, gainDb);
    this.b0 = c.b0;
    this.b1 = c.b1;
    this.b2 = c.b2;
    this.a1 = c.a1;
    this.a2 = c.a2;
    this.x1 = new Float64Array(2);
    this.x2 = new Float64Array(2);
    this.y1 = new Float64Array(2);
    this.y2 = new Float64Array(2);
  }

  reset() {
    this.x1.fill(0);
    this.x2.fill(0);
    this.y1.fill(0);
    this.y2.fill(0);
  }

  process(value, channel) {
    const output = this.b0 * value
      + this.b1 * this.x1[channel]
      + this.b2 * this.x2[channel]
      - this.a1 * this.y1[channel]
      - this.a2 * this.y2[channel];
    this.x2[channel] = this.x1[channel];
    this.x1[channel] = value;
    this.y2[channel] = this.y1[channel];
    this.y1[channel] = output;
    return output;
  }
}

// Room decay: after a phrase ends abruptly, how fast does the 500-4000 Hz band
// die away? Measured on a 5 ms envelope as the -6 to -18 dB part of the decay
// extrapolated to 60 dB (the first few dB are mostly the direct sound stopping).
// Only clean offsets count: a local peak that falls by 18 dB within 300 ms with
// nothing louder just before it. (A stricter -10/-25 dB window read rooms just as
// well but found too few phrase ends to decide within a 4 s analysis.) Speech can fade slowly by itself but can never
// die faster than the room lets it, so the fast end of the distribution (p25)
// is the room: dry speech reads ~0.1 s, a 0.6 s room ~0.5 s.
// Two things used to fake a room. A steady floor in the band (buzz, fan) makes
// a fade flatten out as it nears the floor, so the floor's power is taken off
// before timing. And a phrase that dips and picks up again before it stops was
// timed as one long decay, so a fall that climbs back up is not an offset.
const DECAY_BLOCK_SECONDS = 0.005;
const DECAY_LOOKAHEAD_BLOCKS = 60; // 300 ms
const DECAY_PRE_BLOCKS = 20; // the peak must be the loudest of the last 100 ms
const DECAY_RING = 128;
const DECAY_MIN_PEAK_DB = -50;
const DECAY_FROM_DB = 6;
const DECAY_TO_DB = 18;
const DECAY_MAX_EVENTS = 400;
const DECAY_MAX_REBOUND_DB = 12; // a new syllable, not the envelope wobbling (6-8 dB lost real offsets)
// Floor = a low percentile of the band level. Echo never sits that low for
// long, so in a room this stays well under the tails and barely changes them.
const DECAY_FLOOR_MIN_DB = -140;
const DECAY_FLOOR_BINS = 140; // 1 dB each, -140 to 0 dBFS
const DECAY_FLOOR_PERCENTILE = 0.03;
const DECAY_FLOOR_MIN_BLOCKS = 200; // 1 s before trusting it
const DECAY_FLOOR_HALF_LIFE_BLOCKS = 2000; // forget the floor over ~10 s

class DecayTracker {
  constructor(rate) {
    this.highpass = new StereoBiquad("highpass", 500, rate, 0.707);
    this.lowpass = new StereoBiquad("lowpass", 4000, rate, 0.707);
    this.blockSamples = Math.max(1, Math.round(rate * DECAY_BLOCK_SECONDS));
    this.ring = new Float64Array(DECAY_RING);
    this.floorHistogram = new Float64Array(DECAY_FLOOR_BINS);
    this.events = [];
    this.blockClock = 0;
    this.clearFloor();
    this.reset();
  }

  clearFloor() {
    this.floorHistogram.fill(0);
    this.floorBlocks = 0;
    this.floorSinceHalving = 0;
  }

  noteFloor(levelDb) {
    const bin = clamp(Math.floor(levelDb - DECAY_FLOOR_MIN_DB), 0, DECAY_FLOOR_BINS - 1);
    this.floorHistogram[bin] += 1;
    this.floorBlocks += 1;
    this.floorSinceHalving += 1;
    if (this.floorSinceHalving >= DECAY_FLOOR_HALF_LIFE_BLOCKS) {
      for (let i = 0; i < DECAY_FLOOR_BINS; i += 1) this.floorHistogram[i] *= 0.5;
      this.floorBlocks *= 0.5;
      this.floorSinceHalving = 0;
    }
  }

  // Power of the steady floor in the band, 0 until there is enough to go on.
  floorPower() {
    if (this.floorBlocks < DECAY_FLOOR_MIN_BLOCKS) return 0;
    const wanted = this.floorBlocks * DECAY_FLOOR_PERCENTILE;
    let seen = 0;
    for (let i = 0; i < DECAY_FLOOR_BINS; i += 1) {
      seen += this.floorHistogram[i];
      if (seen >= wanted) return 10 ** ((DECAY_FLOOR_MIN_DB + i) / 10);
    }
    return 0;
  }

  // The block's level with the floor's power taken off.
  aboveFloor(index, floorPower) {
    const levelDb = this.at(index);
    return floorPower > 0 ? powerToDb(10 ** (levelDb / 10) - floorPower) : levelDb;
  }

  // Called at every discontinuity (skipped silence), so no offset spans a gap.
  reset() {
    this.highpass.reset();
    this.lowpass.reset();
    this.accumulator = 0;
    this.sampleCount = 0;
    this.previousPower = 0;
    this.written = 0;
    this.cooldown = 0;
  }

  clear() {
    this.events = [];
    this.blockClock = 0;
    this.clearFloor();
    this.reset();
  }

  push(mono) {
    const band = this.lowpass.process(this.highpass.process(mono, 0), 0);
    this.accumulator += band * band;
    this.sampleCount += 1;
    if (this.sampleCount < this.blockSamples) return;
    const power = this.accumulator / this.sampleCount;
    // 10 ms moving average on a 5 ms hop, as in the offline measurement.
    const smoothed = 0.5 * (power + this.previousPower);
    this.previousPower = power;
    this.accumulator = 0;
    this.sampleCount = 0;
    this.addBlock(powerToDb(smoothed));
  }

  at(index) {
    return this.ring[index % DECAY_RING];
  }

  addBlock(levelDb) {
    this.ring[this.written % DECAY_RING] = levelDb;
    this.written += 1;
    this.blockClock += 1;
    this.noteFloor(levelDb);
    if (this.cooldown > 0) {
      this.cooldown -= 1;
      return;
    }
    if (this.written < DECAY_LOOKAHEAD_BLOCKS + DECAY_PRE_BLOCKS + 1) return;
    const candidate = this.written - 1 - DECAY_LOOKAHEAD_BLOCKS;
    const rawPeak = this.at(candidate);
    if (rawPeak < DECAY_MIN_PEAK_DB) return;
    for (let j = candidate - DECAY_PRE_BLOCKS; j <= candidate + 5; j += 1) {
      if (this.at(j) > rawPeak) return;
    }
    const floorPower = this.floorPower();
    const peak = this.aboveFloor(candidate, floorPower);
    if (this.aboveFloor(candidate + DECAY_LOOKAHEAD_BLOCKS, floorPower) >= peak - DECAY_TO_DB) return;
    let downFrom = 0;
    let downTo = 0;
    let lowest = Infinity;
    for (let j = 1; j <= DECAY_LOOKAHEAD_BLOCKS; j += 1) {
      const level = this.aboveFloor(candidate + j, floorPower);
      if (downFrom) {
        if (level > lowest + DECAY_MAX_REBOUND_DB) return;
        lowest = Math.min(lowest, level);
      }
      if (!downFrom && level < peak - DECAY_FROM_DB) {
        downFrom = j;
        lowest = level;
      }
      if (level < peak - DECAY_TO_DB) {
        downTo = j;
        break;
      }
    }
    if (downFrom > 0 && downTo > downFrom) {
      this.events.push({
        t60: (downTo - downFrom) * DECAY_BLOCK_SECONDS * (60 / (DECAY_TO_DB - DECAY_FROM_DB)),
        at: this.blockClock,
      });
      if (this.events.length > DECAY_MAX_EVENTS) this.events.shift();
      this.cooldown = DECAY_LOOKAHEAD_BLOCKS;
    }
  }

  // Drop events older than the adaptive window.
  trim(maxAgeSeconds) {
    const oldest = this.blockClock - maxAgeSeconds / DECAY_BLOCK_SECONDS;
    while (this.events.length > 0 && this.events[0].at < oldest) this.events.shift();
  }
}

const HUM_MAINS = [50, 60];
const HUM_ORDERS = [1, 2, 3];
const HUM_MIN_PROMINENCE_DB = 9;
const HUM_MIN_PAUSE_PROMINENCE_DB = 9;
const HUM_MIN_PAUSE_FRAMES = 12; // ~0.5 s of pauses
// Hum holds a steady level through the pauses. A room tail of the voice also
// stands out at its pitch there, but dies away: 60 dB per T60, so even a 1 s
// room drops 2.6 dB from one 43 ms frame to the next. Measured on speech, hum
// moved 0-2 dB a frame (also in rooms), tails 4-9 dB.
const HUM_MAX_PAUSE_STEP_DB = 3;
const HUM_MIN_PAUSE_STEPS = 4;

function makeHumProbe(hz, sampleRate) {
  const bin = clamp(Math.round((hz * FFT_SIZE) / sampleRate), 2, FFT_HALF - 3);
  const neighbors = [];
  for (const offset of [-2, 2]) {
    const candidate = bin + offset;
    if (candidate >= 1 && candidate < FFT_HALF) neighbors.push(candidate);
  }
  return { hz, bin, neighbors };
}

class NarrationAnalyzer {
  constructor(sampleRate = 48000) {
    this.sampleRate = sampleRate;
    this.bandMinimum = 40;
    this.bandMaximum = Math.min(16000, sampleRate * 0.45);
    this.bandEdges = new Float64Array(BAND_COUNT + 1);
    this.bandFrequencies = new Float64Array(BAND_COUNT);
    for (let index = 0; index <= BAND_COUNT; index += 1) {
      this.bandEdges[index] = this.bandMinimum * (this.bandMaximum / this.bandMinimum) ** (index / BAND_COUNT);
    }
    for (let index = 0; index < BAND_COUNT; index += 1) {
      this.bandFrequencies[index] = Math.sqrt(this.bandEdges[index] * this.bandEdges[index + 1]);
    }

    this.binBands = new Int16Array(FFT_HALF + 1);
    this.binBands.fill(-1);
    this.bandBinCounts = new Uint16Array(BAND_COUNT);
    const logBandSpan = Math.log(this.bandMaximum / this.bandMinimum);
    for (let bin = 1; bin < FFT_HALF; bin += 1) {
      const frequency = (bin * sampleRate) / FFT_SIZE;
      if (frequency < this.bandMinimum || frequency >= this.bandMaximum) continue;
      const band = clamp(
        Math.floor((BAND_COUNT * Math.log(frequency / this.bandMinimum)) / logBandSpan),
        0,
        BAND_COUNT - 1,
      );
      this.binBands[bin] = band;
      this.bandBinCounts[band] += 1;
    }

    this.rumbleBands = [];
    this.subBassBands = [];
    this.lowReferenceBands = [];
    this.mudBands = [];
    this.harshBands = [];
    this.sibilantBands = [];
    this.speechBands = [];
    this.flatnessBands = [];
    for (let band = 0; band < BAND_COUNT; band += 1) {
      const frequency = this.bandFrequencies[band];
      if (frequency >= 40 && frequency <= 80) this.rumbleBands.push(band);
      if (frequency >= 40 && frequency <= 95) this.subBassBands.push(band);
      if (frequency >= 100 && frequency <= 250) this.lowReferenceBands.push(band);
      if (frequency >= 140 && frequency <= 320) this.mudBands.push(band);
      if (frequency >= 2200 && frequency <= 3800) this.harshBands.push(band);
      if (frequency >= 5000 && frequency <= 10000) this.sibilantBands.push(band);
      if (frequency >= 250 && frequency <= 4000) this.speechBands.push(band);
      if (frequency >= 250 && frequency <= 6000 && this.bandBinCounts[band] > 0) this.flatnessBands.push(band);
    }

    // Mains hum and its 2nd/3rd harmonics (50/100/150 and 60/120/180 Hz). Fridges,
    // ballasts and transformers often buzz at twice mains with no fundamental at all.
    this.humProbes = [];
    for (const mains of HUM_MAINS) {
      for (const order of HUM_ORDERS) this.humProbes.push(makeHumProbe(mains * order, sampleRate));
    }

    this.decay = new DecayTracker(sampleRate);

    this.hann = new Float32Array(FFT_SIZE);
    this.windowSquareSum = 0;
    for (let index = 0; index < FFT_SIZE; index += 1) {
      const weight = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FFT_SIZE);
      this.hann[index] = weight;
      this.windowSquareSum += weight * weight;
    }
    this.fftNormalization = 2 / (FFT_SIZE * this.windowSquareSum);

    this.bitReverse = new Uint16Array(FFT_SIZE);
    for (let index = 1, reverse = 0; index < FFT_SIZE; index += 1) {
      let bit = FFT_HALF;
      for (; reverse & bit; bit >>= 1) reverse ^= bit;
      reverse ^= bit;
      this.bitReverse[index] = reverse;
    }
    this.twiddleCos = new Float64Array(FFT_HALF);
    this.twiddleSin = new Float64Array(FFT_HALF);
    for (let index = 0; index < FFT_HALF; index += 1) {
      const angle = (-2 * Math.PI * index) / FFT_SIZE;
      this.twiddleCos[index] = Math.cos(angle);
      this.twiddleSin[index] = Math.sin(angle);
    }

    this.highpass = new StereoBiquad("highpass", 38, sampleRate, 0.5003);
    this.highShelf = new StereoBiquad("highshelf", 1681.97, sampleRate, 0.707, 4);

    this.fftWindow = new Float32Array(FFT_SIZE);
    this.fftReal = new Float64Array(FFT_SIZE);
    this.fftImaginary = new Float64Array(FFT_SIZE);
    this.segmentRing = new Float64Array(4);
    this.scratch = new Float64Array(512);
    this.sibilantBandScratch = new Float64Array(BAND_COUNT);
    this.resetBuffers();
  }

  resetContiguousBuffers() {
    this.hopPeak = 0;
    this.hopMonoSquares = 0;
    this.hopLeftSquares = 0;
    this.hopRightSquares = 0;
    this.hopCrossSum = 0;
    this.hopStereoCount = 0;
    this.segmentRing.fill(0);
    this.segmentRingIndex = 0;
    this.segmentRingCount = 0;
    this.segmentFrameCount = 0;
    this.segmentWeightedSquares = 0;
    this.highpass.reset();
    this.highShelf.reset();
    // Called at every discontinuity (skipped silence), so no offset spans a gap.
    this.decay.reset();
    this.fftWindow.fill(0);
    this.fftPosition = 0;
    this.fftCount = 0;
    this.fftHopCounter = 0;
  }

  resetBuffers() {
    this.totalFrames = 0;
    this.capturedFrames = 0;
    this.peak = 0;
    this.frames = [];
    this.loudnessBlocks = [];
    this.pauseNoiseDb = [];
    this.pauseNoiseCounter = 0;
    this.segmentFrames = Math.max(1, Math.round(this.sampleRate * 0.1));
    this.signalActive = false;
    this.activeStreakFrames = 0;
    this.hangoverFrames = 0;
    this.hangoverDurationFrames = Math.round(this.sampleRate * SILENCE_HANGOVER_SECONDS);
    this.hangoverArmFrames = Math.round(this.sampleRate * SILENCE_ARM_SECONDS);
    this.decay.clear();
    this.resetContiguousBuffers();
  }

  measureHumProbe(probe, real, imaginary, normalization) {
    const b = probe.bin;
    const targetPower = (real[b] * real[b] + imaginary[b] * imaginary[b]) * normalization;
    let neighborSum = 0;
    for (let i = 0; i < probe.neighbors.length; i += 1) {
      const nb = probe.neighbors[i];
      neighborSum += (real[nb] * real[nb] + imaginary[nb] * imaginary[nb]) * normalization;
    }
    const neighborMean = neighborSum / Math.max(1, probe.neighbors.length);
    return {
      levelDb: powerToDb(targetPower),
      prominenceDb: powerToDb(targetPower) - powerToDb(neighborMean),
    };
  }

  runFft() {
    const real = this.fftReal;
    const imaginary = this.fftImaginary;
    const hann = this.hann;
    const windowBuf = this.fftWindow;
    const bitReverse = this.bitReverse;
    const twiddleCos = this.twiddleCos;
    const twiddleSin = this.twiddleSin;
    const pos = this.fftPosition;
    const mask = FFT_SIZE - 1;
    let windowSquares = 0;

    for (let index = 0; index < FFT_SIZE; index += 1) {
      const sample = windowBuf[(pos + index) & mask];
      windowSquares += sample * sample;
      const rev = bitReverse[index];
      real[rev] = sample * hann[index];
      imaginary[rev] = 0;
    }

    for (let length = 2; length <= FFT_SIZE; length <<= 1) {
      const halfLength = length >> 1;
      const twiddleStep = FFT_SIZE / length;
      for (let start = 0; start < FFT_SIZE; start += length) {
        let twiddleIndex = 0;
        for (let offset = 0; offset < halfLength; offset += 1) {
          const even = start + offset;
          const odd = even + halfLength;
          const wr = twiddleCos[twiddleIndex];
          const wi = twiddleSin[twiddleIndex];
          const oddReal = real[odd] * wr - imaginary[odd] * wi;
          const oddImaginary = real[odd] * wi + imaginary[odd] * wr;
          real[odd] = real[even] - oddReal;
          imaginary[odd] = imaginary[even] - oddImaginary;
          real[even] += oddReal;
          imaginary[even] += oddImaginary;
          twiddleIndex += twiddleStep;
        }
      }
    }

    const bands = new Float32Array(BAND_COUNT);
    const binBands = this.binBands;
    const normalization = this.fftNormalization;
    for (let bin = 1; bin < FFT_HALF; bin += 1) {
      const band = binBands[bin];
      if (band < 0) continue;
      const r = real[bin];
      const im = imaginary[bin];
      bands[band] += (r * r + im * im) * normalization;
    }

    let rumblePower = 0;
    for (let i = 0; i < this.rumbleBands.length; i += 1) rumblePower += bands[this.rumbleBands[i]];
    let subBassPower = 0;
    for (let i = 0; i < this.subBassBands.length; i += 1) subBassPower += bands[this.subBassBands[i]];
    let lowReferencePower = 0;
    for (let i = 0; i < this.lowReferenceBands.length; i += 1) lowReferencePower += bands[this.lowReferenceBands[i]];
    let mudPower = 0;
    for (let i = 0; i < this.mudBands.length; i += 1) mudPower += bands[this.mudBands[i]];
    let harshPower = 0;
    for (let i = 0; i < this.harshBands.length; i += 1) harshPower += bands[this.harshBands[i]];
    let sibilantPower = 0;
    for (let i = 0; i < this.sibilantBands.length; i += 1) sibilantPower += bands[this.sibilantBands[i]];
    let speechPower = 0;
    for (let i = 0; i < this.speechBands.length; i += 1) speechPower += bands[this.speechBands[i]];

    let totalBandPower = 0;
    for (let b = 0; b < BAND_COUNT; b += 1) totalBandPower += bands[b];
    let logPowerSum = 0;
    let linPowerSum = 0;
    const flatCount = this.flatnessBands.length;
    for (let i = 0; i < flatCount; i += 1) {
      const p = Math.max(EPSILON, bands[this.flatnessBands[i]]);
      logPowerSum += Math.log(p);
      linPowerSum += p;
    }
    const spectralFlatness = flatCount > 0
      ? Math.exp(logPowerSum / flatCount) / Math.max(EPSILON, linPowerSum / flatCount)
      : 0;
    const subBassRatio = totalBandPower > EPSILON ? subBassPower / totalBandPower : 0;
    const speechLike = spectralFlatness < 0.45 && subBassRatio < 0.35;

    const humPromDb = new Float32Array(this.humProbes.length);
    const humLevelDb = new Float32Array(this.humProbes.length);
    for (let i = 0; i < this.humProbes.length; i += 1) {
      const probe = this.measureHumProbe(this.humProbes[i], real, imaginary, normalization);
      humPromDb[i] = probe.prominenceDb;
      humLevelDb[i] = probe.levelDb;
    }

    const speechDb = powerToDb(speechPower);
    const mudDb = powerToDb(mudPower);
    const harshDb = powerToDb(harshPower);
    const highDb = powerToDb(sibilantPower);
    const framePeak = this.hopPeak;
    const stereoCount = Math.max(1, this.hopStereoCount);
    const leftPower = this.hopLeftSquares / stereoCount;
    const rightPower = this.hopRightSquares / stereoCount;
    const crossPower = this.hopCrossSum / stereoCount;
    this.hopPeak = 0;
    this.hopLeftSquares = 0;
    this.hopRightSquares = 0;
    this.hopCrossSum = 0;
    this.hopStereoCount = 0;

    this.frames.push({
      rmsDb: powerToDb(windowSquares / FFT_SIZE),
      speechDb,
      peak: framePeak,
      bands,
      mudDb,
      mudRatioDb: mudDb - speechDb,
      harshDb,
      harshRatioDb: harshDb - speechDb,
      highDb,
      ratioDb: highDb - speechDb,
      rumbleRatioDb: powerToDb(rumblePower) - powerToDb(lowReferencePower),
      speechLike,
      leftPower,
      rightPower,
      crossPower,
      humPromDb,
      humLevelDb,
    });
  }

  finishLoudnessSegment() {
    this.segmentRing[this.segmentRingIndex] = this.segmentWeightedSquares;
    this.segmentRingIndex = (this.segmentRingIndex + 1) & 3;
    if (this.segmentRingCount < 4) this.segmentRingCount += 1;

    if (this.segmentRingCount === 4) {
      const energy = (
        this.segmentRing[0]
        + this.segmentRing[1]
        + this.segmentRing[2]
        + this.segmentRing[3]
      ) / (4 * this.segmentFrames);
      this.loudnessBlocks.push({
        energy,
        loudness: -0.691 + powerToDb(energy),
      });
    }
    this.segmentWeightedSquares = 0;
    this.segmentFrameCount = 0;
  }

  integratedLoudness() {
    const absolute = this.loudnessBlocks.filter((block) => block.loudness > -70);
    if (absolute.length === 0) return Number.NaN;
    let absoluteSum = 0;
    for (let i = 0; i < absolute.length; i += 1) absoluteSum += absolute[i].energy;
    const relativeGate = -0.691 + powerToDb(absoluteSum / absolute.length) - 10;
    const gated = absolute.filter((block) => block.loudness > relativeGate);
    if (gated.length === 0) return Number.NaN;
    let gatedSum = 0;
    for (let i = 0; i < gated.length; i += 1) gatedSum += gated[i].energy;
    return -0.691 + powerToDb(gatedSum / gated.length);
  }

  fillSortedScratch(items, readValue) {
    if (items.length > this.scratch.length) {
      this.scratch = new Float64Array(items.length);
    }
    const buf = this.scratch;
    let count = 0;
    for (let i = 0; i < items.length; i += 1) {
      const value = readValue ? readValue(items[i]) : items[i];
      if (Number.isFinite(value)) buf[count++] = value;
    }
    if (count > 1) buf.subarray(0, count).sort();
    return count;
  }

  // Mains hum: pick the 50 or 60 Hz family whose strongest harmonic stands out
  // most, and report every harmonic of it that is prominent. The 2nd/3rd
  // harmonics (100-180 Hz) overlap the voice's own pitch, which both masks real
  // hum and can mimic it, so they are judged only in the pauses. The fundamental
  // counts if it stands out in speech (as before) or in the pauses.
  // pauseSteps: [earlier, later] pairs of back-to-back pause frames.
  detectHum(active, pauses = [], pauseSteps = []) {
    const usePauses = pauses.length >= HUM_MIN_PAUSE_FRAMES;
    let best = { frequency: null, prominenceDb: 0, harmonics: [] };
    for (let family = 0; family < HUM_MAINS.length; family += 1) {
      const harmonics = [];
      for (let o = 0; o < HUM_ORDERS.length; o += 1) {
        const index = family * HUM_ORDERS.length + o;
        const activeProm = this.percentileOf(active, (f) => f.humPromDb[index], 0.5);
        const activeLevel = this.percentileOf(active, (f) => f.humLevelDb[index], 0.5);
        const pauseProm = usePauses ? this.percentileOf(pauses, (f) => f.humPromDb[index], 0.5) : Number.NaN;
        const pauseLevel = usePauses ? this.percentileOf(pauses, (f) => f.humLevelDb[index], 0.5) : Number.NaN;
        const inSpeech = HUM_ORDERS[o] === 1
          && Number.isFinite(activeProm) && activeProm > HUM_MIN_PROMINENCE_DB && activeLevel > -60;
        const inPauses = Number.isFinite(pauseProm) && pauseProm > HUM_MIN_PAUSE_PROMINENCE_DB && pauseLevel > -60
          && this.pauseLevelStep(pauseSteps, index) <= HUM_MAX_PAUSE_STEP_DB;
        if (inSpeech || inPauses) {
          const prominenceDb = Math.max(inSpeech ? activeProm : 0, inPauses ? pauseProm : 0);
          harmonics.push({
            order: HUM_ORDERS[o],
            frequency: HUM_MAINS[family] * HUM_ORDERS[o],
            prominenceDb,
          });
        }
      }
      if (harmonics.length === 0) continue;
      const strongest = Math.max(...harmonics.map((h) => h.prominenceDb));
      if (best.frequency === null || strongest > best.prominenceDb) {
        best = { frequency: HUM_MAINS[family], prominenceDb: strongest, harmonics };
      }
    }
    return best;
  }

  // Room decay time from clean phrase endings (see DecayTracker): p25 is the room.
  measureReverb() {
    const events = this.decay.events;
    if (events.length === 0) return { decaySeconds: null, decayMedianSeconds: null, offsets: 0 };
    return {
      decaySeconds: this.percentileOf(events, (e) => e.t60, 0.25),
      decayMedianSeconds: this.percentileOf(events, (e) => e.t60, 0.5),
      offsets: events.length,
    };
  }

  // Median change of a hum probe's level from one pause frame to the next.
  // Infinity when there are too few to tell, so an unproven peak is not hum.
  pauseLevelStep(pauseSteps, index) {
    if (pauseSteps.length < HUM_MIN_PAUSE_STEPS) return Number.POSITIVE_INFINITY;
    return this.percentileOf(pauseSteps, ([a, b]) => Math.abs(b.humLevelDb[index] - a.humLevelDb[index]), 0.5);
  }

  percentileOf(items, readValue, fraction) {
    const count = this.fillSortedScratch(items, readValue);
    return quantileFromSorted(this.scratch, count, fraction);
  }

  updateSilenceDetector(left, right, offset, blockLength, channels) {
    const invChannels = channels > 1 ? 0.5 : 1;
    let blockSquares = 0;
    for (let i = 0; i < blockLength; i += 1) {
      const l = left[offset + i];
      let samplePower = l * l;
      if (channels > 1) {
        const r = right[offset + i];
        samplePower += r * r;
      }
      blockSquares += samplePower * invChannels;
    }
    const blockPower = blockSquares / blockLength;
    const wasActive = this.signalActive;

    if (blockPower >= SILENCE_OPEN_POWER) {
      this.signalActive = true;
      this.activeStreakFrames += blockLength;
      if (this.activeStreakFrames >= this.hangoverArmFrames) {
        this.hangoverFrames = this.hangoverDurationFrames;
      }
    } else if (blockPower < SILENCE_CLOSE_POWER) {
      this.activeStreakFrames = 0;
      if (this.hangoverFrames > 0) {
        this.hangoverFrames = Math.max(0, this.hangoverFrames - blockLength);
        this.signalActive = this.hangoverFrames > 0;
      } else {
        this.signalActive = false;
      }
    } else if (this.signalActive && this.hangoverFrames > 0) {
      this.hangoverFrames = Math.max(0, this.hangoverFrames - Math.ceil(blockLength * 0.5));
      if (this.hangoverFrames === 0) this.signalActive = false;
    }

    if (!wasActive && this.signalActive && this.capturedFrames > 0) {
      this.resetContiguousBuffers();
    }

    if (!this.signalActive && this.capturedFrames > 0 && this.pauseNoiseDb.length < 200) {
      this.pauseNoiseCounter += blockLength;
      if (this.pauseNoiseCounter >= Math.round(this.sampleRate * 0.05)) {
        this.pauseNoiseCounter = 0;
        this.pauseNoiseDb.push(Math.max(-90, powerToDb(blockPower)));
      }
    }
  }

  feedDeinterleaved(left, right, channels = 2, maxActiveSeconds = 16) {
    const totalLength = left.length;
    const maxActiveFrames = Math.round(clamp(maxActiveSeconds, 4, 60) * this.sampleRate);
    const invChannels = channels > 1 ? 0.5 : 1;
    const mask = FFT_SIZE - 1;

    for (let offset = 0; offset < totalLength; offset += BLOCK_SIZE) {
      if (this.capturedFrames >= maxActiveFrames) break;
      const blockLength = Math.min(BLOCK_SIZE, totalLength - offset);
      this.updateSilenceDetector(left, right, offset, blockLength, channels);
      if (!this.signalActive) continue;

      const framesToProcess = Math.min(blockLength, maxActiveFrames - this.capturedFrames);
      for (let i = 0; i < framesToProcess; i += 1) {
        const leftVal = left[offset + i];
        const rightVal = channels > 1 ? right[offset + i] : leftVal;
        this.hopLeftSquares += leftVal * leftVal;
        this.hopRightSquares += rightVal * rightVal;
        this.hopCrossSum += leftVal * rightVal;
        this.hopStereoCount += 1;

        const absL = leftVal < 0 ? -leftVal : leftVal;
        if (absL > this.peak) this.peak = absL;
        if (absL > this.hopPeak) this.hopPeak = absL;
        const wL = this.highShelf.process(this.highpass.process(leftVal, 0), 0);
        this.segmentWeightedSquares += wL * wL;

        let mono = leftVal * invChannels;
        if (channels > 1) {
          const absR = rightVal < 0 ? -rightVal : rightVal;
          if (absR > this.peak) this.peak = absR;
          if (absR > this.hopPeak) this.hopPeak = absR;
          const wR = this.highShelf.process(this.highpass.process(rightVal, 1), 1);
          this.segmentWeightedSquares += wR * wR;
          mono += rightVal * invChannels;
        }

        this.hopMonoSquares += mono * mono;
        this.decay.push(mono);
        this.segmentFrameCount += 1;
        this.totalFrames += 1;
        this.capturedFrames += 1;
        this.fftWindow[this.fftPosition] = mono;
        this.fftPosition = (this.fftPosition + 1) & mask;

        if (this.fftCount < FFT_SIZE) {
          this.fftCount += 1;
          if (this.fftCount === FFT_SIZE) {
            this.runFft();
            this.hopMonoSquares = 0;
          }
        } else {
          this.fftHopCounter += 1;
          if (this.fftHopCounter >= FFT_HOP) {
            this.fftHopCounter = 0;
            this.runFft();
            this.hopMonoSquares = 0;
          }
        }

        if (this.segmentFrameCount >= this.segmentFrames) this.finishLoudnessSegment();
      }
    }
  }

  buildResult() {
    const frames = this.frames;
    const rmsCount = this.fillSortedScratch(frames, (f) => f.rmsDb);
    const frameP05 = quantileFromSorted(this.scratch, rmsCount, 0.05);
    const upperRms = quantileFromSorted(this.scratch, rmsCount, 0.9);
    const fallbackThreshold = quantileFromSorted(this.scratch, rmsCount, 0.75);
    let noiseFloorDb = frameP05;
    if (this.pauseNoiseDb.length >= 4) {
      const pauseMedian = this.percentileOf(this.pauseNoiseDb, null, 0.5);
      noiseFloorDb = Number.isFinite(frameP05) ? Math.min(frameP05, pauseMedian) : pauseMedian;
    } else if (Number.isFinite(frameP05) && Number.isFinite(upperRms) && (upperRms - frameP05) < 6) {
      noiseFloorDb = -75;
    }

    const rawActiveThreshold = Math.min(noiseFloorDb + 10, upperRms - 6);
    const activeThresholdDb = clamp(
      Number.isFinite(upperRms) ? Math.max(upperRms - 22, rawActiveThreshold) : rawActiveThreshold,
      -55,
      -24,
    );
    let active = frames.filter((frame) => frame.rmsDb >= activeThresholdDb);
    if (active.length < 4 && frames.length > 0) {
      active = frames.filter((frame) => frame.rmsDb >= fallbackThreshold);
    }

    const speechActive = active.filter((frame) => frame.speechLike);
    const modulatedSpeech = [];
    for (let i = 0; i < speechActive.length; i += 1) {
      let deltaSum = 0;
      let deltaCount = 0;
      const start = Math.max(1, i - 3);
      const end = Math.min(speechActive.length - 1, i + 3);
      for (let j = start; j <= end; j += 1) {
        const d = Math.abs(speechActive[j].speechDb - speechActive[j - 1].speechDb);
        if (Number.isFinite(d)) {
          deltaSum += d;
          deltaCount += 1;
        }
      }
      if (deltaCount > 0 && deltaSum / deltaCount >= 1.2) {
        modulatedSpeech.push(speechActive[i]);
      }
    }
    const tonalFrames = modulatedSpeech.length >= 8
      ? modulatedSpeech
      : speechActive.length >= 4
        ? speechActive
        : active;

    let stereoLeftSum = 0;
    let stereoRightSum = 0;
    let stereoCrossSum = 0;
    for (let i = 0; i < active.length; i += 1) {
      stereoLeftSum += active[i].leftPower;
      stereoRightSum += active[i].rightPower;
      stereoCrossSum += active[i].crossPower;
    }
    const stereoDenom = Math.sqrt(Math.max(EPSILON, stereoLeftSum * stereoRightSum));
    const lrBalanceDb = active.length > 0
      ? powerToDb(stereoLeftSum) - powerToDb(stereoRightSum)
      : 0;
    const phaseCorrelation = active.length > 0 && stereoLeftSum > EPSILON && stereoRightSum > EPSILON
      ? clamp(stereoCrossSum / stereoDenom, -1, 1)
      : 1;

    const bandMedianDb = new Array(BAND_COUNT);
    for (let band = 0; band < BAND_COUNT; band += 1) {
      if (this.bandBinCounts[band] === 0) {
        bandMedianDb[band] = Number.NaN;
      } else {
        bandMedianDb[band] = powerToDb(this.percentileOf(tonalFrames, (f) => f.bands[band], 0.5));
      }
    }

    // Pauses = frames near the quiet floor, not merely below the speech gate,
    // so speech tails don't dilute steady hum.
    const pauseCeilingDb = Math.min(activeThresholdDb, this.percentileOf(frames, (f) => f.rmsDb, 0.1) + 6);
    const pauses = frames.filter((frame) => frame.rmsDb <= pauseCeilingDb);
    const pauseSteps = [];
    for (let i = 1; i < frames.length; i += 1) {
      if (frames[i - 1].rmsDb <= pauseCeilingDb && frames[i].rmsDb <= pauseCeilingDb) {
        pauseSteps.push([frames[i - 1], frames[i]]);
      }
    }
    const hum = this.detectHum(active, pauses, pauseSteps);

    const activeRmsCount = this.fillSortedScratch(active, (f) => f.rmsDb);
    const activeRmsP10 = quantileFromSorted(this.scratch, activeRmsCount, 0.1);
    const activeRmsP50 = quantileFromSorted(this.scratch, activeRmsCount, 0.5);
    const activeRmsP90 = quantileFromSorted(this.scratch, activeRmsCount, 0.9);

    const ratioCount = this.fillSortedScratch(tonalFrames, (f) => f.ratioDb);
    const ratioMedianDb = quantileFromSorted(this.scratch, ratioCount, 0.5);
    const ratioP85 = quantileFromSorted(this.scratch, ratioCount, 0.85);
    const ratioP90Db = quantileFromSorted(this.scratch, ratioCount, 0.9);

    const sibilantBands = this.sibilantBandScratch;
    sibilantBands.fill(0);
    for (let fIdx = 0; fIdx < tonalFrames.length; fIdx += 1) {
      const frame = tonalFrames[fIdx];
      if (frame.ratioDb < ratioP85) continue;
      for (let i = 0; i < this.sibilantBands.length; i += 1) {
        const band = this.sibilantBands[i];
        sibilantBands[band] += frame.bands[band];
      }
    }
    let centerWeightedSum = 0;
    let centerWeight = 0;
    for (let i = 0; i < this.sibilantBands.length; i += 1) {
      const band = this.sibilantBands[i];
      centerWeightedSum += this.bandFrequencies[band] * sibilantBands[band];
      centerWeight += sibilantBands[band];
    }

    let fundamentalHz = 145;
    let maxLowDb = -Infinity;
    for (let band = 0; band < BAND_COUNT; band += 1) {
      const f = this.bandFrequencies[band];
      const db = bandMedianDb[band];
      if (f >= 85 && f <= 280 && Number.isFinite(db) && db > maxLowDb) {
        maxLowDb = db;
      }
    }
    if (maxLowDb > -75) {
      for (let band = 0; band < BAND_COUNT; band += 1) {
        const f = this.bandFrequencies[band];
        const db = bandMedianDb[band];
        if (f < 85 || f > 280 || !Number.isFinite(db)) continue;
        if (db >= maxLowDb - 4.5) {
          fundamentalHz = Math.round(clamp(f, 95, 240));
          break;
        }
      }
    }

    const burstMetrics = (bandIndices, ratioKey, levelKey, defaultHz) => {
      const rCount = this.fillSortedScratch(tonalFrames, (f) => f[ratioKey]);
      const p85 = quantileFromSorted(this.scratch, rCount, 0.85);
      const ratioMedian = quantileFromSorted(this.scratch, rCount, 0.5);
      const ratioP90 = quantileFromSorted(this.scratch, rCount, 0.9);
      let weightedSum = 0;
      let weight = 0;
      for (let i = 0; i < bandIndices.length; i += 1) {
        const band = bandIndices[i];
        let bandSum = 0;
        for (let fIdx = 0; fIdx < tonalFrames.length; fIdx += 1) {
          const frame = tonalFrames[fIdx];
          if (frame[ratioKey] >= p85) bandSum += frame.bands[band];
        }
        weightedSum += this.bandFrequencies[band] * bandSum;
        weight += bandSum;
      }
      return {
        centerHz: weight > 0 ? weightedSum / weight : defaultHz,
        ratioMedianDb: ratioMedian,
        ratioP90Db: ratioP90,
        levelP75Db: this.percentileOf(tonalFrames, (f) => f[levelKey], 0.75),
      };
    };

    const mudDynamic = burstMetrics(this.mudBands, "mudRatioDb", "mudDb", 220);
    const harshDynamic = burstMetrics(this.harshBands, "harshRatioDb", "harshDb", 2900);

    return {
      durationSeconds: this.capturedFrames / this.sampleRate,
      activeSeconds: (active.length * FFT_HOP) / this.sampleRate,
      speechFrameRatio: active.length > 0 ? speechActive.length / active.length : 0,
      fundamentalHz,
      sampleRate: this.sampleRate,
      peakDb: powerToDb(this.peak * this.peak),
      integratedLoudness: this.integratedLoudness(),
      noiseFloorDb,
      activeThresholdDb,
      stereo: {
        lrBalanceDb,
        phaseCorrelation,
      },
      rms: {
        p10: activeRmsP10,
        p50: activeRmsP50,
        p90: activeRmsP90,
      },
      bandFrequencies: Array.from(this.bandFrequencies),
      bandMedianDb,
      rumbleRatioDb: this.percentileOf(tonalFrames, (f) => f.rumbleRatioDb, 0.5),
      hum,
      reverb: this.measureReverb(),
      dynamicEq: {
        mud: mudDynamic,
        harsh: harshDynamic,
      },
      sibilance: {
        centerHz: centerWeight > 0 ? centerWeightedSum / centerWeight : 6500,
        ratioMedianDb,
        ratioP90Db,
        highP75Db: this.percentileOf(tonalFrames, (f) => f.highDb, 0.75),
      },
    };
  }
}

/**
 * Analyze interleaved 32-bit float PCM samples (stereo or mono).
 */
function analyzePcmFloat32(interleaved, options = {}) {
  const sampleRate = Number(options.sampleRate) || 48000;
  const channels = Math.min(2, Math.max(1, Number(options.channels) || 2));
  const maxActiveSeconds = Number(options.maxActiveSeconds) || 16;
  const frameCount = Math.floor(interleaved.length / channels);

  const left = new Float32Array(frameCount);
  const right = channels > 1 ? new Float32Array(frameCount) : left;
  if (channels > 1) {
    for (let i = 0; i < frameCount; i += 1) {
      left[i] = interleaved[i * 2];
      right[i] = interleaved[i * 2 + 1];
    }
  } else {
    left.set(interleaved.subarray(0, frameCount));
  }

  const analyzer = new NarrationAnalyzer(sampleRate);
  analyzer.feedDeinterleaved(left, right, channels, maxActiveSeconds);
  return analyzer.buildResult();
}

/**
 * Analyze several separate stretches of interleaved stereo audio, e.g. what the live meter
 * heard between pauses and seeks. Each stretch is analyzed as contiguous audio; nothing
 * (FFT window, room-decay tracking, loudness blocks) spans the joins.
 * segments: [{ samples: Float32Array (L,R interleaved), frames: number }]
 */
function analyzeStereoSegments(segments, options = {}) {
  const sampleRate = Number(options.sampleRate) || 48000;
  const maxActiveSeconds = Number(options.maxActiveSeconds) || 16;
  const analyzer = new NarrationAnalyzer(sampleRate);
  let first = true;
  for (const segment of segments || []) {
    const frames = Math.min(segment.frames, Math.floor(segment.samples.length / 2));
    if (frames <= 0) continue;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i += 1) {
      left[i] = segment.samples[i * 2];
      right[i] = segment.samples[i * 2 + 1];
    }
    if (!first) analyzer.resetContiguousBuffers();
    first = false;
    analyzer.feedDeinterleaved(left, right, 2, maxActiveSeconds);
  }
  return analyzer.buildResult();
}

/**
 * Analyze raw little-endian f32le bytes (e.g. from iina.file.handle().readToEnd()).
 */
function analyzePcmBytes(uint8Array, options = {}) {
  if (!uint8Array || uint8Array.byteLength < 16) {
    throw new Error("Audio sample buffer is empty.");
  }
  const alignedBytes = uint8Array.byteLength - (uint8Array.byteLength % 4);
  // Copy if byteOffset isn't 4-byte aligned so Float32Array construction never throws.
  let floatView;
  if (uint8Array.byteOffset % 4 === 0) {
    floatView = new Float32Array(uint8Array.buffer, uint8Array.byteOffset, alignedBytes / 4);
  } else {
    const copy = new Uint8Array(alignedBytes);
    copy.set(uint8Array.subarray(0, alignedBytes));
    floatView = new Float32Array(copy.buffer);
  }
  return analyzePcmFloat32(floatView, options);
}

module.exports = {
  NarrationAnalyzer,
  analyzePcmFloat32,
  analyzePcmBytes,
  analyzeStereoSegments,
};
