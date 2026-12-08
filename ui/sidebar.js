(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const els = {
    badge: $("status-badge"),
    masterToggle: $("master-toggle"),
    analyzeBtn: $("analyze-btn"),
    analyzeLabel: $("analyze-label"),
    hintText: $("hint-text"),
    errorBox: $("error-box"),
    resultSection: $("result-section"),
    headline: $("headline-value"),
    loudnessToggle: $("loudness-toggle"),
    lufsPill: $("lufs-pill"),
    curveBefore: $("curve-before"),
    curveAfter: $("curve-after"),
    knobEq: $("knob-eq"),
    knobDyn: $("knob-dyn"),
    knobTone: $("knob-tone"),
    knobMix: $("knob-mix"),
    knobTrim: $("knob-trim"),
    valEq: $("val-eq"),
    valDyn: $("val-dyn"),
    valTone: $("val-tone"),
    valMix: $("val-mix"),
    valTrim: $("val-trim"),
    abBtn: $("ab-btn"),
    findings: $("findings"),
    denoiseRow: $("denoise-row"),
    resetBtn: $("reset-btn"),
    forgetBtn: $("forget-btn"),
  };

  const segButtons = Array.from(document.querySelectorAll(".seg-btn[data-profile]"));
  const denoiseButtons = Array.from(document.querySelectorAll(".seg-btn[data-denoise]"));
  const stageButtons = Array.from(document.querySelectorAll(".stage-chip"));

  let latestState = null;
  let currentBefore = null;
  let currentAfter = null;
  let curveAnimFrame = null;
  let activeDragKey = null;
  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function drawCurvesImmediate(beforeArr, afterArr) {
    if (curveAnimFrame !== null) {
      cancelAnimationFrame(curveAnimFrame);
      curveAnimFrame = null;
    }
    currentBefore = beforeArr.slice();
    currentAfter = afterArr.slice();
    els.curveBefore.setAttribute("d", buildSvgPath(currentBefore));
    els.curveAfter.setAttribute("d", buildSvgPath(currentAfter));
  }

  function approxToneTiltDb(freq, toneDb) {
    if (Math.abs(toneDb) < 0.05) return 0;
    // Smooth shelf approximation matching 300 Hz low-shelf (-0.65x) + 2500 Hz high-shelf (1x).
    const lowWeight = 1 / (1 + (freq / 300) ** 2);
    const highWeight = 1 / (1 + (2500 / freq) ** 2);
    return (-toneDb * 0.65) * lowWeight + toneDb * highWeight;
  }

  function previewLocalCurve() {
    if (!latestState?.hasSettings || !latestState.curves?.beforeDb) return;
    const before = latestState.curves.beforeDb;
    const baseEq = latestState.curves.baseEqDb || latestState.curves.eqDb;
    const freqs = latestState.curves.freqs;
    if (!Array.isArray(baseEq) || baseEq.length !== before.length) return;

    const eqAmount = Math.max(0, Math.min(1, (knobValues.eqAmount ?? 100) / 100));
    const toneDb = Number(knobValues.toneDb ?? 0);
    const mix = latestState.enabled && !latestState.bypass ? Math.max(0, Math.min(1, (knobValues.dryWet ?? 85) / 100)) : 0;

    const after = before.map((b, i) => {
      const tilt = Array.isArray(freqs) ? approxToneTiltDb(freqs[i], toneDb) : 0;
      const eq = baseEq[i] * eqAmount + tilt;
      const wet = Math.max(-12, Math.min(12, b + eq));
      return b + (wet - b) * mix;
    });
    drawCurvesImmediate(before, after);
  }

  function animateCurves(targetBefore, targetAfter) {
    if (!Array.isArray(targetBefore) || !Array.isArray(targetAfter) || targetBefore.length < 2) {
      return;
    }

    if (curveAnimFrame !== null) {
      cancelAnimationFrame(curveAnimFrame);
      curveAnimFrame = null;
    }

    const canAnimate = !reducedMotion
      && Array.isArray(currentBefore)
      && Array.isArray(currentAfter)
      && currentBefore.length === targetBefore.length
      && currentAfter.length === targetAfter.length;

    if (!canAnimate) {
      currentBefore = targetBefore.slice();
      currentAfter = targetAfter.slice();
      els.curveBefore.setAttribute("d", buildSvgPath(currentBefore));
      els.curveAfter.setAttribute("d", buildSvgPath(currentAfter));
      return;
    }

    const startBefore = currentBefore.slice();
    const startAfter = currentAfter.slice();
    const durationMs = 200;
    const startTime = performance.now();

    const step = (now) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      // Cubic ease-out for a crisp native macOS feel.
      const ease = 1 - ((1 - t) ** 3);
      const nextBefore = new Array(targetBefore.length);
      const nextAfter = new Array(targetAfter.length);
      for (let i = 0; i < targetBefore.length; i += 1) {
        nextBefore[i] = startBefore[i] + (targetBefore[i] - startBefore[i]) * ease;
        nextAfter[i] = startAfter[i] + (targetAfter[i] - startAfter[i]) * ease;
      }
      currentBefore = nextBefore;
      currentAfter = nextAfter;
      els.curveBefore.setAttribute("d", buildSvgPath(nextBefore));
      els.curveAfter.setAttribute("d", buildSvgPath(nextAfter));

      if (t < 1) {
        curveAnimFrame = requestAnimationFrame(step);
      } else {
        curveAnimFrame = null;
      }
    };

    curveAnimFrame = requestAnimationFrame(step);
  }

  function post(name, data) {
    if (typeof iina !== "undefined" && typeof iina.postMessage === "function") {
      iina.postMessage(name, data);
    }
  }

  function formatDb(value) {
    const num = Number(value) || 0;
    const sign = num > 0 ? "+" : "";
    return `${sign}${num.toFixed(num % 1 === 0 ? 0 : 1)} dB`;
  }

  function formatTone(value) {
    const num = Math.round((Number(value) || 0) * 10) / 10;
    if (Math.abs(num) < 0.05) return "Neutral";
    const text = num.toFixed(num % 1 === 0 ? 0 : 1);
    return num > 0 ? `+${text} Bright` : `${text} Warm`;
  }

  // --- Rotary knob SVG geometry (270° sweep: -135° to +135°) ---
  const KNOB_CX = 28;
  const KNOB_CY = 28;
  const KNOB_R = 22;
  const KNOB_START_DEG = -135;
  const KNOB_END_DEG = 135;

  function polarToCartesian(cx, cy, r, angleDeg) {
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    return {
      x: cx + r * Math.cos(rad),
      y: cy + r * Math.sin(rad),
    };
  }

  function describeArc(cx, cy, r, startDeg, endDeg) {
    if (Math.abs(endDeg - startDeg) < 0.5) return "";
    const s = Math.min(startDeg, endDeg);
    const e = Math.max(startDeg, endDeg);
    const start = polarToCartesian(cx, cy, r, s);
    const end = polarToCartesian(cx, cy, r, e);
    const largeArc = e - s > 180 ? 1 : 0;
    return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
  }

  const FULL_TRACK_PATH = describeArc(KNOB_CX, KNOB_CY, KNOB_R, KNOB_START_DEG, KNOB_END_DEG);

  // Small mark just outside the ring at the knob's default (double-click target).
  function addDefaultTick(knobEl) {
    const svg = knobEl.querySelector(".knob-svg");
    if (!svg || svg.querySelector(".knob-default-tick")) return;
    const min = Number(knobEl.dataset.min);
    const max = Number(knobEl.dataset.max);
    const norm = (Number(knobEl.dataset.default) - min) / (max - min);
    const angle = KNOB_START_DEG + norm * (KNOB_END_DEG - KNOB_START_DEG);
    const inner = polarToCartesian(KNOB_CX, KNOB_CY, KNOB_R + 2.6, angle);
    const outer = polarToCartesian(KNOB_CX, KNOB_CY, KNOB_R + 5.4, angle);
    const tick = document.createElementNS("http://www.w3.org/2000/svg", "line");
    tick.setAttribute("class", "knob-default-tick");
    tick.setAttribute("x1", inner.x.toFixed(2));
    tick.setAttribute("y1", inner.y.toFixed(2));
    tick.setAttribute("x2", outer.x.toFixed(2));
    tick.setAttribute("y2", outer.y.toFixed(2));
    svg.insertBefore(tick, svg.firstChild);
  }
  const knobValues = {};

  function renderKnobVisual(knobEl, displayValue) {
    const min = Number(knobEl.dataset.min);
    const max = Number(knobEl.dataset.max);
    const bipolar = knobEl.dataset.bipolar === "true";
    const clamped = Math.max(min, Math.min(max, Number(displayValue)));
    const norm = (clamped - min) / (max - min);
    const angle = KNOB_START_DEG + norm * (KNOB_END_DEG - KNOB_START_DEG);

    const track = knobEl.querySelector(".knob-track");
    const fill = knobEl.querySelector(".knob-fill");
    const needle = knobEl.querySelector(".knob-needle");
    if (track && !track.getAttribute("d")) track.setAttribute("d", FULL_TRACK_PATH);
    if (fill) {
      fill.setAttribute(
        "d",
        bipolar
          ? describeArc(KNOB_CX, KNOB_CY, KNOB_R, 0, angle)
          : describeArc(KNOB_CX, KNOB_CY, KNOB_R, KNOB_START_DEG, angle),
      );
    }
    if (needle) {
      needle.style.transform = `rotate(${angle.toFixed(1)}deg)`;
    }
    knobEl.setAttribute("aria-valuenow", String(clamped));
    knobValues[knobEl.dataset.knob] = clamped;
  }

  function buildSvgPath(values) {
    if (!Array.isArray(values) || values.length < 2) return "";
    const width = 240;
    const height = 68;
    const midY = height / 2;
    const scaleY = (height / 2 - 6) / 12; // +/- 12 dB
    return values
      .map((db, idx) => {
        const x = (idx / (values.length - 1)) * width;
        const clamped = Math.max(-12, Math.min(12, Number(db) || 0));
        const y = midY - clamped * scaleY;
        return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  }

  function render(state) {
    latestState = state;
    if (!state) return;

    // Status badge & master toggle
    const listening = state.listening;
    if (listening) {
      els.badge.textContent = listening.paused ? "Paused" : "Listening…";
      els.badge.classList.toggle("active", !listening.paused);
    } else if (state.analyzing) {
      els.badge.textContent = "Analyzing…";
      els.badge.classList.add("active");
    } else if (state.enabled && state.hasSettings && state.bypass) {
      els.badge.textContent = "Original";
      els.badge.classList.remove("active");
    } else if (state.enabled && state.hasSettings) {
      els.badge.textContent = "Active";
      els.badge.classList.add("active");
    } else if (state.hasSettings) {
      els.badge.textContent = "Bypassed";
      els.badge.classList.remove("active");
    } else {
      els.badge.textContent = "Idle";
      els.badge.classList.remove("active");
    }

    els.masterToggle.disabled = !state.hasSettings || state.analyzing;
    els.masterToggle.checked = Boolean(state.enabled && state.hasSettings);
    els.abBtn.disabled = !(state.enabled && state.hasSettings) || state.analyzing;
    els.abBtn.classList.toggle("on", Boolean(state.bypass));
    els.abBtn.setAttribute("aria-pressed", state.bypass ? "true" : "false");

    // Analyze button
    // While listening the button stops listening, so it stays enabled.
    els.analyzeBtn.disabled = (state.analyzing || !state.hasMedia) && !listening;
    if (listening) {
      const heard = Math.floor(listening.heard);
      const total = Math.round(listening.target);
      els.analyzeLabel.textContent = listening.paused
        ? `Press play to keep listening (${heard}/${total} s)`
        : `${listening.phase === "room" ? "Checking the room" : "Listening"}… ${heard}/${total} s · Stop`;
    } else if (state.analyzing) {
      els.analyzeLabel.textContent = "Analyzing speech…";
    } else if (state.hasSettings) {
      els.analyzeLabel.textContent = "Re-analyze Here";
    } else {
      els.analyzeLabel.textContent = "Analyze & Apply";
    }

    if (!state.hasMedia) {
      els.hintText.textContent = "Open a video or audio file in IINA to analyze.";
    } else if (listening) {
      els.hintText.textContent = "ffmpeg isn't installed, so ClearVoice listens as the video plays. With ffmpeg (brew install ffmpeg) analysis is instant.";
    } else if (state.savedScope) {
      els.hintText.textContent = `Saved for this ${state.savedScope}. Seek to another part to re-analyze.`;
    } else if (state.ffmpegAvailable === false) {
      els.hintText.textContent = "Listens to the next few seconds of playback and builds a custom chain. Install ffmpeg (brew install ffmpeg) for instant analysis.";
    } else {
      els.hintText.textContent = "Samples speech at the current position and builds a custom chain.";
    }

    // Error
    if (state.error) {
      els.errorBox.textContent = state.error;
      els.errorBox.hidden = false;
    } else {
      els.errorBox.hidden = true;
    }

    // Result summary & EQ curve
    if (state.hasSettings && state.score && state.summary) {
      els.resultSection.hidden = false;
      els.headline.textContent = state.summary.kind === "optimal"
        ? `${state.summary.headline} · ${state.summary.sublabel}`
        : `${state.summary.headline} ${state.summary.sublabel}`;

      const findings = Array.isArray(state.findings) ? state.findings : [];
      els.findings.textContent = findings.length ? findings.join(" · ") : "Clean recording: light touch-up only";
      els.findings.hidden = false;

      const lufs = state.measurements?.integratedLoudness;
      els.lufsPill.textContent = Number.isFinite(lufs) ? `${lufs.toFixed(1)} LUFS` : "Analyzed";

      if (state.curves && !activeDragKey) {
        const mix = state.enabled && !state.bypass ? Math.max(0, Math.min(1, Number(state.controls?.dryWet ?? 0.85))) : 0;
        const targetBefore = state.curves.beforeDb;
        const targetAfter = targetBefore.map((b, i) => b + (state.curves.afterDb[i] - b) * mix);
        animateCurves(targetBefore, targetAfter);
      }
    } else {
      els.resultSection.hidden = true;
      currentBefore = null;
      currentAfter = null;
    }

    // Target segmented control
    segButtons.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.profile === state.profile);
    });

    // Rotary knobs
    const c = state.controls || {};
    const eqPct = Math.round((c.eqAmount ?? 1) * 100);
    const dynPct = Math.round((c.dynamicsAmount ?? 0.85) * 100);
    const toneDb = Number(c.toneDb ?? 0);
    const mixPct = Math.round((c.dryWet ?? 0.85) * 100);
    const trimDb = Number(c.outputTrimDb ?? 0);

    // Skip the knob under the pointer: state echoes from earlier live updates lag the drag.
    const knobRows = [
      ["eqAmount", els.knobEq, els.valEq, eqPct, `${eqPct}%`],
      ["dynamicsAmount", els.knobDyn, els.valDyn, dynPct, `${dynPct}%`],
      ["toneDb", els.knobTone, els.valTone, toneDb, formatTone(toneDb)],
      ["dryWet", els.knobMix, els.valMix, mixPct, `${mixPct}%`],
      ["outputTrimDb", els.knobTrim, els.valTrim, trimDb, formatDb(trimDb)],
    ];
    for (const [key, knobEl, valEl, value, label] of knobRows) {
      if (key === activeDragKey) continue;
      renderKnobVisual(knobEl, value);
      valEl.textContent = label;
    }

    // Stage chips
    const rec = state.recommended || {};
    const available = state.available; // null before analysis: every chip stays usable
    stageButtons.forEach((btn) => {
      const key = btn.dataset.stage;
      const usable = !available || Boolean(available[key]);
      const isOn = usable && Boolean(c[key]);
      const label = btn.querySelector(".chip-label")?.textContent || key;
      btn.disabled = !usable;
      btn.classList.toggle("on", isOn);
      btn.classList.toggle("na", !usable);
      // An opt-in stage the analysis suggests but that is switched off gets an accent ring.
      btn.classList.toggle("suggested", usable && !isOn && Boolean(rec[key]) && (key === "denoise" || key === "exciter"));
      btn.setAttribute("aria-pressed", String(isOn));
      btn.title = !usable
        ? `${label}: not needed for this audio`
        : isOn ? `${label} is on. Click to turn off.` : `${label} is off. Click to turn on.`;
    });

    els.loudnessToggle.checked = Boolean(c.loudness);

    // Denoise strength: only meaningful while the denoiser can run.
    const denoiseUsable = (!available || available.denoise) && Boolean(c.denoise);
    els.denoiseRow.hidden = !denoiseUsable;
    const amount = Number(c.denoiseAmount ?? 1);
    let nearest = denoiseButtons[0];
    for (const btn of denoiseButtons) {
      if (Math.abs(Number(btn.dataset.denoise) - amount) < Math.abs(Number(nearest.dataset.denoise) - amount)) nearest = btn;
    }
    denoiseButtons.forEach((btn) => btn.classList.toggle("active", btn === nearest));

    els.forgetBtn.hidden = !state.hasSettings;
  }

  // Event bindings
  els.analyzeBtn.addEventListener("click", () => {
    post("analyze", {});
  });

  els.masterToggle.addEventListener("change", () => {
    post("toggle-enabled", { enabled: els.masterToggle.checked });
  });

  segButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      post("set-profile", { profile: btn.dataset.profile });
    });
  });

  function bindKnob(knobEl, valEl, key, toControl, format) {
    const min = Number(knobEl.dataset.min);
    const max = Number(knobEl.dataset.max);
    const step = Number(knobEl.dataset.step);
    // Drags resolve to `step`; wheel and arrow keys move by the coarser wheel step if given.
    const nudge = Number(knobEl.dataset.wheelStep) || step;
    const defVal = Number(knobEl.dataset.default);
    const span = max - min;

    const quantize = (raw) => {
      const clamped = Math.max(min, Math.min(max, raw));
      const snapped = Math.round(clamped / step) * step;
      return Math.round(snapped * 1000) / 1000;
    };

    const applyDisplay = (nextDisplay, immediate, forcePost = false, sendToPlugin = true) => {
      const val = quantize(nextDisplay);
      const changed = knobValues[key] !== val;
      if (!changed && !forcePost) return;
      renderKnobVisual(knobEl, val);
      const ctrlVal = toControl(val);
      valEl.textContent = format(ctrlVal);
      if (key === "eqAmount" || key === "toneDb" || key === "dryWet") {
        previewLocalCurve();
      }
      if (sendToPlugin) {
        post("update-controls", { patch: { [key]: ctrlVal }, immediate });
      }
    };

    // Initialize visual tracks immediately before first state message.
    renderKnobVisual(knobEl, defVal);
    addDefaultTick(knobEl);

    let dragging = false;
    let startY = 0;
    let startVal = defVal;
    // The plugin retunes mpv's filters in place (af-command), so the audio can follow the
    // drag live. Throttle to keep IPC and any structural rebuilds bounded.
    const LIVE_INTERVAL_MS = 70;
    let lastLiveSend = 0;

    knobEl.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      activeDragKey = key;
      startY = e.clientY;
      startVal = knobValues[key] ?? defVal;
      knobEl.classList.add("dragging");
      knobEl.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    knobEl.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const sensitivity = e.shiftKey ? 280 : 120;
      const delta = ((startY - e.clientY) / sensitivity) * span;
      // Knob + curve preview at 60 fps locally; audio follows at ~14 Hz.
      const now = performance.now();
      const sendLive = now - lastLiveSend >= LIVE_INTERVAL_MS;
      if (sendLive) lastLiveSend = now;
      applyDisplay(startVal + delta, true, false, sendLive);
    });

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      activeDragKey = null;
      knobEl.classList.remove("dragging");
      if (knobEl.hasPointerCapture(e.pointerId)) {
        knobEl.releasePointerCapture(e.pointerId);
      }
      applyDisplay(knobValues[key] ?? startVal, true, true);
    };
    knobEl.addEventListener("pointerup", endDrag);
    knobEl.addEventListener("pointercancel", endDrag);

    knobEl.addEventListener("dblclick", () => {
      applyDisplay(defVal, true, true);
    });

    knobEl.addEventListener("wheel", (e) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      applyDisplay((knobValues[key] ?? defVal) + dir * (e.shiftKey ? step : nudge), true);
    }, { passive: false });

    knobEl.addEventListener("keydown", (e) => {
      const cur = knobValues[key] ?? defVal;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") {
        e.preventDefault();
        applyDisplay(cur + nudge, true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
        e.preventDefault();
        applyDisplay(cur - nudge, true);
      } else if (e.key === "Home") {
        e.preventDefault();
        applyDisplay(min, true);
      } else if (e.key === "End") {
        e.preventDefault();
        applyDisplay(max, true);
      }
    });
  }

  bindKnob(els.knobEq, els.valEq, "eqAmount", (v) => v / 100, (v) => `${Math.round(v * 100)}%`);
  bindKnob(els.knobDyn, els.valDyn, "dynamicsAmount", (v) => v / 100, (v) => `${Math.round(v * 100)}%`);
  bindKnob(els.knobTone, els.valTone, "toneDb", (v) => v, formatTone);
  bindKnob(els.knobMix, els.valMix, "dryWet", (v) => v / 100, (v) => `${Math.round(v * 100)}%`);
  bindKnob(els.knobTrim, els.valTrim, "outputTrimDb", (v) => v, formatDb);

  stageButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.stage;
      const next = !(latestState?.controls?.[key]);
      post("update-controls", { patch: { [key]: next }, immediate: true });
    });
  });

  els.loudnessToggle.addEventListener("change", () => {
    post("update-controls", { patch: { loudness: els.loudnessToggle.checked }, immediate: true });
  });

  denoiseButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      post("update-controls", { patch: { denoiseAmount: Number(btn.dataset.denoise) }, immediate: true });
    });
  });

  // A/B: hold to hear the original; releasing anywhere (or losing the pointer) returns.
  let abHeld = false;
  const abRelease = () => {
    if (!abHeld) return;
    abHeld = false;
    post("set-bypass", { bypass: false });
  };
  els.abBtn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || els.abBtn.disabled) return;
    abHeld = true;
    els.abBtn.setPointerCapture(e.pointerId);
    post("set-bypass", { bypass: true });
  });
  els.abBtn.addEventListener("pointerup", abRelease);
  els.abBtn.addEventListener("pointercancel", abRelease);
  els.abBtn.addEventListener("lostpointercapture", abRelease);
  els.abBtn.addEventListener("keydown", (e) => {
    if ((e.key === " " || e.key === "Enter") && !e.repeat && !abHeld) {
      e.preventDefault();
      abHeld = true;
      post("set-bypass", { bypass: true });
    }
  });
  els.abBtn.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") abRelease();
  });
  els.abBtn.addEventListener("blur", abRelease);

  els.resetBtn.addEventListener("click", () => {
    post("reset-controls", {});
  });

  els.forgetBtn.addEventListener("click", () => {
    post("forget-profile", {});
  });

  if (typeof iina !== "undefined" && typeof iina.onMessage === "function") {
    iina.onMessage("state", render);
    post("ready", {});
  }
})();
