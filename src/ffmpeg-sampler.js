"use strict";

const COMMON_FFMPEG_PATHS = [
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/opt/local/bin/ffmpeg",
  "/usr/bin/ffmpeg",
];

function resolveFfmpegBinary(preferredPath, utils, file) {
  const trimmed = typeof preferredPath === "string" ? preferredPath.trim() : "";
  if (trimmed) {
    if (file?.exists?.(trimmed) || utils?.fileInPath?.(trimmed)) {
      return trimmed;
    }
  }
  if (utils?.fileInPath?.("ffmpeg")) {
    return "ffmpeg";
  }
  for (const candidate of COMMON_FFMPEG_PATHS) {
    if (file?.exists?.(candidate) || utils?.fileInPath?.(candidate)) {
      return candidate;
    }
  }
  return null;
}

function buildFfmpegSampleArgs({
  inputPath,
  outputPath,
  startSec = 0,
  durationSec = 12,
  audioStreamIndex = null,
  streamIndex = null,
  sampleRate = 48000,
  channels = 2,
}) {
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
  if (Number.isFinite(startSec) && startSec > 0.5) {
    args.push("-ss", String(Math.floor(startSec)));
  }
  args.push("-t", String(Math.max(4, Math.min(30, Math.round(durationSec)))));
  args.push("-i", inputPath);
  args.push("-vn", "-sn", "-dn");
  if (Number.isInteger(streamIndex) && streamIndex >= 0) {
    // Absolute container stream index (mpv's ff-index): exact even when mpv reorders tracks.
    args.push("-map", `0:${streamIndex}`);
  } else if (Number.isInteger(audioStreamIndex) && audioStreamIndex >= 0) {
    args.push("-map", `0:a:${audioStreamIndex}?`);
  }
  args.push("-ac", String(channels), "-ar", String(sampleRate), "-f", "f32le", outputPath);
  return args;
}

async function sampleAudioToPcm({
  inputPath,
  startSec = 0,
  durationSec = 12,
  audioStreamIndex = null,
  streamIndex = null,
  preferredFfmpegPath = "",
  utils,
  file,
}) {
  if (!inputPath) {
    throw new Error("No media file is currently loaded.");
  }

  const ffmpegBin = resolveFfmpegBinary(preferredFfmpegPath, utils, file);
  if (!ffmpegBin) {
    throw new Error(
      "ffmpeg was not found. Install it with `brew install ffmpeg` or set its path in ClearVoice preferences.",
    );
  }

  // Each IINA window runs its own plugin instance: keep temp names unique across them.
  const tmpRel = `@tmp/clearvoice-sample-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pcm`;
  const tmpAbs = utils.resolvePath(tmpRel);
  const args = buildFfmpegSampleArgs({
    inputPath,
    outputPath: tmpAbs,
    startSec,
    durationSec,
    audioStreamIndex,
    streamIndex,
  });

  try {
    const res = await utils.exec(ffmpegBin, args);
    if (res.status !== 0) {
      const detail = (res.stderr || "").trim().split("\n").slice(-2).join(" ");
      throw new Error(detail ? `ffmpeg failed: ${detail}` : `ffmpeg exited with status ${res.status}.`);
    }

    const handle = file.handle(tmpRel, "read");
    if (!handle) {
      throw new Error("Could not read extracted audio sample.");
    }
    let bytes;
    try {
      bytes = handle.readToEnd();
    } finally {
      handle.close();
    }
    if (!bytes || bytes.byteLength < 1024) {
      throw new Error("Extracted audio sample was empty. Try seeking to a section with speech.");
    }
    return { bytes, sampleRate: 48000, channels: 2 };
  } finally {
    try {
      if (file.exists(tmpRel)) file.delete(tmpRel);
    } catch {
      // Ignore temp cleanup errors.
    }
  }
}

module.exports = {
  COMMON_FFMPEG_PATHS,
  resolveFfmpegBinary,
  buildFfmpegSampleArgs,
  sampleAudioToPcm,
};
