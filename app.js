/**
 * Forever Motion — generative detection overlay + video export
 *
 * CV / mesh aesthetic: detection dots, proximity web, bounding boxes,
 * live numeric labels. Motion comes from soft tweaks to detection and
 * radius parameters (never hard jumps unless the user randomizes).
 *
 * Architecture:
 *   AppState, ImageAnalyzer, NodeGenerator, ConnectionGraph,
 *   DetectionOverlay, Renderer, Recorder, UIController
 */

(() => {
  "use strict";

  /** Mutable export canvas size — set at startup / via Canvas panel. */
  const canvasSize = { w: 1200, h: 1600 };

  // ─── Helpers ──────────────────────────────────────────────────────

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smoothstep(t) {
    t = clamp(t, 0, 1);
    return t * t * (3 - 2 * t);
  }

  function coverFit(imgW, imgH, canvasW, canvasH, zoom = 1, panX = 0, panY = 0) {
    const scale = Math.max(canvasW / imgW, canvasH / imgH) * zoom;
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    return {
      scale,
      drawW,
      drawH,
      ox: (canvasW - drawW) / 2 + panX,
      oy: (canvasH - drawH) / 2 + panY,
    };
  }

  class SeededRNG {
    constructor(seed = 1) {
      this.seed = seed >>> 0 || 1;
    }

    next() {
      let t = (this.seed += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    range(min, max) {
      return min + this.next() * (max - min);
    }

    int(min, max) {
      return Math.floor(this.range(min, max + 1));
    }

    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    }
  }

  class AnimatedValue {
    constructor(value, speed = 2.5) {
      this.value = value;
      this.target = value;
      this.speed = speed;
    }

    setTarget(t, immediate = false) {
      this.target = t;
      if (immediate) this.value = t;
    }

    update(dt) {
      const k = 1 - Math.exp(-this.speed * dt);
      this.value = lerp(this.value, this.target, k);
      return this.value;
    }
  }

  // ─── AppState ─────────────────────────────────────────────────────

  class AppState {
    constructor() {
      this.playing = false;
      this.motionMode = false;
      this.time = 0;
      this.hasImage = false;
      this.canvasWidth = 1200;
      this.canvasHeight = 1600;

      this.bgOpacity = 0.72;
      this.bgBrightness = -4;
      this.bgContrast = 12;
      // Background never animates / randomizes in motion mode
      this.bgDrift = 0;
      this.bgDriftMode = "none";

      this.analysisMode = "combined";
      this.blockSize = 18;
      this.threshold = 0.32;
      this.maxNodes = 160;
      this.minDistance = 22;

      this.shapeType = "circle";
      this.minRadius = 4;
      this.maxRadius = 14;
      this.strokeWidth = 0.9;
      this.sizeSeed = 909;
      this.overlayOpacity = 0.92;
      this.breathing = true;

      this.connDistance = 78;
      this.lineWeight = 0.55;
      this.nodeDrift = true;

      this.showBoxes = true;
      this.boxCount = 14;
      this.showLabels = true;
      this.labelDensity = 0.85;
      this.showGuides = true;
      this.showGrain = true;
      this.grainAmount = 0.28;
      this.grainTexture = "medium";

      this.animSpeed = 1.35;
      this.animMagnitude = 0.75;
      this.randInterval = 0.35;
      this.autoRandomize = true;
      this.showHud = true;

      /** Which params re-roll during motion (background excluded). */
      this.randFlags = {
        analysisMode: true,
        blockSize: true,
        threshold: true,
        maxNodes: true,
        minDistance: true,
        shapeType: true,
        minRadius: true,
        maxRadius: true,
        strokeWidth: true,
        sizeSeed: true,
        overlayOpacity: true,
        connDistance: true,
        lineWeight: true,
        boxCount: true,
        labelDensity: true,
      };

      /** Min/max ranges used when a param re-rolls in motion mode. */
      this.randRanges = {
        blockSize: { min: 10, max: 48 },
        threshold: { min: 0.15, max: 0.65 },
        maxNodes: { min: 60, max: 240 },
        minDistance: { min: 10, max: 50 },
        minRadius: { min: 1, max: 6 },
        maxRadius: { min: 8, max: 28 },
        strokeWidth: { min: 0.4, max: 2 },
        sizeSeed: { min: 0, max: 9999 },
        overlayOpacity: { min: 0.5, max: 1 },
        connDistance: { min: 30, max: 180 },
        lineWeight: { min: 0.3, max: 1.5 },
        boxCount: { min: 4, max: 28 },
        labelDensity: { min: 0.3, max: 1 },
      };

      // Live-tweaked detection + shape params (interpolated)
      this.anim = {
        overlayOpacity: new AnimatedValue(this.overlayOpacity, 2.2),
        connDistance: new AnimatedValue(this.connDistance, 2.8),
        minRadius: new AnimatedValue(this.minRadius, 3.2),
        maxRadius: new AnimatedValue(this.maxRadius, 3.2),
        threshold: new AnimatedValue(this.threshold, 2.6),
        blockSize: new AnimatedValue(this.blockSize, 2.0),
        minDistance: new AnimatedValue(this.minDistance, 2.4),
        maxNodes: new AnimatedValue(this.maxNodes, 2.0),
        boxAlpha: new AnimatedValue(1, 2.4),
        labelAlpha: new AnimatedValue(1, 2.6),
        bgZoom: new AnimatedValue(1, 0.5),
        bgPanX: new AnimatedValue(0, 0.5),
        bgPanY: new AnimatedValue(0, 0.5),
      };

      this._sizeVariationSeed = this.sizeSeed;
      this._nextRandomizeAt = this.randInterval;
      this._lastRebuildKey = "";
      this.nodesDirty = true;

      this.palette = {
        stroke: "rgba(255, 255, 255, 1)",
        fill: "rgba(255, 255, 255, 1)",
        line: "rgba(255, 255, 255, 1)",
        box: "rgba(255, 255, 255, 1)",
        label: "rgba(255, 255, 255, 0.85)",
        guide: "rgba(255, 255, 255, 0.12)",
        bg: "#000000",
      };
    }

    syncFromControls() {
      this.anim.overlayOpacity.setTarget(this.overlayOpacity);
      this.anim.connDistance.setTarget(this.connDistance);
      this.anim.minRadius.setTarget(this.minRadius);
      this.anim.maxRadius.setTarget(this.maxRadius);
      this.anim.threshold.setTarget(this.threshold);
      this.anim.blockSize.setTarget(this.blockSize);
      this.anim.minDistance.setTarget(this.minDistance);
      this.anim.maxNodes.setTarget(this.maxNodes);
    }

    /**
     * Continuous motion (video mode only).
     * In static mode, snap animated values to controls with no wobble.
     */
    updateAnimation(dt) {
      const speed = this.animSpeed;
      const mag = this.animMagnitude;
      const t = this.time;

      if (!this.playing) {
        // Static still — lock to current parameters
        this.anim.threshold.setTarget(this.threshold, true);
        this.anim.connDistance.setTarget(this.connDistance, true);
        this.anim.minRadius.setTarget(this.minRadius, true);
        this.anim.maxRadius.setTarget(this.maxRadius, true);
        this.anim.blockSize.setTarget(this.blockSize, true);
        this.anim.minDistance.setTarget(this.minDistance, true);
        this.anim.maxNodes.setTarget(this.maxNodes, true);
        this.anim.overlayOpacity.setTarget(this.overlayOpacity, true);
        this.anim.boxAlpha.setTarget(1, true);
        this.anim.labelAlpha.setTarget(1, true);
        this.anim.bgZoom.setTarget(1, true);
        this.anim.bgPanX.setTarget(0, true);
        this.anim.bgPanY.setTarget(0, true);
        return { breathPhase: 0, magnitude: mag };
      }

      const breathPhase = Math.sin(t * 1.1 * speed);

      const easeBoost = 1 + mag * 2.5;
      for (const key of ["threshold", "connDistance", "minRadius", "maxRadius", "blockSize", "minDistance", "maxNodes"]) {
        if (this.anim[key]) this.anim[key].speed = 2.4 * easeBoost;
      }

      const thrWobble = Math.sin(t * 0.9 * speed) * (0.015 + mag * 0.06);
      const connWobble = Math.sin(t * 1.15 * speed) * (4 + mag * 28);
      const rMaxWobble = Math.sin(t * 0.75 * speed + 0.8) * (0.5 + mag * 3);

      this.anim.threshold.setTarget(clamp(this.threshold + thrWobble, 0.05, 0.95));
      this.anim.connDistance.setTarget(clamp(this.connDistance + connWobble, 12, 280));
      this.anim.minRadius.setTarget(this.minRadius);
      this.anim.maxRadius.setTarget(
        clamp(Math.max(this.minRadius + 1.5, this.maxRadius + rMaxWobble), 2, 80)
      );
      this.anim.blockSize.setTarget(this.blockSize);
      this.anim.minDistance.setTarget(this.minDistance);
      this.anim.maxNodes.setTarget(this.maxNodes);
      this.anim.overlayOpacity.setTarget(
        clamp(this.overlayOpacity + Math.sin(t * 0.4 * speed) * 0.05, 0.35, 1)
      );

      this.anim.boxAlpha.setTarget(0.45 + 0.55 * (0.5 + 0.5 * Math.sin(t * 1.4 * speed)));
      this.anim.labelAlpha.setTarget(0.55 + 0.45 * (0.5 + 0.5 * Math.sin(t * 2.1 * speed + 0.5)));

      // Background is locked — no camera zoom/pan during motion
      this.anim.bgZoom.setTarget(1, true);
      this.anim.bgPanX.setTarget(0, true);
      this.anim.bgPanY.setTarget(0, true);

      for (const key of Object.keys(this.anim)) {
        this.anim[key].update(dt);
      }

      const rebuildKey = [
        this.analysisMode,
        Math.round(this.anim.threshold.value * (20 + mag * 40)),
        Math.round(this.anim.blockSize.value),
        Math.round(this.anim.minDistance.value),
        Math.round(this.anim.maxNodes.value / 5),
        this._sizeVariationSeed,
        this.shapeType,
      ].join(":");

      if (rebuildKey !== this._lastRebuildKey) {
        this.nodesDirty = true;
        this._lastRebuildKey = rebuildKey;
      }

      return { breathPhase, magnitude: mag };
    }

    _rangePair(key) {
      const r = this.randRanges[key] || { min: 0, max: 1 };
      let a = Number(r.min);
      let b = Number(r.max);
      if (!Number.isFinite(a)) a = 0;
      if (!Number.isFinite(b)) b = a;
      return a <= b ? { min: a, max: b } : { min: b, max: a };
    }

    /**
     * Motion reconfig — only selected overlay params.
     * Background (image, opacity, brightness, contrast, grain) never changes.
     */
    softReconfigure(rng, opts = {}) {
      const f = opts.forceAll
        ? Object.fromEntries(Object.keys(this.randFlags).map((k) => [k, true]))
        : this.randFlags;
      const m = clamp(this.animMagnitude, 0, 1);

      if (f.analysisMode) this.analysisMode = rng.pick(["combined", "contrast", "bright", "dark"]);
      if (f.threshold) {
        const r = this._rangePair("threshold");
        this.threshold = rng.range(r.min, r.max);
      }
      if (f.blockSize) {
        const r = this._rangePair("blockSize");
        this.blockSize = rng.int(Math.round(r.min), Math.round(r.max));
      }
      if (f.minDistance) {
        const r = this._rangePair("minDistance");
        this.minDistance = rng.int(Math.round(r.min), Math.round(r.max));
      }
      if (f.maxNodes) {
        const r = this._rangePair("maxNodes");
        this.maxNodes = rng.int(Math.round(r.min), Math.round(r.max));
      }

      if (f.shapeType) this.shapeType = rng.pick(["circle", "square", "dot"]);
      if (f.minRadius) {
        const r = this._rangePair("minRadius");
        this.minRadius = rng.range(r.min, r.max);
      }
      if (f.maxRadius) {
        const r = this._rangePair("maxRadius");
        const floor = this.minRadius + 1;
        const lo = Math.max(r.min, floor);
        const hi = Math.max(r.max, lo);
        this.maxRadius = rng.range(lo, hi);
      }
      if (f.strokeWidth) {
        const r = this._rangePair("strokeWidth");
        this.strokeWidth = rng.range(r.min, r.max);
      }
      if (f.overlayOpacity) {
        const r = this._rangePair("overlayOpacity");
        this.overlayOpacity = rng.range(r.min, r.max);
      }
      if (f.sizeSeed) {
        const r = this._rangePair("sizeSeed");
        this.sizeSeed = rng.int(Math.round(r.min), Math.round(r.max));
        this._sizeVariationSeed = rng.int(Math.round(r.min), Math.round(r.max));
      } else {
        this._sizeVariationSeed = (this._sizeVariationSeed + rng.int(1, 500)) % 10000;
      }

      if (f.connDistance) {
        const r = this._rangePair("connDistance");
        this.connDistance = rng.range(r.min, r.max);
      }
      if (f.lineWeight) {
        const r = this._rangePair("lineWeight");
        this.lineWeight = rng.range(r.min, r.max);
      }
      if (f.boxCount) {
        const r = this._rangePair("boxCount");
        this.boxCount = rng.int(Math.round(r.min), Math.round(r.max));
      }
      if (f.labelDensity) {
        const r = this._rangePair("labelDensity");
        this.labelDensity = rng.range(r.min, r.max);
      }

      const snap = m > 0.85;
      this.anim.threshold.setTarget(this.threshold, snap);
      this.anim.blockSize.setTarget(this.blockSize, snap);
      this.anim.minDistance.setTarget(this.minDistance, snap);
      this.anim.maxNodes.setTarget(this.maxNodes, snap);
      this.anim.minRadius.setTarget(this.minRadius, snap);
      this.anim.maxRadius.setTarget(this.maxRadius, snap);
      this.anim.connDistance.setTarget(this.connDistance, snap);
      this.anim.overlayOpacity.setTarget(this.overlayOpacity, snap);

      this.nodesDirty = true;
      this._lastRebuildKey = "";

      const hi = clamp(this.randInterval, 0.02, 5);
      const lo = 0.02;
      const fastBias = Math.pow(rng.next(), 1 + m * 2);
      return clamp(lerp(hi, lo, fastBias * m + rng.next() * (1 - m) * 0.35), 0.02, 5);
    }

    /**
     * Manual “Randomize all” / Regenerate — overlay params only.
     * Never touches background image settings. Does not change checkboxes.
     */
    randomizeAllParams(rng, opts = {}) {
      this.softReconfigure(rng, { forceAll: true });

      this.breathing = rng.next() > 0.25;
      this.nodeDrift = rng.next() > 0.2;
      this.showBoxes = true;
      this.showLabels = true;
      this.showGuides = rng.next() > 0.35;
      // Background intentionally untouched: bgOpacity, brightness, contrast, grain, image

      if (!opts.keepMotionTiming) {
        this.animSpeed = rng.range(0.5, 2.2);
        this.animMagnitude = rng.range(0.35, 1);
        this.randInterval = rng.range(0.02, 5);
      }

      this.syncFromControls();
      this.nodesDirty = true;
      this._lastRebuildKey = "";
    }

    randomizeMotion(rng) {
      this.animSpeed = clamp(rng.range(0.9, 1.9), 0.1, 3);
      this.animMagnitude = clamp(rng.range(0.45, 1), 0, 1);
      this.randInterval = rng.range(0.02, 5);
      const next = this.softReconfigure(rng);
      this._nextRandomizeAt = this.time + (typeof next === "number" ? next : this.randInterval);
    }

    randomizeAll(rng) {
      this.randomizeAllParams(rng, { keepMotionTiming: false });
      this._nextRandomizeAt = this.time + this.randInterval;
    }

    applyPreset(preset) {
      Object.assign(this, preset.params);
      this._sizeVariationSeed = this.sizeSeed;
      this._lastRebuildKey = "";
      this.syncFromControls();
      this.nodesDirty = true;
      this._nextRandomizeAt = this.time + this.randInterval;
    }
  }

  // ─── ImageAnalyzer ────────────────────────────────────────────────

  class ImageAnalyzer {
    constructor() {
      this.source = null;
      this.offscreen = document.createElement("canvas");
      this.ctx = this.offscreen.getContext("2d", { willReadFrequently: true });
      this.width = 0;
      this.height = 0;
    }

    setImage(img) {
      this.source = img;
      this.width = img.naturalWidth || img.width;
      this.height = img.naturalHeight || img.height;
      this.offscreen.width = this.width;
      this.offscreen.height = this.height;
      this.ctx.clearRect(0, 0, this.width, this.height);
      this.ctx.drawImage(img, 0, 0);
    }

    /**
     * Feature analysis:
     * 1. Sample luminance on a block grid
     * 2. Score by mode (bright / dark / local contrast / combined)
     * 3. Keep only local score peaks (not every grid cell)
     * 4. Refine each peak to a weighted pixel centroid inside the block
     *    so points sit on real contours instead of a rigid lattice
     */
    analyze(blockSize, mode) {
      if (!this.source) return [];

      const bs = Math.max(4, Math.floor(blockSize));
      const cols = Math.floor(this.width / bs);
      const rows = Math.floor(this.height / bs);
      if (cols < 1 || rows < 1) return [];

      const lumGrid = new Float32Array(cols * rows);
      const blockPix = [];

      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const sx = gx * bs;
          const sy = gy * bs;
          const w = Math.min(bs, this.width - sx);
          const h = Math.min(bs, this.height - sy);
          const data = this.ctx.getImageData(sx, sy, w, h).data;
          let sum = 0;
          const n = w * h;
          const lums = new Float32Array(n);
          let pi = 0;
          for (let i = 0; i < data.length; i += 4) {
            const lum = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
            lums[pi++] = lum;
            sum += lum;
          }
          lumGrid[gy * cols + gx] = sum / n;
          blockPix.push({ sx, sy, w, h, lums });
        }
      }

      const scoreGrid = new Float32Array(cols * rows);
      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const idx = gy * cols + gx;
          const lum = lumGrid[idx];
          let score = lum;

          if (mode === "bright") {
            score = lum;
          } else if (mode === "dark") {
            score = 1 - lum;
          } else {
            // Contrast / combined: local Laplacian-style difference + mild gradient
            let neighborSum = 0;
            let neighborCount = 0;
            let gxSum = 0;
            let gySum = 0;
            for (let dy = -1; dy <= 1; dy++) {
              for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = gx + dx;
                const ny = gy + dy;
                if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
                const nl = lumGrid[ny * cols + nx];
                neighborSum += nl;
                neighborCount++;
                gxSum += dx * nl;
                gySum += dy * nl;
              }
            }
            const neighborAvg = neighborCount ? neighborSum / neighborCount : lum;
            const contrast = Math.abs(lum - neighborAvg);
            const grad = Math.hypot(gxSum, gySum) / Math.max(1, neighborCount);
            if (mode === "contrast") {
              score = clamp(contrast * 2.8 + grad * 1.4, 0, 1);
            } else {
              const emphasis = Math.abs(lum - 0.5) * 2;
              score = clamp(contrast * 2.1 + grad * 0.9 + emphasis * 0.22, 0, 1);
            }
          }
          scoreGrid[idx] = score;
        }
      }

      const cells = [];
      for (let gy = 0; gy < rows; gy++) {
        for (let gx = 0; gx < cols; gx++) {
          const idx = gy * cols + gx;
          const score = scoreGrid[idx];
          if (score < 0.02) continue;

          // Local peak only — suppresses the rigid grid look
          let isPeak = true;
          for (let dy = -1; dy <= 1 && isPeak; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = gx + dx;
              const ny = gy + dy;
              if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
              if (scoreGrid[ny * cols + nx] > score + 1e-6) {
                isPeak = false;
                break;
              }
            }
          }
          if (!isPeak) continue;

          const block = blockPix[idx];
          const refined = this._refinePeak(block, mode, lumGrid[idx]);
          cells.push({
            gx,
            gy,
            x: refined.x,
            y: refined.y,
            lum: lumGrid[idx],
            score,
          });
        }
      }

      return cells;
    }

    /** Pull the sample point toward the strongest feature inside the block. */
    _refinePeak(block, mode, blockLum) {
      const { sx, sy, w, h, lums } = block;
      let weightSum = 0;
      let wx = 0;
      let wy = 0;
      let best = -1;
      let bestX = sx + w * 0.5;
      let bestY = sy + h * 0.5;

      for (let py = 0; py < h; py++) {
        for (let px = 0; px < w; px++) {
          const lum = lums[py * w + px];
          let weight = 0;
          if (mode === "bright") {
            weight = Math.max(0, lum - blockLum) + Math.max(0, lum - 0.55) * 0.5;
          } else if (mode === "dark") {
            weight = Math.max(0, blockLum - lum) + Math.max(0, 0.45 - lum) * 0.5;
          } else {
            weight = Math.abs(lum - blockLum);
          }
          if (weight <= 0.004) continue;
          weightSum += weight;
          wx += (sx + px + 0.5) * weight;
          wy += (sy + py + 0.5) * weight;
          if (weight > best) {
            best = weight;
            bestX = sx + px + 0.5;
            bestY = sy + py + 0.5;
          }
        }
      }

      if (weightSum > 1e-6) {
        // Blend centroid with strongest pixel so points hug contours without collapsing
        const cx = wx / weightSum;
        const cy = wy / weightSum;
        return {
          x: cx * 0.65 + bestX * 0.35,
          y: cy * 0.65 + bestY * 0.35,
        };
      }
      return { x: sx + w * 0.5, y: sy + h * 0.5 };
    }

    mapToCanvas(x, y, canvasW, canvasH) {
      if (!this.source) return { x: 0, y: 0 };
      const fit = coverFit(this.width, this.height, canvasW, canvasH);
      return {
        x: fit.ox + x * fit.scale,
        y: fit.oy + y * fit.scale,
        scale: fit.scale,
      };
    }
  }

  // ─── NodeGenerator ────────────────────────────────────────────────

  class NodeGenerator {
    generate(cells, state, analyzer, canvasW, canvasH) {
      const thr = state.anim.threshold.value;
      const rng = new SeededRNG(state._sizeVariationSeed >>> 0 || 1);
      const minDist = Math.max(4, state.anim.minDistance.value);
      const maxNodes = Math.max(10, Math.round(state.anim.maxNodes.value));
      const minDistSq = minDist * minDist;

      // Rank by image score only — no artificial focus blob
      const ranked = cells
        .map((c) => {
          const mapped = analyzer.mapToCanvas(c.x, c.y, canvasW, canvasH);
          return { cell: c, mapped, score: c.score };
        })
        .filter((c) => c.score >= thr * 0.72)
        .sort((a, b) => b.score - a.score);

      const nodes = [];

      for (const item of ranked) {
        if (nodes.length >= maxNodes) break;

        // Tiny seed jitter breaks residual lattice alignment without leaving the feature
        const jitter = 0.35 + item.score * 1.1;
        const px = item.mapped.x + (rng.next() - 0.5) * jitter * 2;
        const py = item.mapped.y + (rng.next() - 0.5) * jitter * 2;

        let ok = true;
        for (const n of nodes) {
          const dx = n.baseX - px;
          const dy = n.baseY - py;
          if (dx * dx + dy * dy < minDistSq) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;

        const t = clamp((item.score - thr) / Math.max(1e-6, 1 - thr), 0, 1);
        nodes.push({
          x: px,
          y: py,
          baseX: px,
          baseY: py,
          score: item.score,
          lum: item.cell.lum,
          radius: 0,
          radiusNorm: t * (0.8 + rng.next() * 0.4),
          shapeType: state.shapeType,
          phase: rng.range(0, Math.PI * 2),
          driftAmp: rng.range(1.2, 5.5),
          driftSpeed: rng.range(0.35, 1.25),
          seed: rng.next(),
          id: rng.int(100, 9999),
          labelValue: rng.range(-40, 1200),
          labelSpeed: rng.range(12, 55),
          visible: 1,
        });
      }

      return nodes;
    }

    updateNodes(nodes, state, time, breathPhase) {
      const minR = state.anim.minRadius.value;
      const maxR = state.anim.maxRadius.value;
      const thr = state.anim.threshold.value;
      const driftOn = state.nodeDrift;
      const speed = state.animSpeed;
      const mag = state.animMagnitude;

      for (const n of nodes) {
        const above = n.score - thr;
        const targetVis = above > 0 ? 1 : clamp(1 + above / 0.08, 0, 1);
        n.visible = lerp(n.visible, targetVis, 0.12 + mag * 0.2);

        let r = lerp(minR, maxR, clamp(n.radiusNorm, 0, 1));
        if (state.breathing && state.playing) {
          r *= 1 + (0.12 + mag * 0.2) * Math.sin(time * 1.55 * speed + n.phase) * (0.4 + 0.6 * breathPhase);
        }
        n.radius = Math.max(0.4, r);
        n.shapeType = state.shapeType;

        if (driftOn && state.playing) {
          const amp = n.driftAmp * (0.6 + mag * 2.2);
          const jx = Math.sin(time * n.driftSpeed * speed + n.phase) * amp;
          const jy = Math.cos(time * n.driftSpeed * 0.9 * speed + n.phase * 1.4) * amp;
          const micro = (0.4 + mag * 1.8) * Math.sin(time * (5 + mag * 8) * speed + n.seed * 20);
          n.x = n.baseX + jx + micro;
          n.y = n.baseY + jy + micro * 0.7;
        } else {
          n.x = n.baseX;
          n.y = n.baseY;
        }

        if (state.playing) {
          n.labelDisplay =
            n.labelValue + Math.sin(time * n.labelSpeed * (0.2 + mag * 0.5) + n.phase) * (18 + n.score * 55 + mag * 80);
        } else {
          n.labelDisplay = n.labelValue + n.score * 40;
        }
      }
    }
  }

  // ─── ConnectionGraph ──────────────────────────────────────────────

  class ConnectionGraph {
    build(nodes, maxDist) {
      const edges = [];
      const maxSq = maxDist * maxDist;
      const n = nodes.length;
      for (let i = 0; i < n; i++) {
        if (nodes[i].visible < 0.15) continue;
        const a = nodes[i];
        for (let j = i + 1; j < n; j++) {
          if (nodes[j].visible < 0.15) continue;
          const b = nodes[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < maxSq && d2 > 1) {
            edges.push({ i, j, dist: Math.sqrt(d2) });
          }
        }
      }
      return edges;
    }
  }

  // ─── DetectionOverlay (boxes + labels) ────────────────────────────

  class DetectionOverlay {
    constructor() {
      this.boxes = [];
      this.guides = [];
      this._boxSeed = 1;
    }

    rebuild(nodes, state) {
      const visible = nodes.filter((n) => n.visible > 0.35);
      const rng = new SeededRNG((state._sizeVariationSeed + 17) >>> 0);
      this._boxSeed = state._sizeVariationSeed;

      const count = Math.min(state.boxCount, Math.max(0, Math.floor(visible.length / 2)));
      const boxes = [];
      const used = new Set();

      // Prefer high-score nodes as box anchors
      const ranked = [...visible].sort((a, b) => b.score - a.score);

      for (const anchor of ranked) {
        if (boxes.length >= count) break;
        if (used.has(anchor.id)) continue;

        const cluster = [anchor];
        used.add(anchor.id);
        const radius = 40 + anchor.score * 70;

        for (const other of visible) {
          if (used.has(other.id)) continue;
          const dx = other.x - anchor.x;
          const dy = other.y - anchor.y;
          if (dx * dx + dy * dy < radius * radius) {
            cluster.push(other);
            used.add(other.id);
            if (cluster.length >= 6) break;
          }
        }

        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const n of cluster) {
          minX = Math.min(minX, n.x - n.radius);
          minY = Math.min(minY, n.y - n.radius);
          maxX = Math.max(maxX, n.x + n.radius);
          maxY = Math.max(maxY, n.y + n.radius);
        }

        const pad = 8 + rng.range(4, 22);
        boxes.push({
          x: minX - pad,
          y: minY - pad,
          w: maxX - minX + pad * 2,
          h: maxY - minY + pad * 2,
          phase: rng.range(0, Math.PI * 2),
          pulse: rng.range(0.6, 1.4),
          code: rng.int(100, 999),
          filled: rng.next() < 0.18,
        });
      }

      this.boxes = boxes;

      // Faint large guide arcs (background geometry)
      this.guides = [];
      if (state.showGuides) {
        for (let i = 0; i < 3; i++) {
          this.guides.push({
            x: rng.range(canvasSize.w * 0.15, canvasSize.w * 0.85),
            y: rng.range(canvasSize.h * 0.15, canvasSize.h * 0.85),
            r: rng.range(180, 520),
            start: rng.range(0, Math.PI * 2),
            sweep: rng.range(0.4, 1.8),
          });
        }
      }
    }

    maybeRebuild(nodes, state) {
      if (this._boxSeed !== state._sizeVariationSeed || this.boxes.length === 0) {
        this.rebuild(nodes, state);
      }
    }
  }

  // ─── Renderer ─────────────────────────────────────────────────────

  class Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this._grainTexture = "medium";
      this._grain = this._makeGrainPattern(256, "medium");
      this.resize(canvasSize.w, canvasSize.h);
    }

    resize(w, h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    _makeGrainPattern(size, texture = "medium") {
      const c = document.createElement("canvas");
      c.width = size;
      c.height = size;
      const g = c.getContext("2d");
      const img = g.createImageData(size, size);
      const d = img.data;

      const spec = {
        fine: { cell: 1, soft: 0.9, bias: 0 },
        medium: { cell: 2, soft: 0.75, bias: 0 },
        coarse: { cell: 4, soft: 0.55, bias: 8 },
        film: { cell: 2, soft: 0.45, bias: 18 },
      }[texture] || { cell: 2, soft: 0.75, bias: 0 };

      const cell = spec.cell;
      for (let y = 0; y < size; y += cell) {
        for (let x = 0; x < size; x += cell) {
          let v = (Math.random() * 255) | 0;
          if (texture === "film") {
            v = clamp(v + (((x * 17 + y * 31) % 40) - 20), 0, 255);
          }
          v = clamp(Math.round(v * spec.soft + (128 + spec.bias) * (1 - spec.soft)), 0, 255);
          for (let dy = 0; dy < cell; dy++) {
            for (let dx = 0; dx < cell; dx++) {
              const px = x + dx;
              const py = y + dy;
              if (px >= size || py >= size) continue;
              const i = (py * size + px) * 4;
              d[i] = v;
              d[i + 1] = v;
              d[i + 2] = v;
              d[i + 3] = 255;
            }
          }
        }
      }
      g.putImageData(img, 0, 0);
      return c;
    }

    setGrainTexture(texture) {
      if (texture === this._grainTexture) return;
      this._grainTexture = texture;
      this._grain = this._makeGrainPattern(256, texture);
    }

    clear(state) {
      const ctx = this.ctx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = state.palette.bg;
      ctx.fillRect(0, 0, canvasSize.w, canvasSize.h);
    }

    drawBackground(analyzer, state) {
      if (!analyzer.source) return;
      const ctx = this.ctx;
      const fit = coverFit(
        analyzer.width,
        analyzer.height,
        canvasSize.w,
        canvasSize.h,
        state.anim.bgZoom.value,
        state.anim.bgPanX.value,
        state.anim.bgPanY.value
      );

      ctx.save();
      ctx.globalAlpha = state.bgOpacity;
      const contrast = 1 + state.bgContrast / 100;
      const brightness = 1 + state.bgBrightness / 100;
      ctx.filter = `brightness(${brightness}) contrast(${contrast})`;
      ctx.drawImage(analyzer.source, fit.ox, fit.oy, fit.drawW, fit.drawH);
      ctx.filter = "none";
      ctx.restore();
    }

    drawGrain(state) {
      if (!state.showGrain || state.grainAmount <= 0.001) return;
      this.setGrainTexture(state.grainTexture || "medium");
      const ctx = this.ctx;
      const amt = state.grainAmount;

      ctx.save();
      ctx.globalAlpha = amt * 0.55;
      ctx.globalCompositeOperation = "overlay";
      // Static grain — fixed tile, does not scroll or animate
      for (let y = 0; y < canvasSize.h; y += 256) {
        for (let x = 0; x < canvasSize.w; x += 256) {
          ctx.drawImage(this._grain, x, y);
        }
      }
      ctx.globalCompositeOperation = "soft-light";
      ctx.globalAlpha = amt * 0.35;
      for (let y = 0; y < canvasSize.h; y += 256) {
        for (let x = 0; x < canvasSize.w; x += 256) {
          ctx.drawImage(this._grain, x, y);
        }
      }
      ctx.restore();
    }

    drawGuides(overlay, state) {
      if (!state.showGuides || !overlay.guides.length) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.strokeStyle = state.palette.guide;
      ctx.lineWidth = 1;
      ctx.globalAlpha = state.anim.overlayOpacity.value * 0.5;

      for (const g of overlay.guides) {
        ctx.beginPath();
        ctx.arc(g.x, g.y, g.r, g.start, g.start + g.sweep);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawConnections(nodes, edges, state) {
      const ctx = this.ctx;
      const maxD = state.anim.connDistance.value;
      const baseAlpha = state.anim.overlayOpacity.value * 0.7;
      ctx.save();
      ctx.strokeStyle = state.palette.line;
      ctx.lineWidth = state.lineWeight;
      ctx.lineCap = "round";

      for (const e of edges) {
        const a = nodes[e.i];
        const b = nodes[e.j];
        const fade = 1 - e.dist / maxD;
        const vis = Math.min(a.visible, b.visible);
        ctx.globalAlpha = baseAlpha * smoothstep(fade) * vis * 0.85;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawShapes(nodes, state) {
      const ctx = this.ctx;
      const alpha = state.anim.overlayOpacity.value;
      const stroke = state.strokeWidth;

      ctx.save();
      ctx.strokeStyle = state.palette.stroke;
      ctx.fillStyle = state.palette.fill;
      ctx.lineWidth = stroke;

      for (const n of nodes) {
        if (n.visible < 0.05) continue;
        const a = alpha * n.visible * (0.55 + 0.45 * n.score);
        ctx.globalAlpha = a;

        if (n.shapeType === "square") {
          const s = n.radius * 2;
          ctx.beginPath();
          ctx.rect(n.x - n.radius, n.y - n.radius, s, s);
          ctx.stroke();
          // Center dot
          ctx.beginPath();
          ctx.arc(n.x, n.y, Math.max(1.2, stroke * 1.1), 0, Math.PI * 2);
          ctx.fill();
        } else if (n.shapeType === "dot") {
          ctx.beginPath();
          ctx.arc(n.x, n.y, Math.max(1.2, n.radius * 0.55), 0, Math.PI * 2);
          ctx.fill();
        } else {
          // Circle outline + center dot
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(n.x, n.y, Math.max(1.2, stroke * 1.1), 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    drawBoxes(overlay, state, time) {
      if (!state.showBoxes || !overlay.boxes.length) return;
      const ctx = this.ctx;
      const alpha = state.anim.overlayOpacity.value * state.anim.boxAlpha.value;

      ctx.save();
      ctx.strokeStyle = state.palette.box;
      ctx.fillStyle = state.palette.fill;
      ctx.lineWidth = Math.max(0.75, state.strokeWidth * 0.85);

      for (const b of overlay.boxes) {
        const pulse = 1 + 0.04 * Math.sin(time * 1.8 * state.animSpeed * b.pulse + b.phase);
        const w = b.w * pulse;
        const h = b.h * pulse;
        const x = b.x + (b.w - w) / 2;
        const y = b.y + (b.h - h) / 2;
        const cx = x + w / 2;
        const cy = y + h / 2;

        ctx.globalAlpha = alpha * (0.55 + 0.45 * (0.5 + 0.5 * Math.sin(time * b.pulse + b.phase)));
        ctx.strokeRect(x, y, w, h);
        if (b.filled) {
          ctx.globalAlpha *= 0.25;
          ctx.fillStyle = "rgba(255,255,255,0.08)";
          ctx.fillRect(x, y, w, h);
          ctx.fillStyle = state.palette.fill;
        }

        // Center dot inside box
        ctx.globalAlpha = alpha * 0.95;
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1.3, state.strokeWidth), 0, Math.PI * 2);
        ctx.fill();

        const tick = Math.min(10, Math.min(w, h) * 0.2);
        ctx.beginPath();
        ctx.moveTo(x, y + tick);
        ctx.lineTo(x, y);
        ctx.lineTo(x + tick, y);
        ctx.moveTo(x + w - tick, y);
        ctx.lineTo(x + w, y);
        ctx.lineTo(x + w, y + tick);
        ctx.moveTo(x + w, y + h - tick);
        ctx.lineTo(x + w, y + h);
        ctx.lineTo(x + w - tick, y + h);
        ctx.moveTo(x + tick, y + h);
        ctx.lineTo(x, y + h);
        ctx.lineTo(x, y + h - tick);
        ctx.stroke();
      }
      ctx.restore();
    }

    drawLabels(nodes, overlay, state, time) {
      if (!state.showLabels) return;
      const ctx = this.ctx;
      const alpha = state.anim.overlayOpacity.value * state.anim.labelAlpha.value;
      ctx.save();
      ctx.fillStyle = state.palette.label;
      ctx.font = "10px 'IBM Plex Mono', ui-monospace, monospace";
      ctx.textBaseline = "bottom";

      // Numbers next to every visible shape (density gates sparsity)
      for (const n of nodes) {
        if (n.visible < 0.25) continue;
        if (n.seed > state.labelDensity) continue;
        ctx.globalAlpha = alpha * n.visible * 0.9;
        const text =
          typeof n.labelDisplay === "number"
            ? n.labelDisplay.toFixed(4)
            : (n.score * 100).toFixed(4);
        const ox = n.radius + 5;
        ctx.fillText(text, n.x + ox, n.y - 4);
      }

      if (state.showBoxes) {
        ctx.font = "11px 'IBM Plex Mono', ui-monospace, monospace";
        for (const b of overlay.boxes) {
          ctx.globalAlpha = alpha * 0.9;
          const val = (b.code + Math.sin(time * 2.5 + b.phase) * 12).toFixed(4);
          ctx.fillText(val, b.x + b.w + 4, b.y + 12);
        }
      }

      ctx.restore();
    }

    drawHud(state, nodeCount) {
      if (!state.showHud) return;
      const ctx = this.ctx;
      ctx.save();
      ctx.font = "11px 'IBM Plex Mono', ui-monospace, monospace";
      ctx.fillStyle = "rgba(255, 255, 255, 0.35)";
      ctx.textBaseline = "top";
      const lines = [
        `seed ${state.sizeSeed}`,
        `t ${state.time.toFixed(1)}s · ${nodeCount} pts`,
        `${state.analysisMode} · mag ${state.animMagnitude.toFixed(2)}`,
      ];
      let y = 16;
      for (const line of lines) {
        ctx.fillText(line, 16, y);
        y += 14;
      }
      ctx.restore();
    }

    /**
     * Paint order:
     * clear → background → grain → guides → connections → shapes → boxes → labels → HUD
     */
    render(state, analyzer, nodes, edges, overlay) {
      this.clear(state);
      this.drawBackground(analyzer, state);
      this.drawGrain(state);
      this.drawGuides(overlay, state);
      this.drawConnections(nodes, edges, state);
      this.drawShapes(nodes, state);
      this.drawBoxes(overlay, state, state.time);
      this.drawLabels(nodes, overlay, state, state.time);
      this.drawHud(state, nodes.filter((n) => n.visible > 0.2).length);
    }
  }

  // ─── Recorder ─────────────────────────────────────────────────────

  class Recorder {
    constructor(canvas) {
      this.canvas = canvas;
      this.mediaRecorder = null;
      this.chunks = [];
      this.recording = false;
      this.blob = null;
      this.mimeType = "";
      this.onStatus = null;
    }

    _pickMime() {
      const types = [
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/webm",
      ];
      for (const t of types) {
        if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
      }
      return "";
    }

    start() {
      if (this.recording) return false;
      if (!window.MediaRecorder || !this.canvas.captureStream) {
        this._emit("unsupported");
        return false;
      }

      this.mimeType = this._pickMime();
      if (!this.mimeType) {
        this._emit("unsupported");
        return false;
      }

      this.chunks = [];
      this.blob = null;

      let stream;
      try {
        stream = this.canvas.captureStream(30);
      } catch (err) {
        console.error(err);
        this._emit("error");
        return false;
      }

      try {
        this.mediaRecorder = new MediaRecorder(stream, {
          mimeType: this.mimeType,
          videoBitsPerSecond: 8_000_000,
        });
      } catch (err) {
        this.mediaRecorder = new MediaRecorder(stream, { mimeType: this.mimeType });
      }

      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.chunks.push(e.data);
      };

      this.mediaRecorder.onstop = () => {
        this.blob = new Blob(this.chunks, { type: this.mimeType || "video/webm" });
        this.recording = false;
        this._emit("stopped");
        stream.getTracks().forEach((t) => t.stop());
      };

      this.mediaRecorder.start(200);
      this.recording = true;
      this._emit("started");
      return true;
    }

    stop() {
      if (!this.recording || !this.mediaRecorder) return;
      if (this.mediaRecorder.state !== "inactive") this.mediaRecorder.stop();
    }

    download(filename = "brand-motion.webm") {
      if (!this.blob) return false;
      const url = URL.createObjectURL(this.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      return true;
    }

    _emit(status) {
      if (typeof this.onStatus === "function") this.onStatus(status, this);
    }
  }

  // ─── Demo image + default preset ──────────────────────────────────

  function loadDemoImage() {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to load assets/demo.png"));
      img.src = "assets/demo.png";
    });
  }

  const PRESETS = {
    blobDetection: {
      name: "Defaults",
      params: {
        bgOpacity: 0.72,
        bgBrightness: -4,
        bgContrast: 12,
        bgDrift: 0,
        bgDriftMode: "none",
        analysisMode: "combined",
        blockSize: 18,
        threshold: 0.32,
        maxNodes: 160,
        minDistance: 22,
        shapeType: "circle",
        minRadius: 4,
        maxRadius: 14,
        strokeWidth: 0.9,
        sizeSeed: 909,
        overlayOpacity: 0.92,
        breathing: true,
        connDistance: 78,
        lineWeight: 0.55,
        nodeDrift: true,
        showBoxes: true,
        boxCount: 14,
        showLabels: true,
        labelDensity: 0.85,
        showGuides: true,
        showGrain: true,
        grainAmount: 0.28,
        grainTexture: "medium",
        animSpeed: 1.35,
        animMagnitude: 0.75,
        randInterval: 0.35,
        autoRandomize: true,
        showHud: true,
      },
    },
  };

  // ─── UIController ─────────────────────────────────────────────────

  class UIController {
    constructor(app) {
      this.app = app;
      this.bindings = [];
    }

    bind() {
      const s = this.app.state;

      const range = (id, key, parse = Number, onChange) => {
        const el = document.getElementById(id);
        const out = document.getElementById("out-" + id);
        if (!el) return;
        const syncOut = () => {
          if (out) {
            const v = s[key];
            out.textContent =
              typeof v === "number" && !Number.isInteger(v)
                ? (Math.round(v * 1000) / 1000).toString()
                : String(v);
          }
        };
        el.value = s[key];
        syncOut();
        el.addEventListener("input", () => {
          s[key] = parse(el.value);
          syncOut();
          if (onChange) onChange();
          else s.syncFromControls();
        });
        this.bindings.push({ el, key, syncOut, parse });
      };

      const select = (id, key, onChange) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.value = s[key];
        el.addEventListener("change", () => {
          s[key] = el.value;
          if (onChange) onChange();
          else s.syncFromControls();
        });
        this.bindings.push({ el, key, isSelect: true });
      };

      const check = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = !!s[key];
        el.addEventListener("change", () => {
          s[key] = el.checked;
        });
        this.bindings.push({ el, key, isCheck: true });
      };

      const dirty = () => {
        s.nodesDirty = true;
        s.syncFromControls();
      };

      range("bg-opacity", "bgOpacity");
      range("bg-brightness", "bgBrightness");
      range("bg-contrast", "bgContrast");
      check("show-grain", "showGrain");
      range("grain-amount", "grainAmount");
      select("grain-texture", "grainTexture", () => {
        this.app.renderer.setGrainTexture(s.grainTexture);
      });

      const numField = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.value = s[key];
        el.addEventListener("input", () => {
          const n = Number(el.value);
          if (!Number.isFinite(n)) return;
          s[key] = n;
          this.markCanvasPresetCustom();
        });
        this.bindings.push({ el, key });
      };
      numField("canvas-width", "canvasWidth");
      numField("canvas-height", "canvasHeight");

      document.querySelectorAll(".preset-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const w = Number(btn.dataset.w);
          const h = Number(btn.dataset.h);
          document.querySelectorAll(".preset-btn").forEach((b) => b.classList.remove("is-active"));
          btn.classList.add("is-active");
          if (btn.dataset.preset === "custom") return;
          s.canvasWidth = w;
          s.canvasHeight = h;
          const wEl = document.getElementById("canvas-width");
          const hEl = document.getElementById("canvas-height");
          if (wEl) wEl.value = w;
          if (hEl) hEl.value = h;
          this.app.applyCanvasSize(w, h);
        });
      });

      const ANALYSIS_HELP = {
        combined:
          "Keeps local score peaks, then pulls each point to a contrast/tone centroid inside its block — edges and tonal breaks both rank high.",
        contrast:
          "Scores blocks by luminance difference vs neighbors plus local gradient; only peak cells survive, refined onto the strongest edge pixels.",
        bright:
          "Scores by average luminance, keeps bright local peaks, and anchors each point on the brightest pixels inside the block.",
        dark:
          "Scores by inverted luminance, keeps dark local peaks, and anchors each point on the darkest pixels inside the block.",
      };
      const updateAnalysisHelp = () => {
        const help = document.getElementById("analysis-mode-help");
        if (help) help.textContent = ANALYSIS_HELP[s.analysisMode] || "";
      };
      select("analysis-mode", "analysisMode", () => {
        dirty();
        updateAnalysisHelp();
        const m = document.getElementById("motion-analysis-mode");
        if (m) m.value = s.analysisMode;
      });
      updateAnalysisHelp();
      range("block-size", "blockSize", Number, dirty);
      range("threshold", "threshold", Number, dirty);
      range("max-nodes", "maxNodes", Number, dirty);
      range("min-distance", "minDistance", Number, dirty);

      select("shape-type", "shapeType", () => {
        s.syncFromControls();
        s.nodesDirty = true;
        const m = document.getElementById("motion-shape-type");
        if (m) m.value = s.shapeType;
      });
      range("min-radius", "minRadius", Number, () => s.syncFromControls());
      range("max-radius", "maxRadius", Number, () => s.syncFromControls());
      range("stroke-width", "strokeWidth");
      range("size-seed", "sizeSeed", Number, () => {
        s._sizeVariationSeed = s.sizeSeed;
        dirty();
      });
      range("overlay-opacity", "overlayOpacity", Number, () => s.syncFromControls());
      check("breathing", "breathing");

      range("conn-distance", "connDistance", Number, () => s.syncFromControls());
      range("line-weight", "lineWeight");
      check("node-drift", "nodeDrift");

      check("show-boxes", "showBoxes");
      range("box-count", "boxCount", Number, () => {
        this.app.overlay.rebuild(this.app.nodes, s);
      });
      check("show-labels", "showLabels");
      range("label-density", "labelDensity");
      check("show-guides", "showGuides");

      range("anim-speed", "animSpeed");
      range("anim-magnitude", "animMagnitude");
      range("rand-interval", "randInterval");
      check("auto-randomize", "autoRandomize");
      check("show-hud", "showHud");

      const formatRangeVal = (v) =>
        typeof v === "number" && !Number.isInteger(v)
          ? (Math.round(v * 1000) / 1000).toString()
          : String(v);

      const updateDualTrack = (key) => {
        const wrap = document.querySelector(`.dual-range[data-key="${key}"]`);
        if (!wrap) return;
        const lo = Number(wrap.dataset.min);
        const hi = Number(wrap.dataset.max);
        const pair = s.randRanges[key];
        if (!pair || !(hi > lo)) return;
        const pMin = ((pair.min - lo) / (hi - lo)) * 100;
        const pMax = ((pair.max - lo) / (hi - lo)) * 100;
        wrap.style.setProperty("--range-lo", `${clamp(pMin, 0, 100)}%`);
        wrap.style.setProperty("--range-hi", `${clamp(pMax, 0, 100)}%`);
        const minEl = document.getElementById(`range-${key}-min`);
        const maxEl = document.getElementById(`range-${key}-max`);
        if (minEl && maxEl) {
          const minOnTop = pair.min > (lo + hi) * 0.5;
          minEl.style.zIndex = minOnTop ? 5 : 3;
          maxEl.style.zIndex = minOnTop ? 3 : 5;
        }
      };

      // Motion randomize flags + dual-handle ranges + current value readout
      Object.keys(s.randFlags).forEach((key) => {
        const el = document.getElementById("rand-" + key);
        if (!el) return;
        el.checked = !!s.randFlags[key];
        el.addEventListener("change", () => {
          s.randFlags[key] = el.checked;
        });
      });

      // Motion-only current pickers for analysis mode / shape type
      const motionAnalysis = document.getElementById("motion-analysis-mode");
      if (motionAnalysis) {
        motionAnalysis.value = s.analysisMode;
        motionAnalysis.addEventListener("change", () => {
          s.analysisMode = motionAnalysis.value;
          s.nodesDirty = true;
          s.syncFromControls();
          const imgSelect = document.getElementById("analysis-mode");
          if (imgSelect) imgSelect.value = s.analysisMode;
          const help = document.getElementById("analysis-mode-help");
          if (help) help.textContent = ANALYSIS_HELP[s.analysisMode] || "";
        });
        this.bindings.push({ el: motionAnalysis, key: "analysisMode", isSelect: true });
      }
      const motionShape = document.getElementById("motion-shape-type");
      if (motionShape) {
        motionShape.value = s.shapeType;
        motionShape.addEventListener("change", () => {
          s.shapeType = motionShape.value;
          s.nodesDirty = true;
          s.syncFromControls();
          const imgSelect = document.getElementById("shape-type");
          if (imgSelect) imgSelect.value = s.shapeType;
        });
        this.bindings.push({ el: motionShape, key: "shapeType", isSelect: true });
      }

      const syncCurrentReadout = (key) => {
        const out = document.getElementById("out-live-" + key);
        if (out && key in s) out.textContent = formatRangeVal(s[key]);
      };

      Object.keys(s.randRanges).forEach((key) => {
        const wrap = document.querySelector(`.dual-range[data-key="${key}"]`);
        const paramEl = document.querySelector(`.motion-param[data-param="${key}"]`);

        // Read-only current value (number only — not a slider)
        if (wrap && paramEl && key in s && !document.getElementById("out-live-" + key)) {
          const live = document.createElement("div");
          live.className = "live-value";
          live.innerHTML = `Current <output id="out-live-${key}"></output>`;
          wrap.parentNode.insertBefore(live, wrap);
          syncCurrentReadout(key);
          this.bindings.push({
            key,
            syncOut: () => syncCurrentReadout(key),
            isCurrentReadout: true,
          });
        }

        const bindBound = (bound) => {
          const id = `range-${key}-${bound}`;
          const el = document.getElementById(id);
          const out = document.getElementById(`out-range-${key}-${bound}`);
          if (!el) return;
          const syncOut = () => {
            const v = s.randRanges[key][bound];
            if (out) out.textContent = formatRangeVal(v);
            updateDualTrack(key);
          };
          el.value = s.randRanges[key][bound];
          syncOut();
          el.addEventListener("input", () => {
            s.randRanges[key][bound] = Number(el.value);
            const pair = s.randRanges[key];
            if (pair.min > pair.max) {
              if (bound === "min") pair.max = pair.min;
              else pair.min = pair.max;
              const other = document.getElementById(`range-${key}-${bound === "min" ? "max" : "min"}`);
              const otherOut = document.getElementById(`out-range-${key}-${bound === "min" ? "max" : "min"}`);
              if (other) other.value = pair[bound === "min" ? "max" : "min"];
              if (otherOut) otherOut.textContent = formatRangeVal(pair[bound === "min" ? "max" : "min"]);
            }
            syncOut();
          });
          this.bindings.push({
            el,
            syncOut,
            isRangeBound: true,
            rangeKey: key,
            bound,
          });
        };
        bindBound("min");
        bindBound("max");
        updateDualTrack(key);
      });

      document.getElementById("btn-rand-select-all")?.addEventListener("click", () => {
        Object.keys(s.randFlags).forEach((k) => {
          s.randFlags[k] = true;
          const el = document.getElementById("rand-" + k);
          if (el) el.checked = true;
        });
      });
      document.getElementById("btn-rand-select-none")?.addEventListener("click", () => {
        Object.keys(s.randFlags).forEach((k) => {
          s.randFlags[k] = false;
          const el = document.getElementById("rand-" + k);
          if (el) el.checked = false;
        });
      });

      document.getElementById("input-image").addEventListener("change", (e) => {
        const file = e.target.files && e.target.files[0];
        if (file) this.app.loadImageFile(file);
      });

      document.getElementById("btn-apply-size").addEventListener("click", () => {
        this.markCanvasPresetCustom();
        this.app.applyCanvasSize(s.canvasWidth, s.canvasHeight);
      });
      document.getElementById("btn-mode-image").addEventListener("click", () => this.app.setMode("image"));
      document.getElementById("btn-mode-motion").addEventListener("click", () => this.app.setMode("motion"));
      document.getElementById("btn-export-image").addEventListener("click", () => this.app.exportImage());
      document.getElementById("btn-play").addEventListener("click", () => this.app.togglePlay());
      document.getElementById("btn-rand-all").addEventListener("click", () => this.app.randomizeAll());
      document.getElementById("btn-record").addEventListener("click", () => this.app.toggleRecording());
      document.getElementById("btn-download").addEventListener("click", () => this.app.downloadVideo());

      window.addEventListener("keydown", (e) => {
        if (e.target.matches("input, textarea, select")) return;
        if (e.code === "Space") {
          e.preventDefault();
          if (this.app.state.motionMode) this.app.togglePlay();
        } else if (e.key === "r" || e.key === "R") {
          this.app.randomizeAll();
        } else if (e.key === "v" || e.key === "V") {
          if (this.app.state.motionMode) this.app.toggleRecording();
        } else if (e.key === "e" || e.key === "E") {
          this.app.exportImage();
        }
      });
    }

    markCanvasPresetCustom() {
      document.querySelectorAll(".preset-btn").forEach((b) => {
        b.classList.toggle("is-active", b.dataset.preset === "custom");
      });
    }

    refreshFromState() {
      const s = this.app.state;
      s.canvasWidth = canvasSize.w;
      s.canvasHeight = canvasSize.h;
      for (const b of this.bindings) {
        if (b.isRangeBound) {
          b.el.value = s.randRanges[b.rangeKey][b.bound];
          if (b.syncOut) b.syncOut();
        } else if (b.isCurrentReadout) {
          if (b.syncOut) b.syncOut();
        } else if (b.isCheck) b.el.checked = !!s[b.key];
        else if (b.isSelect) b.el.value = s[b.key];
        else {
          b.el.value = s[b.key];
          if (b.syncOut) b.syncOut();
        }
      }
      Object.keys(s.randFlags).forEach((key) => {
        const el = document.getElementById("rand-" + key);
        if (el) el.checked = !!s.randFlags[key];
      });
      const help = document.getElementById("analysis-mode-help");
      if (help) {
        const map = {
          combined:
            "Keeps local score peaks, then pulls each point to a contrast/tone centroid inside its block — edges and tonal breaks both rank high.",
          contrast:
            "Scores blocks by luminance difference vs neighbors plus local gradient; only peak cells survive, refined onto the strongest edge pixels.",
          bright:
            "Scores by average luminance, keeps bright local peaks, and anchors each point on the brightest pixels inside the block.",
          dark:
            "Scores by inverted luminance, keeps dark local peaks, and anchors each point on the darkest pixels inside the block.",
        };
        help.textContent = map[s.analysisMode] || "";
      }
      this.updatePlayButton();
      this.updateModeUI();
    }

    updatePlayButton() {
      const btn = document.getElementById("btn-play");
      if (btn) btn.textContent = this.app.state.playing ? "Pause" : "Play";
    }

    updateModeUI() {
      const s = this.app.state;
      const tag = document.getElementById("mode-tagline");
      const modeEl = document.getElementById("hud-mode");
      const sizeEl = document.getElementById("hud-size");
      const imgBtn = document.getElementById("btn-mode-image");
      const motBtn = document.getElementById("btn-mode-motion");
      const panelImage = document.getElementById("panel-image");
      const panelMotion = document.getElementById("panel-motion");

      const isMotion = !!s.motionMode;
      if (tag) {
        tag.textContent = isMotion
          ? "Motion mode · pause/play · selected params reconfigure"
          : "Image mode · still preview & PNG export";
      }
      if (modeEl) modeEl.textContent = isMotion ? (s.playing ? "motion" : "paused") : "image";
      if (sizeEl) sizeEl.textContent = `${canvasSize.w} × ${canvasSize.h}`;
      if (imgBtn) imgBtn.classList.toggle("is-active", !isMotion);
      if (motBtn) motBtn.classList.toggle("is-active", isMotion);
      if (panelImage) panelImage.hidden = isMotion;
      if (panelMotion) panelMotion.hidden = !isMotion;
      this.updatePlayButton();
    }

    updateHud(nodeCount) {
      const s = this.app.state;
      const seedEl = document.getElementById("hud-seed");
      const nodesEl = document.getElementById("hud-nodes");
      if (seedEl) seedEl.textContent = `seed ${s.sizeSeed}`;
      if (nodesEl) nodesEl.textContent = `${nodeCount} pts`;
      this.updateModeUI();
    }

    _motionHint() {
      return document.getElementById("export-hint-motion");
    }

    setRecordingUI(recording) {
      const btn = document.getElementById("btn-record");
      const status = document.getElementById("rec-status");
      const hint = this._motionHint();
      if (btn) {
        btn.textContent = recording ? "Stop recording" : "Start recording";
        btn.classList.toggle("is-recording", recording);
      }
      if (status) status.hidden = !recording;
      if (hint && recording) hint.textContent = "Recording full-resolution canvas…";
    }

    setDownloadReady(ready) {
      const btn = document.getElementById("btn-download");
      const hint = this._motionHint();
      if (btn) btn.disabled = !ready;
      if (hint && ready) hint.textContent = "WebM ready — click Download video.";
    }

    setEmpty(visible) {
      const el = document.getElementById("empty-state");
      if (el) el.hidden = !visible;
    }
  }

  // ─── Application ──────────────────────────────────────────────────

  class App {
    constructor() {
      this.canvas = document.getElementById("main-canvas");
      this.state = new AppState();
      this.analyzer = new ImageAnalyzer();
      this.nodeGen = new NodeGenerator();
      this.graph = new ConnectionGraph();
      this.overlay = new DetectionOverlay();
      this.renderer = new Renderer(this.canvas);
      this.recorder = new Recorder(this.canvas);
      this.ui = new UIController(this);

      this.nodes = [];
      this.edges = [];
      this._lastTs = 0;
      this._rng = new SeededRNG(Date.now() % 1e9);
      this._boxRebuildAt = 0;
      this._cellCache = null;
      this._cellCacheKey = "";
      this._lastUiSync = 0;

      this.recorder.onStatus = (status) => {
        if (status === "started") {
          this.ui.setRecordingUI(true);
          this.ui.setDownloadReady(false);
        } else if (status === "stopped") {
          this.ui.setRecordingUI(false);
          this.ui.setDownloadReady(!!this.recorder.blob);
        } else if (status === "unsupported") {
          const hint = document.getElementById("export-hint-motion");
          if (hint) {
            hint.textContent =
              "MediaRecorder / captureStream not supported in this browser. Try Chrome or Firefox.";
          }
        } else if (status === "error") {
          const hint = document.getElementById("export-hint-motion");
          if (hint) hint.textContent = "Could not start canvas capture stream.";
        }
      };
    }

    async init() {
      await this.startApp(canvasSize.w, canvasSize.h);
    }

    async startApp(w, h) {
      canvasSize.w = w;
      canvasSize.h = h;
      this.state.canvasWidth = w;
      this.state.canvasHeight = h;
      this.renderer.resize(w, h);

      this.ui.bind();
      this.state.applyPreset(PRESETS.blobDetection);
      this.setMode("image", { silent: true });
      this.ui.refreshFromState();

      try {
        const demo = await loadDemoImage();
        this.setImage(demo);
        this.ui.setEmpty(false);
      } catch (err) {
        console.error(err);
        this.ui.setEmpty(true);
        const hint = document.getElementById("export-hint");
        if (hint) hint.textContent = "Could not load assets/demo.png — upload an image.";
      }

      this._lastTs = performance.now();
      requestAnimationFrame((ts) => this.loop(ts));
    }

    applyCanvasSize(w, h) {
      w = clamp(Math.round(w), 320, 4096);
      h = clamp(Math.round(h), 320, 4096);
      canvasSize.w = w;
      canvasSize.h = h;
      this.state.canvasWidth = w;
      this.state.canvasHeight = h;
      this.renderer.resize(w, h);
      this._cellCache = null;
      this._cellCacheKey = "";
      this.state.nodesDirty = true;
      this.ui.refreshFromState();
    }

    setMode(mode, opts = {}) {
      const toMotion = mode === "motion";
      if (this.state.motionMode === toMotion && !opts.silent) return;

      if (!toMotion && this.recorder.recording) this.recorder.stop();

      this.state.motionMode = toMotion;
      this.state.playing = toMotion;
      this.state.bgDriftMode = "none";
      this.state.bgDrift = 0;

      if (toMotion) {
        this.state._nextRandomizeAt = this.state.time + this.state.randInterval;
        const hint = document.getElementById("export-hint-motion");
        if (hint) {
          hint.textContent =
            "Motion running — Pause/Play anytime, then Start recording when ready.";
        }
      } else {
        this.state.time = 0;
        this.state.nodesDirty = true;
        const hint = document.getElementById("export-hint");
        if (hint) hint.textContent = "";
      }
      this.ui.refreshFromState();
    }

    setImage(img) {
      this.analyzer.setImage(img);
      this.state.hasImage = true;
      this.state.nodesDirty = true;
      this._cellCache = null;
      this._cellCacheKey = "";
      this.ui.setEmpty(false);
    }

    loadImageFile(file) {
      if (!file || !file.type.startsWith("image/")) return;
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        this.setImage(img);
        URL.revokeObjectURL(url);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        console.error("Failed to load image");
      };
      img.src = url;
    }

    rebuildNodes() {
      if (!this.analyzer.source) {
        this.nodes = [];
        return;
      }
      const bs = Math.round(this.state.anim.blockSize.value);
      const mode = this.state.analysisMode;
      const cacheKey = `${bs}:${mode}`;
      if (!this._cellCache || this._cellCacheKey !== cacheKey) {
        this._cellCache = this.analyzer.analyze(bs, mode);
        this._cellCacheKey = cacheKey;
      }
      this.nodes = this.nodeGen.generate(
        this._cellCache,
        this.state,
        this.analyzer,
        canvasSize.w,
        canvasSize.h
      );
      this.state.nodesDirty = false;
      this.overlay.rebuild(this.nodes, this.state);
      this._boxRebuildAt = this.state.time + 0.9;
    }

    togglePlay() {
      if (!this.state.motionMode) return;
      this.state.playing = !this.state.playing;
      this.ui.updatePlayButton();
      this.ui.updateModeUI();
    }

    randomizeMotion() {
      this._rng = new SeededRNG((Date.now() ^ (this.state.sizeSeed * 997)) >>> 0);
      this.state.randomizeMotion(this._rng);
      this.ui.refreshFromState();
    }

    randomizeAll() {
      this._rng = new SeededRNG((Date.now() ^ 0x9e3779b9) >>> 0);
      this.state.randomizeAll(this._rng);
      this.ui.refreshFromState();
    }

    exportImage() {
      this.state.updateAnimation(0);
      if (this.state.nodesDirty) this.rebuildNodes();
      this.nodeGen.updateNodes(this.nodes, this.state, this.state.time, 0);
      this.edges = this.graph.build(this.nodes, this.state.anim.connDistance.value);
      this.overlay.maybeRebuild(this.nodes, this.state);
      this.renderer.render(this.state, this.analyzer, this.nodes, this.edges, this.overlay);

      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      this.canvas.toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `brand-still-${stamp}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
        document.getElementById("export-hint").textContent = "PNG downloaded.";
      }, "image/png");
    }

    toggleRecording() {
      if (!this.state.motionMode) {
        this.setMode("motion");
      }
      if (this.recorder.recording) {
        this.recorder.stop();
      } else {
        if (!this.state.playing) {
          this.state.playing = true;
          this.ui.updatePlayButton();
        }
        this.recorder.start();
      }
    }

    downloadVideo() {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      this.recorder.download(`brand-motion-${stamp}.webm`);
    }

    loop(ts) {
      const rawDt = Math.min(0.05, (ts - this._lastTs) / 1000);
      this._lastTs = ts;

      if (this.state.playing && this.state.motionMode) {
        this.state.time += rawDt * this.state.animSpeed;

        if (this.state.autoRandomize && this.state.time >= this.state._nextRandomizeAt) {
          this._rng = new SeededRNG(
            ((this.state.sizeSeed + Math.floor(this.state.time * 1000)) >>> 0) || 1
          );
          const nextGap = this.state.softReconfigure(this._rng);
          this.state._nextRandomizeAt =
            this.state.time + (typeof nextGap === "number" ? nextGap : this.state.randInterval);
          if (!this._lastUiSync || this.state.time - this._lastUiSync > 0.25) {
            this.ui.refreshFromState();
            this._lastUiSync = this.state.time;
          }
        }
      }

      const { breathPhase } = this.state.updateAnimation(
        this.state.playing && this.state.motionMode ? rawDt : 0
      );

      if (this.state.nodesDirty) this.rebuildNodes();

      this.nodeGen.updateNodes(this.nodes, this.state, this.state.time, breathPhase);
      this.edges = this.graph.build(this.nodes, this.state.anim.connDistance.value);

      if (this.state.playing && this.state.motionMode && this.state.time >= this._boxRebuildAt) {
        this.overlay.rebuild(this.nodes, this.state);
        this._boxRebuildAt = this.state.time + 0.8 + (this.state.sizeSeed % 7) * 0.05;
      } else {
        this.overlay.maybeRebuild(this.nodes, this.state);
      }

      this.renderer.render(this.state, this.analyzer, this.nodes, this.edges, this.overlay);
      this.ui.updateHud(this.nodes.filter((n) => n.visible > 0.2).length);

      requestAnimationFrame((t) => this.loop(t));
    }
  }

  const app = new App();
  app.init().catch((err) => {
    console.error("Failed to initialize app", err);
  });
})();
