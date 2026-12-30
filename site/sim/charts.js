/* Zero-dependency High-DPI Interactive Canvas Chart Engine.
 * Supports Stitch Option A Light Mode and "Blue Crossing" Dark Mode (#0A0B0F, #133495, #1A42AC, #4577D2, #D7ECF4).
 * Fixes applied from EGM review: content-box DPR sizing, plot-area clipping, full-series Y bounds,
 * margin hover clear, tooltip hide on redraw, pointermove support, and non-negative bar baselines.
 */
(function (global) {
  'use strict';

  const THEMES = {
    light: {
      bg: '#FFFFFF',
      grid: '#ECEEF4',
      axis: '#B8BCCC',
      text: '#434655',
      bright: '#1A1B23',
      primary: '#0037B0',
      secondary: '#9B4500',
      tertiary: '#15803D',
      quaternary: '#6D28D9',
      danger: '#BA1A1A',
      band: 'rgba(0, 55, 176, 0.10)',
      crosshair: 'rgba(26, 27, 35, 0.35)',
      firms: ['#0037B0', '#9B4500', '#15803D', '#6D28D9', '#0E7490', '#BE185D', '#B45309', '#374151'],
    },
    dark: {
      bg: '#0E1119',
      grid: '#162244',
      axis: '#1A42AC',
      text: '#9EB7CC',
      bright: '#D7ECF4',
      primary: '#4577D2',
      secondary: '#F59E0B',
      tertiary: '#4ADE80',
      quaternary: '#A78BFA',
      danger: '#F87171',
      band: 'rgba(69, 119, 210, 0.18)',
      crosshair: 'rgba(215, 236, 244, 0.45)',
      firms: ['#4577D2', '#D7ECF4', '#F59E0B', '#4ADE80', '#60A5FA', '#A78BFA', '#F87171', '#38BDF8'],
    },
  };

  let activeThemeName = 'light';
  function getColors() {
    return THEMES[activeThemeName] || THEMES.light;
  }
  function setTheme(name) {
    activeThemeName = name === 'dark' ? 'dark' : 'light';
    return getColors();
  }

  const MONO_FONT = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const MONO_SM = '10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

  // Content-box canvas sizing (eliminates 2px border-box blur & pointer drift)
  function setupCanvas(canvas) {
    const w = Math.max(240, Math.round(canvas.clientWidth || (canvas.parentElement ? canvas.parentElement.clientWidth : 600) || 600));
    const h = Math.max(160, Math.round(canvas.clientHeight || (canvas.parentElement ? canvas.parentElement.clientHeight : 250) || 250));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
    return { ctx, w, h, sx: pw / w, sy: ph / h, pw, ph };
  }

  function getOffscreen(canvas, pw, ph) {
    let off = canvas.__offscreen;
    if (!off && typeof document !== 'undefined' && document.createElement) {
      off = document.createElement('canvas');
      canvas.__offscreen = off;
    }
    if (!off || typeof off.getContext !== 'function') return null;
    if (off.width !== pw || off.height !== ph) {
      off.width = pw;
      off.height = ph;
    }
    return off;
  }

  function niceBounds(minVal, maxVal, padFrac = 0.08) {
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return [0, 1];
    if (Math.abs(maxVal - minVal) < 1e-9) {
      const d = Math.abs(minVal) * 0.1 || 1;
      return [minVal - d, maxVal + d];
    }
    const span = maxVal - minVal;
    return [minVal - span * padFrac, maxVal + span * padFrac];
  }

  function formatTick(v) {
    const a = Math.abs(v);
    if (a >= 10000) return (v / 1000).toFixed(1) + 'k';
    if (a >= 100) return v.toFixed(0);
    if (a >= 10) return v.toFixed(1);
    return v.toFixed(2);
  }

  function nearestIndexSorted(arr, target) {
    const n = arr.length;
    if (n <= 1) return 0;
    if (target <= arr[0]) return 0;
    if (target >= arr[n - 1]) return n - 1;
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(arr[lo - 1] - target) <= Math.abs(arr[lo] - target)) return lo - 1;
    return lo;
  }

  function ensureTooltip(canvas) {
    if (!canvas.parentElement) return null;
    let tip = canvas.parentElement.querySelector('.chart-tooltip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'chart-tooltip';
      canvas.parentElement.appendChild(tip);
    }
    return tip;
  }

  function hideTooltip(canvas) {
    const tip = canvas.parentElement ? canvas.parentElement.querySelector('.chart-tooltip') : null;
    if (tip) tip.style.display = 'none';
  }

  function positionTooltip(tip, parentW, parentH, mx, my, rowCount) {
    const estW = 185;
    const estH = 34 + Math.max(1, rowCount) * 18;
    let left = mx + 14;
    if (left + estW > parentW - 8) left = mx - estW - 14;
    const top = Math.max(6, Math.min(parentH - estH - 6, my - estH * 0.5));
    tip.style.display = 'block';
    tip.style.transform = `translate3d(${Math.max(6, Math.round(left))}px, ${Math.round(top)}px, 0)`;
  }

  function attachInteraction(canvas, handlerObj) {
    canvas.__chartHandler = handlerObj;
    hideTooltip(canvas);
    if (canvas.__listenersBound) return;
    canvas.__listenersBound = true;
    const tip = ensureTooltip(canvas);
    let pendingEv = null;
    let rafId = 0;

    function processMove() {
      rafId = 0;
      const ev = pendingEv;
      pendingEv = null;
      const h = canvas.__chartHandler;
      if (!ev || !h || !h.onMove) return;
      const rect = canvas.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const res = h.onMove(mx, my);
      if (res && res.html && tip) {
        if (tip.__lastHtml !== res.html) {
          tip.innerHTML = res.html;
          tip.__lastHtml = res.html;
        }
        positionTooltip(tip, rect.width, rect.height, mx, my, res.rows || 3);
      } else if (tip) {
        tip.style.display = 'none';
      }
    }

    const moveEvent = (typeof window !== 'undefined' && 'PointerEvent' in window) ? 'pointermove' : 'mousemove';
    const leaveEvent = (typeof window !== 'undefined' && 'PointerEvent' in window) ? 'pointerleave' : 'mouseleave';

    canvas.addEventListener(moveEvent, (ev) => {
      pendingEv = ev;
      if (!rafId) rafId = requestAnimationFrame(processMove);
    }, { passive: true });

    canvas.addEventListener(leaveEvent, () => {
      pendingEv = null;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (tip) tip.style.display = 'none';
      const h = canvas.__chartHandler;
      if (h && h.onLeave) h.onLeave();
    });

    canvas.addEventListener('click', (ev) => {
      const h = canvas.__chartHandler;
      if (!h || !h.onClick) return;
      const rect = canvas.getBoundingClientRect();
      h.onClick(ev.clientX - rect.left, ev.clientY - rect.top);
    });
  }

  /* ---------- 1. Multi-Series Interactive Line Chart ---------- */
  function drawLineChart(canvas, spec) {
    const C = getColors();
    const { ctx, w, h, sx: scaleX, sy: scaleY, pw: pixW, ph: pixH } = setupCanvas(canvas);
    const pad = { l: 52, r: 16, t: 14, b: 30 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const xVals = spec.x || [];
    const series = spec.series || [];
    const bands = spec.bands || [];
    const vLines = spec.vLines || [];
    const hLines = spec.hLines || [];

    let xMin = spec.xMin != null ? spec.xMin : (xVals.length ? xVals[0] : 0);
    let xMax = spec.xMax != null ? spec.xMax : (xVals.length ? xVals[xVals.length - 1] : 1);
    if (xMax === xMin) xMax = xMin + 1;

    // Auto-scale Y across the FULL unclipped series within [xMin, xMax] so playback never bounces the Y-axis
    let yMin = Infinity, yMax = -Infinity;
    const consider = (v) => {
      if (v != null && Number.isFinite(v)) {
        if (v < yMin) yMin = v;
        if (v > yMax) yMax = v;
      }
    };
    for (let si = 0; si < series.length; si++) {
      const s = series[si];
      const sx = s.x || xVals;
      for (let i = 0; i < s.values.length; i++) {
        if (sx[i] >= xMin && sx[i] <= xMax) consider(s.values[i]);
      }
    }
    for (let bi = 0; bi < bands.length; bi++) {
      const b = bands[bi];
      const bx = b.x || xVals;
      for (let i = 0; i < b.lower.length; i++) {
        if (bx[i] >= xMin && bx[i] <= xMax) { consider(b.lower[i]); consider(b.upper[i]); }
      }
    }
    for (let hi = 0; hi < hLines.length; hi++) consider(hLines[hi].y);

    if (spec.yMin != null) yMin = spec.yMin;
    if (spec.yMax != null) yMax = spec.yMax;
    if (spec.yMin == null || spec.yMax == null) {
      const [lo, hi] = niceBounds(yMin, yMax, 0.08);
      if (spec.yMin == null) yMin = lo;
      if (spec.yMax == null) yMax = hi;
    }

    const invXSpan = pw / (xMax - xMin);
    const invYSpan = ph / (yMax - yMin);
    const toX = (xv) => pad.l + (xv - xMin) * invXSpan;
    const toY = (yv) => pad.t + ph - (Math.max(yMin, Math.min(yMax, yv)) - yMin) * invYSpan;

    const seriesIndexMaps = series.map((s) => {
      if (!s.x || s.x === xVals) return null;
      const map = new Map();
      for (let i = 0; i < s.x.length; i++) map.set(s.x[i], i);
      return map;
    });

    const off = getOffscreen(canvas, pixW, pixH);
    const bctx = off ? off.getContext('2d') : ctx;
    if (off) bctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);

    bctx.fillStyle = C.bg;
    bctx.fillRect(0, 0, w, h);

    // Y Grid
    bctx.font = MONO_FONT;
    for (let i = 0; i <= 4; i++) {
      const v = yMin + ((yMax - yMin) * i) / 4;
      const py = Math.round(toY(v)) + 0.5;
      bctx.strokeStyle = C.grid;
      bctx.lineWidth = 1;
      bctx.beginPath(); bctx.moveTo(pad.l, py); bctx.lineTo(pad.l + pw, py); bctx.stroke();
      bctx.fillStyle = C.text;
      bctx.textAlign = 'right'; bctx.textBaseline = 'middle';
      bctx.fillText(formatTick(v), pad.l - 7, py);
    }

    // X Grid (deduplicate integer labels on short ranges)
    const xSpan = xMax - xMin;
    const xTicks = spec.xFormatter ? Math.min(6, Math.max(2, xVals.length - 1)) : Math.min(6, Math.max(1, Math.round(xSpan)));
    let lastXText = null;
    for (let i = 0; i <= xTicks; i++) {
      const v = xMin + (xSpan * i) / xTicks;
      const px = Math.round(toX(v)) + 0.5;
      const lbl = spec.xFormatter ? spec.xFormatter(v) : String(Math.round(v));
      if (lbl === lastXText) continue;
      lastXText = lbl;
      bctx.strokeStyle = C.grid;
      bctx.beginPath(); bctx.moveTo(px, pad.t); bctx.lineTo(px, pad.t + ph); bctx.stroke();
      bctx.fillStyle = C.text;
      bctx.textAlign = 'center'; bctx.textBaseline = 'top';
      bctx.fillText(lbl, px, pad.t + ph + 7);
    }

    // Clip plot region so off-range data never bleeds across Y-axis ticks!
    bctx.save();
    bctx.beginPath();
    bctx.rect(pad.l, pad.t, pw, ph);
    bctx.clip();

    for (let bi = 0; bi < bands.length; bi++) {
      const b = bands[bi];
      const bx = b.x || xVals;
      if (!bx.length) continue;
      bctx.fillStyle = b.color || C.band;
      bctx.beginPath();
      let started = false;
      for (let i = 0; i < bx.length; i++) {
        if (b.upper[i] == null || !Number.isFinite(b.upper[i])) continue;
        const px = toX(bx[i]), py = toY(b.upper[i]);
        if (!started) { bctx.moveTo(px, py); started = true; } else bctx.lineTo(px, py);
      }
      for (let i = bx.length - 1; i >= 0; i--) {
        if (b.lower[i] == null || !Number.isFinite(b.lower[i])) continue;
        bctx.lineTo(toX(bx[i]), toY(b.lower[i]));
      }
      bctx.closePath();
      bctx.fill();
    }

    for (let hi = 0; hi < hLines.length; hi++) {
      const hl = hLines[hi];
      const py = toY(hl.y);
      bctx.save();
      bctx.strokeStyle = hl.color || C.axis;
      bctx.lineWidth = hl.width || 1.2;
      if (hl.dashed !== false) bctx.setLineDash([5, 4]);
      bctx.beginPath(); bctx.moveTo(pad.l, py); bctx.lineTo(pad.l + pw, py); bctx.stroke();
      if (hl.label) {
        bctx.fillStyle = hl.color || C.text;
        bctx.textAlign = 'right'; bctx.textBaseline = 'bottom';
        bctx.fillText(hl.label, pad.l + pw - 4, py - 3);
      }
      bctx.restore();
    }

    for (let vi = 0; vi < vLines.length; vi++) {
      const vl = vLines[vi];
      if (vl.x < xMin || vl.x > xMax) continue;
      const px = toX(vl.x);
      bctx.save();
      bctx.strokeStyle = vl.color || C.axis;
      bctx.lineWidth = vl.width || 1.2;
      if (vl.dashed !== false) bctx.setLineDash([4, 4]);
      bctx.beginPath(); bctx.moveTo(px, pad.t); bctx.lineTo(px, pad.t + ph); bctx.stroke();
      if (vl.label) {
        bctx.fillStyle = vl.color || C.text;
        bctx.textAlign = px > pad.l + pw - 85 ? 'right' : 'left';
        bctx.textBaseline = 'top';
        bctx.fillText(vl.label, px + (px > pad.l + pw - 85 ? -5 : 5), pad.t + 4);
      }
      bctx.restore();
    }

    for (let si = 0; si < series.length; si++) {
      const s = series[si];
      const sx = s.x || xVals;
      const limit = s.clipIndex != null ? Math.min(s.values.length, s.clipIndex + 1) : s.values.length;
      bctx.save();
      bctx.strokeStyle = s.color || C.primary;
      bctx.lineWidth = s.width || 2.1;
      if (s.dashed) bctx.setLineDash(Array.isArray(s.dashed) ? s.dashed : [5, 4]);
      bctx.beginPath();
      let penDown = false;
      let visibleCount = 0;
      for (let i = 0; i < limit; i++) {
        const v = s.values[i];
        if (v == null || !Number.isFinite(v)) { penDown = false; continue; }
        visibleCount++;
        const px = toX(sx[i]), py = toY(v);
        if (!penDown) { bctx.moveTo(px, py); penDown = true; } else bctx.lineTo(px, py);
      }
      bctx.stroke();
      if (s.dots || visibleCount === 1) {
        bctx.fillStyle = s.color || C.primary;
        const r = s.dotRadius || 3;
        for (let i = 0; i < limit; i++) {
          const v = s.values[i];
          if (v == null || !Number.isFinite(v)) continue;
          bctx.beginPath(); bctx.arc(toX(sx[i]), toY(v), r, 0, Math.PI * 2); bctx.fill();
        }
      }
      bctx.restore();
    }
    bctx.restore(); // end clip

    bctx.fillStyle = C.text;
    bctx.font = MONO_SM;
    if (spec.xLabel) {
      bctx.textAlign = 'right'; bctx.textBaseline = 'bottom';
      bctx.fillText(spec.xLabel, pad.l + pw, h - 2);
    }
    if (spec.yLabel) {
      bctx.save();
      bctx.translate(11, pad.t + ph * 0.5);
      bctx.rotate(-Math.PI / 2);
      bctx.textAlign = 'center'; bctx.textBaseline = 'top';
      bctx.fillText(spec.yLabel, 0, 0);
      bctx.restore();
    }

    function blitBase() {
      if (!off) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(off, 0, 0);
      ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
    }
    blitBase();

    let lastHoverIdx = -1;
    let lastRes = null;

    function drawOverlay(hoverIdx) {
      blitBase();
      if (hoverIdx == null || hoverIdx < 0 || !xVals.length) return;
      const xv = xVals[hoverIdx];
      const hx = toX(xv);
      ctx.save();
      ctx.strokeStyle = C.crosshair;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + ph); ctx.stroke();
      ctx.setLineDash([]);
      for (let si = 0; si < series.length; si++) {
        const s = series[si];
        const map = seriesIndexMaps[si];
        const idx = map ? (map.has(xv) ? map.get(xv) : -1) : hoverIdx;
        const limit = s.clipIndex != null ? s.clipIndex : s.values.length - 1;
        if (idx >= 0 && idx <= limit && s.values[idx] != null && Number.isFinite(s.values[idx])) {
          ctx.fillStyle = s.color || C.primary;
          ctx.strokeStyle = C.bg;
          ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(hx, toY(s.values[idx]), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
      }
      ctx.restore();
    }

    attachInteraction(canvas, {
      onMove(mx) {
        if (!xVals.length || mx < pad.l || mx > pad.l + pw) {
          if (lastHoverIdx !== -1) { lastHoverIdx = -1; lastRes = null; drawOverlay(-1); }
          return null;
        }
        const targetX = xMin + ((mx - pad.l) / pw) * (xMax - xMin);
        const bestIdx = nearestIndexSorted(xVals, targetX);
        if (bestIdx === lastHoverIdx) return lastRes;
        lastHoverIdx = bestIdx;
        drawOverlay(bestIdx);

        const xv = xVals[bestIdx];
        const title = spec.tooltipTitle ? spec.tooltipTitle(xv, bestIdx) : `${spec.xLabel || 't'} = ${spec.xFormatter ? spec.xFormatter(xv) : xv}`;
        let html = `<div class="tt-title">${title}</div>`;
        let rows = 0;
        for (let si = 0; si < series.length; si++) {
          const s = series[si];
          const map = seriesIndexMaps[si];
          const idx = map ? (map.has(xv) ? map.get(xv) : -1) : bestIdx;
          const limit = s.clipIndex != null ? s.clipIndex : s.values.length - 1;
          if (idx >= 0 && idx <= limit && s.values[idx] != null && Number.isFinite(s.values[idx])) {
            html += `<div class="tt-row"><span style="color:${s.color}">${s.name}</span><strong>${s.values[idx].toFixed(s.decimals != null ? s.decimals : 2)}</strong></div>`;
            rows++;
          }
        }
        lastRes = { html, rows };
        return lastRes;
      },
      onLeave() {
        if (lastHoverIdx !== -1) { lastHoverIdx = -1; lastRes = null; drawOverlay(-1); }
      },
      onClick(mx) {
        if (!spec.onSelectX || !xVals.length || mx < pad.l || mx > pad.l + pw) return;
        const targetX = xMin + ((mx - pad.l) / pw) * (xMax - xMin);
        const bestIdx = nearestIndexSorted(xVals, targetX);
        spec.onSelectX(xVals[bestIdx], bestIdx);
      },
    });
  }

  /* ---------- 2. Bar Chart with Error Bars ---------- */
  function drawBarChart(canvas, spec) {
    const C = getColors();
    const { ctx, w, h } = setupCanvas(canvas);
    const pad = { l: 54, r: 16, t: 16, b: 40 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;
    const items = spec.items || [];
    if (!items.length) return;

    let minData = Infinity, maxData = -Infinity;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const top = it.high != null ? it.high : (it.value + (it.err || 0));
      const bot = it.low != null ? it.low : (it.value - (it.err || 0));
      if (top > maxData) maxData = top;
      if (bot < minData) minData = bot;
    }
    const yMin = spec.yMin != null ? spec.yMin : (minData >= 0 ? 0 : minData * 1.12);
    const yMax = Math.max(yMin + 1, maxData * 1.12);

    const toY = (v) => pad.t + ph - ((v - yMin) / (yMax - yMin)) * ph;
    const slotW = pw / items.length;
    const barW = Math.min(60, slotW * 0.54);
    let lastHover = -1;

    function render(hoverIdx) {
      ctx.fillStyle = C.bg;
      ctx.fillRect(0, 0, w, h);
      ctx.font = MONO_FONT;
      for (let i = 0; i <= 4; i++) {
        const v = yMin + ((yMax - yMin) * i) / 4;
        const py = Math.round(toY(v)) + 0.5;
        ctx.strokeStyle = C.grid;
        ctx.beginPath(); ctx.moveTo(pad.l, py); ctx.lineTo(pad.l + pw, py); ctx.stroke();
        ctx.fillStyle = C.text;
        ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillText(formatTick(v), pad.l - 7, py);
      }

      const y0 = toY(0);
      ctx.strokeStyle = C.axis;
      ctx.beginPath(); ctx.moveTo(pad.l, y0); ctx.lineTo(pad.l + pw, y0); ctx.stroke();

      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const cx = pad.l + slotW * (i + 0.5);
        const yVal = toY(it.value);
        const top = Math.min(yVal, y0);
        const bh = Math.abs(y0 - yVal);
        ctx.fillStyle = it.color || C.primary;
        ctx.globalAlpha = hoverIdx === i ? 1.0 : 0.85;
        ctx.fillRect(cx - barW * 0.5, top, barW, bh);
        ctx.globalAlpha = 1.0;

        if (hoverIdx === i) {
          ctx.strokeStyle = C.bright;
          ctx.lineWidth = 1.5;
          ctx.strokeRect(cx - barW * 0.5, top, barW, bh);
        }

        const hiV = it.high != null ? it.high : (it.err ? it.value + it.err : null);
        const loV = it.low != null ? it.low : (it.err ? Math.max(yMin, it.value - it.err) : null);
        if (hiV != null && loV != null) {
          const yHi = toY(hiV), yLo = toY(loV);
          ctx.strokeStyle = C.bright;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(cx, yHi); ctx.lineTo(cx, yLo);
          ctx.moveTo(cx - 5, yHi); ctx.lineTo(cx + 5, yHi);
          ctx.moveTo(cx - 5, yLo); ctx.lineTo(cx + 5, yLo);
          ctx.stroke();
        }

        ctx.fillStyle = hoverIdx === i ? C.bright : C.text;
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        ctx.fillText(it.label, cx, pad.t + ph + 8);
      }

      if (spec.yLabel) {
        ctx.save();
        ctx.translate(11, pad.t + ph * 0.5);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = C.text;
        ctx.font = MONO_SM;
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        ctx.fillText(spec.yLabel, 0, 0);
        ctx.restore();
      }
    }

    render(-1);
    attachInteraction(canvas, {
      onMove(mx) {
        if (mx < pad.l || mx > pad.l + pw) {
          if (lastHover !== -1) { lastHover = -1; render(-1); }
          return null;
        }
        const idx = Math.max(0, Math.min(items.length - 1, Math.floor((mx - pad.l) / slotW)));
        if (idx !== lastHover) { lastHover = idx; render(idx); }
        const it = items[idx];
        let html = `<div class="tt-title">${it.fullLabel || it.label}</div>`;
        html += `<div class="tt-row"><span>${spec.metricLabel || 'Value'}</span><strong>${it.value.toFixed(2)}</strong></div>`;
        let rows = 1;
        if (it.err != null) { html += `<div class="tt-row"><span>SD</span><strong>±${it.err.toFixed(2)}</strong></div>`; rows++; }
        if (it.extra) { html += it.extra; rows++; }
        return { html, rows };
      },
      onLeave() { if (lastHover !== -1) { lastHover = -1; render(-1); } },
    });
  }

  /* ---------- 3. Phase Portrait (q1 vs q2) ---------- */
  function drawPhasePortrait(canvas, spec) {
    const C = getColors();
    const { ctx, w, h } = setupCanvas(canvas);
    const pad = { l: 50, r: 16, t: 14, b: 30 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;

    const paths = spec.paths || [];
    const eq = spec.equilibrium;
    let lo = Infinity, hi = -Infinity;
    const consider = (v) => {
      if (Number.isFinite(v) && Math.abs(v) < 1e5) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    };
    // Full unclipped range so playback doesn't jump axes
    for (let pi = 0; pi < paths.length; pi++) {
      const pts = paths[pi].points;
      for (let i = 0; i < pts.length; i++) { consider(pts[i][0]); consider(pts[i][1]); }
    }
    if (eq) { consider(eq.x); consider(eq.y); }
    [lo, hi] = niceBounds(lo, hi, 0.14);
    lo = Math.max(0, lo);

    const invSpan = 1.0 / (hi - lo);
    const toX = (v) => pad.l + (Math.max(lo, Math.min(hi, v)) - lo) * invSpan * pw;
    const toY = (v) => pad.t + ph - (Math.max(lo, Math.min(hi, v)) - lo) * invSpan * ph;

    ctx.fillStyle = C.bg;
    ctx.fillRect(0, 0, w, h);

    ctx.font = MONO_FONT;
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4;
      const py = Math.round(toY(v)) + 0.5, px = Math.round(toX(v)) + 0.5;
      ctx.strokeStyle = C.grid;
      ctx.beginPath();
      ctx.moveTo(pad.l, py); ctx.lineTo(pad.l + pw, py);
      ctx.moveTo(px, pad.t); ctx.lineTo(px, pad.t + ph);
      ctx.stroke();
      ctx.fillStyle = C.text;
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(formatTick(v), pad.l - 6, py);
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(formatTick(v), px, pad.t + ph + 6);
    }

    ctx.save();
    ctx.beginPath(); ctx.rect(pad.l, pad.t, pw, ph); ctx.clip();

    ctx.strokeStyle = C.axis;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(toX(lo), toY(lo)); ctx.lineTo(toX(hi), toY(hi)); ctx.stroke();
    ctx.setLineDash([]);

    for (let pi = 0; pi < paths.length; pi++) {
      const p = paths[pi];
      const lim = p.clipIndex != null ? Math.min(p.points.length, p.clipIndex + 1) : p.points.length;
      if (lim < 1) continue;
      ctx.strokeStyle = p.color || C.primary;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < lim; i++) {
        const px = toX(p.points[i][0]), py = toY(p.points[i][1]);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();

      const start = p.points[0];
      ctx.fillStyle = C.bright;
      ctx.fillRect(toX(start[0]) - 3, toY(start[1]) - 3, 6, 6);

      const cur = p.points[lim - 1];
      ctx.fillStyle = p.color || C.primary;
      ctx.strokeStyle = C.bg;
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(toX(cur[0]), toY(cur[1]), 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }

    if (eq && Number.isFinite(eq.x)) {
      const ex = toX(eq.x), ey = toY(eq.y);
      ctx.strokeStyle = C.secondary;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(ex, ey, 6, 0, Math.PI * 2);
      ctx.moveTo(ex - 9, ey); ctx.lineTo(ex + 9, ey);
      ctx.moveTo(ex, ey - 9); ctx.lineTo(ex, ey + 9);
      ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = C.text;
    ctx.font = MONO_SM;
    ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
    ctx.fillText(spec.xLabel || 'Firm 1 q₁ →', pad.l + pw, h - 2);
    ctx.save();
    ctx.translate(11, pad.t + ph * 0.5);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(spec.yLabel || 'Firm 2 q₂ →', 0, 0);
    ctx.restore();

    attachInteraction(canvas, {
      onMove(mx, my) {
        if (mx < pad.l || mx > pad.l + pw || my < pad.t || my > pad.t + ph) return null;
        const q1 = lo + ((mx - pad.l) / pw) * (hi - lo);
        const q2 = hi - ((my - pad.t) / ph) * (hi - lo);
        let html = `<div class="tt-title">Phase State (q₁, q₂)</div>`;
        html += `<div class="tt-row"><span>q₁</span><strong>${q1.toFixed(1)}</strong></div>`;
        html += `<div class="tt-row"><span>q₂</span><strong>${q2.toFixed(1)}</strong></div>`;
        if (eq) html += `<div class="tt-row"><span style="color:${C.secondary}">Nash q*</span><strong>${eq.x.toFixed(1)}</strong></div>`;
        return { html, rows: eq ? 3 : 2 };
      },
    });
  }

  const CournotCharts = {
    getColors,
    setTheme,
    drawLineChart,
    drawBarChart,
    drawPhasePortrait,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CournotCharts;
  } else {
    global.CournotCharts = CournotCharts;
  }
})(typeof window !== 'undefined' ? window : globalThis);
