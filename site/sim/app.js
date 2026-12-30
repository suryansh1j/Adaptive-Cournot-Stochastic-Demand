/* Interactive UI Controller for Stitch Option A (Rail Workspace) + Blue Crossing Dark Mode.
 * Incorporates all EGM review fixes: strict URL hash validation, safe lazy exports + TypedArray
 * JSON replacer, zero forced reflows on scrub/playback, rAF tab-switch guard, clean Arena X-slicing,
 * seed=0 support, clipboard error handling, and instant Light / Dark chart re-theming.
 */
(function () {
  'use strict';

  const Engine = window.CournotEngine;
  const Charts = window.CournotCharts;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function showToast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.remove('show'), 2500);
  }

  function setHtmlIfChanged(el, html) {
    if (!el || el.__lastHtml === html) return;
    el.__lastHtml = html;
    el.innerHTML = html;
  }

  function parseNum(val, min, max, fallback, isInt = false) {
    if (val === null || val === undefined || val === '') return fallback;
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    const clamped = Math.max(min, Math.min(max, n));
    return isInt ? Math.trunc(clamped) : clamped;
  }

  const VALID_POLICIES = new Set(['sarimax', 'seasonal_naive', 'oracle']);
  const VALID_SHOCK_TYPES = new Set(['pulse', 'step', 'vol_burst']);

  const state = {
    view: 'baseline',
    theme: 'light',
    initializedViews: { baseline: false, arena: false, sweeper: false, equations: false },
    verifyRanOnce: false,

    baseline: {
      fixedMode: false,
      n: 96,
      trainSize: 72,
      seed: 7,
      base: 85.0,
      trend: 0.18,
      seasonality: 8.0,
      volatility: 3.0,
      shockPersistence: 0.35,
      nFirms: 3,
      slope: 0.08,
      marginalCost: 12.0,
      learningRate: 0.55,
      asymmetricInit: true,
      policy: 'sarimax',
      overlayAll: true,
      shocks: [],
      cursor: 23,
      lastHighlightedRow: -1,
      playing: false,
      timer: null,
      speedMs: 350,
      chart3Mode: 'quantities',
      result: null,
    },

    arena: {
      session: null,
      coach: true,
    },

    sweeper: {
      suiteResult: null,
      tableTab: 'summary',
      sweepAxis: 'learningRate',
      sweepResult: null,
      lastConfig: { seeds: [11, 23, 37], alpha: 0.55, nFirms: 3 },
    },
  };

  let _recomputeRaf = 0;
  let _recomputeResetCursor = false;
  let _cursorRaf = 0;
  let _pendingCursorIdx = null;
  let _switchViewRaf = 0;

  function scheduleBaselineRecompute(resetCursor = false) {
    if (resetCursor) _recomputeResetCursor = true;
    if (_recomputeRaf) return;
    _recomputeRaf = requestAnimationFrame(() => {
      _recomputeRaf = 0;
      const rc = _recomputeResetCursor;
      _recomputeResetCursor = false;
      recomputeBaseline(rc);
    });
  }

  function scheduleCursorUpdate(idx) {
    _pendingCursorIdx = idx;
    if (_cursorRaf) return;
    _cursorRaf = requestAnimationFrame(() => {
      _cursorRaf = 0;
      if (_pendingCursorIdx == null) return;
      const next = _pendingCursorIdx;
      _pendingCursorIdx = null;
      setBaselineCursor(next);
    });
  }

  /* ============================================================================
   * THEME SWITCHER (Stitch Light ↔ Blue Crossing Dark)
   * ========================================================================== */
  function applyTheme(themeName, persist = true) {
    const mode = themeName === 'dark' ? 'dark' : 'light';
    state.theme = mode;
    document.documentElement.setAttribute('data-theme', mode);
    Charts.setTheme(mode);
    const btn = $('#btn-theme');
    if (btn) {
      btn.textContent = mode === 'dark' ? '☀ Light' : '◐ Dark';
      btn.setAttribute('aria-pressed', mode === 'dark' ? 'true' : 'false');
    }
    if (persist) {
      try { window.localStorage.setItem('cournot_sim_theme', mode); } catch (_) {}
    }
    if (state.view === 'baseline' && state.baseline.result) renderBaselineCharts(false);
    else if (state.view === 'arena' && state.arena.session) renderArenaUI();
    else if (state.view === 'sweeper' && state.sweeper.suiteResult) renderSweeperCharts();
  }

  function initTheme() {
    let saved = null;
    try { saved = window.localStorage.getItem('cournot_sim_theme'); } catch (_) {}
    const prefersDark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved || (prefersDark ? 'dark' : 'light'), false);
  }

  /* ============================================================================
   * NAVIGATION & STRICT URL HASH SERIALIZATION
   * ========================================================================== */
  function switchView(viewName) {
    state.view = viewName;
    stopBaselinePlayback();
    $$('.mode-tab').forEach((btn) => {
      const on = btn.dataset.view === viewName;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $$('.view-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === 'view-' + viewName);
    });
    if (_switchViewRaf) cancelAnimationFrame(_switchViewRaf);
    _switchViewRaf = requestAnimationFrame(() => {
      _switchViewRaf = 0;
      if (state.view !== viewName) return;
      if (viewName === 'baseline') {
        if (!state.initializedViews.baseline) {
          state.initializedViews.baseline = true;
          recomputeBaseline(true);
        } else {
          renderBaselineCharts(false);
        }
      } else if (viewName === 'arena') {
        if (!state.initializedViews.arena) {
          state.initializedViews.arena = true;
          startNewArenaGame();
        } else {
          renderArenaUI();
        }
      } else if (viewName === 'sweeper') {
        if (!state.initializedViews.sweeper) {
          state.initializedViews.sweeper = true;
          runSweeperSuite(true);
        } else {
          renderSweeperCharts();
        }
      } else if (viewName === 'equations') {
        state.initializedViews.equations = true;
        renderEquationsView();
      }
    });
  }

  function encodeStateToHash() {
    const b = state.baseline;
    const payload = {
      v: state.view,
      t: state.theme,
      b: {
        fm: b.fixedMode ? 1 : 0, sd: b.seed, nf: b.nFirms, al: b.learningRate,
        sl: b.slope, mc: b.marginalCost, bs: b.base, tr: b.trend,
        se: b.seasonality, vo: b.volatility, rh: b.shockPersistence,
        po: b.policy, as: b.asymmetricInit ? 1 : 0, ov: b.overlayAll ? 1 : 0,
        sh: b.shocks,
      },
    };
    return '#cfg=' + encodeURIComponent(btoa(JSON.stringify(payload)));
  }

  function loadStateFromHash() {
    const h = window.location.hash || '';
    if (!h.startsWith('#cfg=')) return;
    try {
      const payload = JSON.parse(atob(decodeURIComponent(h.slice(5))));
      if (payload && payload.t && (payload.t === 'dark' || payload.t === 'light')) {
        applyTheme(payload.t, false);
      }
      if (payload && payload.b && typeof payload.b === 'object') {
        const pb = payload.b;
        const cleanShocks = [];
        if (Array.isArray(pb.sh)) {
          for (const sh of pb.sh.slice(0, 8)) {
            if (!sh || !VALID_SHOCK_TYPES.has(sh.type)) continue;
            cleanShocks.push({
              period: parseNum(sh.period, 0, 95, 78, true),
              type: sh.type,
              magnitude: parseNum(sh.magnitude, -60, 60, 15),
              duration: parseNum(sh.duration, 1, 24, 1, true),
            });
          }
        }
        Object.assign(state.baseline, {
          fixedMode: Boolean(pb.fm),
          seed: parseNum(pb.sd, -1e9, 1e9, 7, true),
          nFirms: parseNum(pb.nf, 3, 8, 3, true),
          learningRate: parseNum(pb.al, 0.05, 1.0, 0.55),
          slope: parseNum(pb.sl, 0.02, 0.25, 0.08),
          marginalCost: parseNum(pb.mc, 0, 40, 12.0),
          base: parseNum(pb.bs, 50, 140, 85.0),
          trend: parseNum(pb.tr, -0.20, 0.60, 0.18),
          seasonality: parseNum(pb.se, 0, 25, 8.0),
          volatility: parseNum(pb.vo, 0.2, 12, 3.0),
          shockPersistence: parseNum(pb.rh, -0.60, 0.90, 0.35),
          policy: VALID_POLICIES.has(pb.po) ? pb.po : 'sarimax',
          asymmetricInit: pb.as === undefined ? true : Boolean(pb.as),
          overlayAll: pb.ov === undefined ? true : Boolean(pb.ov),
          shocks: cleanShocks,
        });
      }
      if (payload && ['baseline', 'arena', 'sweeper', 'equations'].includes(payload.v)) {
        state.view = payload.v;
      }
    } catch (_) {
      // Ignore malformed hash cleanly
    }
  }

  /* ============================================================================
   * VIEW 01: SIMULATION (RAIL WORKSPACE)
   * ========================================================================== */
  function clearActivePresetChip() {
    $$('[data-b-preset]').forEach((el) => el.classList.remove('active-chip'));
  }

  function syncBaselineInputsFromState() {
    const b = state.baseline;
    $('#b-fixed-mode').checked = b.fixedMode;
    $('#b-nfirms').value = b.nFirms;
    $('#b-nfirms-val').value = b.nFirms;
    $('#b-alpha').value = b.learningRate;
    $('#b-alpha-val').value = b.learningRate.toFixed(2);
    $('#b-slope').value = b.slope;
    $('#b-slope-val').value = b.slope.toFixed(3);
    $('#b-mc').value = b.marginalCost;
    $('#b-mc-val').value = b.marginalCost.toFixed(1);
    $('#b-asym').checked = b.asymmetricInit;
    $('#b-seed').value = b.seed;
    $('#b-base').value = b.base;
    $('#b-base-val').value = b.base.toFixed(1);
    $('#b-trend').value = b.trend;
    $('#b-trend-val').value = b.trend.toFixed(2);
    $('#b-season').value = b.seasonality;
    $('#b-season-val').value = b.seasonality.toFixed(1);
    $('#b-vol').value = b.volatility;
    $('#b-vol-val').value = b.volatility.toFixed(1);
    $('#b-rho').value = b.shockPersistence;
    $('#b-rho-val').value = b.shockPersistence.toFixed(2);
    $('#b-policy').value = b.policy;
    $('#b-overlay-all').checked = b.overlayAll;
    // Only dim moving-only controls in Fixed Mode (A0 remains active!)
    $('#b-moving-controls').classList.toggle('dimmed', b.fixedMode);
    $('#b-shock-controls').style.display = b.fixedMode ? 'none' : 'flex';
    $('#b-mode-pill').textContent = b.fixedMode ? 'FIXED A' : 'MOVING';
    if (b.fixedMode && b.chart3Mode === 'residuals') {
      b.chart3Mode = 'phase';
      $$('#b-chart3-tabs .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.b3 === 'phase'));
    }
  }

  function ensureBaselineComputed() {
    if (!state.baseline.result) {
      state.initializedViews.baseline = true;
      recomputeBaseline(true);
    }
  }

  function recomputeBaseline(resetCursorToEnd = false) {
    const b = state.baseline;
    const critAlpha = 4.0 / (b.nFirms + 1);
    $('#b-alpha-crit').textContent = `Stable if α < 4/(N+1) = ${critAlpha.toFixed(2)}`;

    if (b.fixedMode) {
      b.result = {
        fixedMode: true,
        fixed: Engine.runFixedDemandConvergence({
          A: b.base,
          steps: 80,
          nFirms: b.nFirms,
          slope: b.slope,
          marginalCost: b.marginalCost,
          learningRate: b.learningRate,
          asymmetricInit: b.asymmetricInit,
        }),
      };
      const maxIdx = b.result.fixed.rows.length - 1;
      $('#b-scrubber').max = maxIdx;
      if (resetCursorToEnd || b.cursor > maxIdx) b.cursor = maxIdx;
      $('#b-scrubber').value = b.cursor;
    } else {
      b.result = {
        fixedMode: false,
        pipeline: Engine.runBaselinePipeline({
          n: b.n,
          trainSize: b.trainSize,
          seed: b.seed,
          base: b.base,
          trend: b.trend,
          seasonality: b.seasonality,
          volatility: b.volatility,
          shockPersistence: b.shockPersistence,
          nFirms: b.nFirms,
          slope: b.slope,
          marginalCost: b.marginalCost,
          learningRate: b.learningRate,
          asymmetricInit: b.asymmetricInit,
          shocks: b.shocks,
        }),
      };
      const maxIdx = b.result.pipeline.runs.sarimax.rows.length - 1;
      $('#b-scrubber').max = maxIdx;
      if (resetCursorToEnd || b.cursor > maxIdx) b.cursor = maxIdx;
      $('#b-scrubber').value = b.cursor;
    }

    renderShockChips();
    renderBaselineDiagnosticsAndTable();
    updateBaselineCursorUI();
    renderBaselineCharts(false);
  }

  function renderShockChips() {
    const b = state.baseline;
    const wrap = $('#b-shock-chips');
    if (b.fixedMode || !b.shocks.length) {
      wrap.style.display = 'none';
      wrap.innerHTML = '';
      return;
    }
    wrap.style.display = 'flex';
    wrap.innerHTML = b.shocks.map((sh, idx) => {
      const sign = sh.magnitude >= 0 ? '+' : '';
      const lbl = sh.type === 'step' ? `Shift ${sign}${sh.magnitude} @m${sh.period}`
        : sh.type === 'vol_burst' ? `Vol ×${sh.magnitude} @m${sh.period} (${sh.duration}m)`
        : `Pulse ${sign}${sh.magnitude} @m${sh.period}`;
      return `<span class="shock-chip">${lbl}<button type="button" data-del-shock="${idx}" title="Remove shock">×</button></span>`;
    }).join('');
  }

  function getActiveBaselineRows() {
    const b = state.baseline;
    if (b.fixedMode) return b.result.fixed.rows;
    return b.result.pipeline.runs[b.policy].rows;
  }

  function renderBaselineDiagnosticsAndTable() {
    const b = state.baseline;
    const rows = getActiveBaselineRows();
    const eig = b.fixedMode ? b.result.fixed.eigenvalues : b.result.pipeline.eigenvalues;

    const stabBadge = $('#b-stability-badge');
    stabBadge.textContent = eig.stable_interior ? `STABLE (ρ=${eig.spectral_radius.toFixed(2)})` : `UNSTABLE (ρ=${eig.spectral_radius.toFixed(2)})`;
    stabBadge.className = 'badge ' + (eig.stable_interior ? 'good' : 'warn');

    const seedBadge = $('#b-seed-badge');
    if (b.fixedMode) {
      seedBadge.textContent = `FIXED A=${b.base.toFixed(0)}`;
      seedBadge.className = 'badge info';
      $('#kpi-b-mae').textContent = '0.00';
      $('#kpi-b-mae-sub').textContent = 'Known constant A';
      $('#kpi-b-dist').textContent = b.result.fixed.summary.final_distance.toExponential(2);
      $('#b-seed-hint').textContent = 'Fixed';
    } else {
      const p = b.result.pipeline;
      const d = p.forecast.diagnostics;
      const runSummary = p.runs[b.policy].summary;
      seedBadge.textContent = p.exactNumpySeed ? `NUMPY SEED ${b.seed}` : `SEED ${b.seed}`;
      seedBadge.className = 'badge info';
      $('#b-seed-hint').textContent = p.exactNumpySeed ? 'NumPy' : 'PRNG';
      $('#kpi-b-mae').textContent = d.sarimax.mae.toFixed(2);
      $('#kpi-b-mae-sub').textContent = `vs ${d.seasonal_naive.mae.toFixed(2)} Naive`;
      $('#kpi-b-dist').textContent = runSummary.mean_distance.toFixed(2);
    }

    $('#kpi-b-eig').textContent = `${eig.common_mode.toFixed(2)} / ${eig.difference_mode.toFixed(2)}`;
    $('#kpi-b-eig-sub').textContent = `α_crit ${eig.critical_alpha.toFixed(2)}`;

    const dg = $('#b-diag-grid');
    if (b.fixedMode) {
      dg.innerHTML = `
        <div class="diag-item"><small>Nash q* per firm</small><strong>${b.result.fixed.qStar.toFixed(4)}</strong></div>
        <div class="diag-item"><small>Nash Total Q*</small><strong>${(b.nFirms * b.result.fixed.qStar).toFixed(3)}</strong></div>
        <div class="diag-item"><small>Initial Distance</small><strong>${rows[0].distance_to_equilibrium.toFixed(4)}</strong></div>
        <div class="diag-item"><small>Final Distance</small><strong>${rows[rows.length - 1].distance_to_equilibrium.toExponential(3)}</strong></div>
        <div class="diag-item"><small>Common λ_c</small><strong>${eig.common_mode.toFixed(4)}</strong></div>
        <div class="diag-item"><small>Difference λ_d</small><strong>${eig.difference_mode.toFixed(4)}</strong></div>
      `;
    } else {
      const d = b.result.pipeline.forecast.diagnostics;
      dg.innerHTML = `
        <div class="diag-item"><small>SARIMAX AIC</small><strong>${Number.isFinite(d.aic) ? d.aic.toFixed(2) : 'Fallback'}</strong></div>
        <div class="diag-item"><small>AR(1) ϕ̂</small><strong>${Number.isFinite(d.params.ar_L1) ? d.params.ar_L1.toFixed(4) : '—'}</strong></div>
        <div class="diag-item"><small>Trend β̂_yr / σ̂</small><strong>${Number.isFinite(d.params.beta_time_years) ? `${d.params.beta_time_years.toFixed(2)} / ${d.params.sigma.toFixed(2)}` : '—'}</strong></div>
        <div class="diag-item"><small>Ljung-Box (12) p</small><strong>${Number.isFinite(d.ljung_box_lag12_pvalue) ? d.ljung_box_lag12_pvalue.toFixed(4) : '—'}</strong></div>
        <div class="diag-item"><small>Jarque-Bera p</small><strong>${Number.isFinite(d.jarque_bera_pvalue) ? d.jarque_bera_pvalue.toFixed(4) : '—'}</strong></div>
        <div class="diag-item"><small>95% CI Coverage</small><strong>${(100 * d.test_95pct_interval_coverage).toFixed(1)}%</strong></div>
      `;
    }

    $('#b-table-head').innerHTML = `<tr>
      <th>${b.fixedMode ? 'Step' : 'Month'}</th>
      <th>Actual A</th><th>Forecast Â</th><th>Total Q</th><th>Nash N·q*</th>
      <th>Price P</th><th>Gap ‖q−q*‖</th><th>Firm 1 q₁</th><th>Total Profit</th>
    </tr>`;

    const parts = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      parts[i] = `<tr data-row-idx="${i}" style="cursor:pointer"><td>${b.fixedMode ? r.period : r.calendar_period}</td><td>${r.actual_A.toFixed(2)}</td><td>${r.decision_A.toFixed(2)}</td><td>${r.total_quantity.toFixed(1)}</td><td>${r.equilibrium_total_quantity.toFixed(1)}</td><td>${r.price.toFixed(2)}</td><td>${r.distance_to_equilibrium.toFixed(2)}</td><td>${r.quantities[0].toFixed(1)}</td><td>${r.total_profit.toFixed(0)}</td></tr>`;
    }
    $('#b-table-body').innerHTML = parts.join('');
    b.lastHighlightedRow = -1;
  }

  function updateBaselineCursorUI() {
    const b = state.baseline;
    const rows = getActiveBaselineRows();
    const idx = Math.min(b.cursor, rows.length - 1);
    const cur = rows[idx];

    if (b.fixedMode) {
      $('#b-cursor-label').textContent = `STEP ${idx} / ${rows.length - 1}`;
      $('#kpi-b-dist-sub').textContent = `Step ${idx}: ${cur.distance_to_equilibrium.toFixed(3)}`;
    } else {
      $('#b-cursor-label').textContent = `MONTH ${cur.calendar_period} / ${rows[rows.length - 1].calendar_period}`;
      $('#kpi-b-dist-sub').textContent = `m${cur.calendar_period}: ${cur.distance_to_equilibrium.toFixed(2)}`;
    }

    $('#kpi-b-price').textContent = cur.price.toFixed(2);
    $('#kpi-b-price-sub').textContent = `MC ${b.marginalCost.toFixed(1)}`;
    const meanProf = b.fixedMode ? b.result.fixed.summary.mean_total_profit : b.result.pipeline.runs[b.policy].summary.mean_total_profit;
    $('#kpi-b-profit').textContent = Math.round(cur.total_profit).toLocaleString();
    $('#kpi-b-profit-sub').textContent = `Mean ${Math.round(meanProf).toLocaleString()}/mo`;

    const tbody = $('#b-table-body');
    if (tbody && tbody.children) {
      if (b.lastHighlightedRow >= 0 && tbody.children[b.lastHighlightedRow]) {
        tbody.children[b.lastHighlightedRow].classList.remove('active-row');
      }
      if (tbody.children[idx]) {
        tbody.children[idx].classList.add('active-row');
      }
      b.lastHighlightedRow = idx;
    }
  }

  function setBaselineCursor(idx) {
    const b = state.baseline;
    b.cursor = idx;
    $('#b-scrubber').value = idx;
    updateBaselineCursorUI();
    renderBaselineCharts(true);
  }

  // All DOM writes happen BEFORE canvas geometry reads (zero interleaved forced reflows!)
  function renderBaselineCharts(cursorOnly = false) {
    const b = state.baseline;
    if (!b.result) return;
    const C = Charts.getColors();
    const rows = getActiveBaselineRows();
    const cur = rows[Math.min(b.cursor, rows.length - 1)];
    const xT = rows.map((r) => (b.fixedMode ? r.period : r.calendar_period));

    // Prepare Chart 1 spec & legend HTML
    let c1Spec, c1LegendHtml, c1Title, c1Sub;
    if (b.fixedMode) {
      c1Title = 'Fixed-Demand Cournot Convergence (Per Firm)';
      c1Sub = 'Constant A · click any step to scrub';
      const firmSeries = Array.from({ length: b.nFirms }, (_, fi) => ({
        name: `Firm ${fi + 1}`,
        values: rows.map((r) => r.quantities[fi]),
        color: C.firms[fi % C.firms.length],
        clipIndex: b.cursor,
      }));
      c1Spec = {
        x: xT,
        xLabel: 'Update step →',
        yLabel: 'Quantity per firm',
        hLines: [{ y: b.result.fixed.qStar, color: C.secondary, label: `Nash q* = ${b.result.fixed.qStar.toFixed(2)}` }],
        vLines: [{ x: b.cursor, color: C.bright, width: 1.2, label: `t=${b.cursor}` }],
        series: firmSeries,
        onSelectX: (_, idx) => setBaselineCursor(idx),
      };
      c1LegendHtml = firmSeries.map((s) =>
        `<span class="legend-item"><span class="legend-swatch" style="background:${s.color}"></span>${s.name}</span>`
      ).join('') + `<span class="legend-item"><span class="legend-swatch dashed" style="color:${C.secondary}"></span>Nash q*</span>`;
    } else {
      const p = b.result.pipeline;
      const tr = b.trainSize;
      c1Title = 'Demand & One-Step Forecasts';
      c1Sub = 'Months 0–95 · dashed train/test split at Month 72 · click test window to scrub';
      const xAll = Array.from({ length: p.demand.length }, (_, i) => i);
      const vLines = [
        { x: tr - 0.5, color: C.axis, label: 'Train / Test' },
        { x: cur.calendar_period, color: C.bright, width: 1.2, label: `m${cur.calendar_period}` },
      ];
      for (const sh of b.shocks) vLines.push({ x: sh.period, color: C.danger, label: sh.type.toUpperCase() });
      c1Spec = {
        x: xAll,
        xLabel: 'Month →',
        yLabel: 'Intercept Aₜ',
        bands: [{ x: xT, lower: p.forecast.lower, upper: p.forecast.upper, color: C.band }],
        vLines,
        series: [
          { name: 'Actual Aₜ', x: xAll, values: p.demand, color: C.bright, width: 1.9 },
          { name: 'SARIMAX 1-step', x: xT, values: p.forecast.predicted, color: C.primary, width: 2.3, clipIndex: b.cursor },
          { name: 'Seasonal Naive', x: xT, values: p.forecast.baseline, color: C.secondary, width: 1.7, dashed: [5, 4], clipIndex: b.cursor },
        ],
        tooltipTitle: (xv) => `Month ${xv}${xv < tr ? ' (Train)' : ' (Test)'}`,
        onSelectX: (xv) => { if (xv >= tr) setBaselineCursor(Math.max(0, Math.min(rows.length - 1, xv - tr))); },
      };
      c1LegendHtml = `
        <span class="legend-item"><span class="legend-swatch" style="background:${C.bright}"></span>Actual Aₜ</span>
        <span class="legend-item"><span class="legend-swatch" style="background:${C.primary}"></span>SARIMAX</span>
        <span class="legend-item"><span class="legend-swatch dashed" style="color:${C.secondary}"></span>Seasonal Naive</span>
        <span class="legend-item"><span class="legend-swatch box" style="background:${C.band};border:1px solid ${C.primary}"></span>95% CI</span>
      `;
    }

    // Prepare Chart 2 spec & legend HTML
    const policyLabel = b.policy === 'sarimax' ? 'SARIMAX Qₜ' : b.policy === 'seasonal_naive' ? 'Naive Qₜ' : 'Foresight Qₜ';
    const trackSeries = [
      { name: 'Moving Nash N·q*', values: rows.map((r) => r.equilibrium_total_quantity), color: C.secondary, dashed: [5, 4], width: 1.9 },
      { name: b.fixedMode ? 'Adaptive Qₜ' : policyLabel, values: rows.map((r) => r.total_quantity), color: C.primary, width: 2.4, clipIndex: b.cursor },
    ];
    if (!b.fixedMode && b.overlayAll) {
      if (b.policy !== 'sarimax') trackSeries.push({ name: 'SARIMAX Qₜ', values: b.result.pipeline.runs.sarimax.rows.map((r) => r.total_quantity), color: C.quaternary, width: 1.5, clipIndex: b.cursor });
      if (b.policy !== 'seasonal_naive') trackSeries.push({ name: 'Naive Qₜ', values: b.result.pipeline.runs.seasonal_naive.rows.map((r) => r.total_quantity), color: C.danger, width: 1.5, dashed: [4, 3], clipIndex: b.cursor });
      if (b.policy !== 'oracle') trackSeries.push({ name: 'Foresight Qₜ', values: b.result.pipeline.runs.oracle.rows.map((r) => r.total_quantity), color: C.tertiary, width: 1.5, dashed: [3, 3], clipIndex: b.cursor });
    }
    const c2LegendHtml = trackSeries.map((s) =>
      `<span class="legend-item"><span class="legend-swatch ${s.dashed ? 'dashed' : ''}" style="${s.dashed ? 'color' : 'background'}:${s.color}"></span>${s.name}</span>`
    ).join('');

    // Prepare Chart 3 spec & legend HTML
    let c3Kind = 'line';
    let c3Spec = null;
    let c3LegendHtml = '';
    const skipC3 = cursorOnly && b.chart3Mode === 'residuals' && !b.fixedMode;

    if (!skipC3) {
      if (b.chart3Mode === 'residuals' && !b.fixedMode) {
        const resid = b.result.pipeline.forecast.train_residuals;
        const sigma = b.result.pipeline.forecast.diagnostics.params.sigma;
        c3Spec = {
          x: resid.map((_, i) => i),
          xLabel: 'Residual index (first 12 excluded) →',
          yLabel: 'Residual',
          hLines: [
            { y: 0, color: C.axis, dashed: false, width: 1.1 },
            ...(Number.isFinite(sigma) ? [{ y: 2 * sigma, color: C.secondary, label: '+2σ' }, { y: -2 * sigma, color: C.secondary, label: '−2σ' }] : []),
          ],
          series: [{ name: 'SARIMAX residual', values: resid, color: C.primary, width: 1.8, dots: true, dotRadius: 2.3 }],
        };
        c3LegendHtml = `<span class="legend-item"><span class="legend-swatch" style="background:${C.primary}"></span>Training residuals</span>`;
      } else if (b.chart3Mode === 'phase' || (b.chart3Mode === 'residuals' && b.fixedMode)) {
        c3Kind = 'phase';
        c3Spec = {
          paths: [{ color: C.primary, points: rows.map((r) => [r.quantities[0], r.quantities[1]]), clipIndex: b.cursor }],
          equilibrium: { x: cur.equilibrium_quantity_per_firm, y: cur.equilibrium_quantity_per_firm },
        };
        c3LegendHtml = `<span class="legend-item"><span class="legend-swatch" style="background:${C.primary}"></span>(q₁, q₂) Orbit</span><span class="legend-item"><span class="legend-swatch box" style="background:${C.secondary}"></span>Nash q*</span>`;
      } else {
        let c3Series = [], c3YLabel = '', c3HLines = [];
        if (b.chart3Mode === 'quantities') {
          c3YLabel = 'Quantity qᵢ';
          c3Series = Array.from({ length: b.nFirms }, (_, i) => ({
            name: `Firm ${i + 1}`,
            values: rows.map((r) => r.quantities[i]),
            color: C.firms[i % C.firms.length],
            clipIndex: b.cursor,
          }));
          c3Series.push({ name: 'Nash q*', values: rows.map((r) => r.equilibrium_quantity_per_firm), color: C.secondary, dashed: [5, 4], width: 1.6 });
        } else if (b.chart3Mode === 'price') {
          c3YLabel = 'Market price Pₜ';
          c3Series = [{ name: 'Realized Price Pₜ', values: rows.map((r) => r.price), color: C.primary, width: 2.2, clipIndex: b.cursor }];
          c3HLines = [{ y: b.marginalCost, color: C.danger, label: `MC ${b.marginalCost.toFixed(1)}` }];
        } else if (b.chart3Mode === 'profits') {
          c3YLabel = 'Profit πᵢ';
          c3Series = Array.from({ length: b.nFirms }, (_, i) => ({
            name: `Firm ${i + 1} π`,
            values: rows.map((r) => r.profits[i]),
            color: C.firms[i % C.firms.length],
            clipIndex: b.cursor,
          }));
        } else {
          c3YLabel = 'Distance ‖q − q*‖';
          c3Series = [{ name: `${b.fixedMode ? 'Fixed' : b.policy.toUpperCase()} Gap`, values: rows.map((r) => r.distance_to_equilibrium), color: C.primary, width: 2.2, clipIndex: b.cursor }];
          if (!b.fixedMode && b.overlayAll) {
            if (b.policy !== 'sarimax') c3Series.push({ name: 'SARIMAX Gap', values: b.result.pipeline.runs.sarimax.rows.map((r) => r.distance_to_equilibrium), color: C.quaternary, width: 1.5, clipIndex: b.cursor });
            if (b.policy !== 'seasonal_naive') c3Series.push({ name: 'Naive Gap', values: b.result.pipeline.runs.seasonal_naive.rows.map((r) => r.distance_to_equilibrium), color: C.secondary, dashed: [4, 4], width: 1.5, clipIndex: b.cursor });
            if (b.policy !== 'oracle') c3Series.push({ name: 'Foresight Gap', values: b.result.pipeline.runs.oracle.rows.map((r) => r.distance_to_equilibrium), color: C.tertiary, dashed: [3, 3], width: 1.5, clipIndex: b.cursor });
          }
        }
        c3Spec = {
          x: xT,
          xLabel: b.fixedMode ? 'Step →' : 'Month →',
          yLabel: c3YLabel,
          hLines: c3HLines,
          vLines: [{ x: xT[b.cursor], color: C.crosshair, width: 1.1 }],
          series: c3Series,
          onSelectX: (_, idx) => setBaselineCursor(idx),
        };
        c3LegendHtml = c3Series.map((s) =>
          `<span class="legend-item"><span class="legend-swatch ${s.dashed ? 'dashed' : ''}" style="${s.dashed ? 'color' : 'background'}:${s.color}"></span>${s.name}</span>`
        ).join('');
      }
    }

    // Batch ALL DOM writes first (no interleaved layout thrash!)
    if (!cursorOnly) {
      $('#b-chart1-title').textContent = c1Title;
      $('#b-chart1-sub').textContent = c1Sub;
      setHtmlIfChanged($('#b-chart1-legend'), c1LegendHtml);
      setHtmlIfChanged($('#b-chart2-legend'), c2LegendHtml);
      if (!skipC3) setHtmlIfChanged($('#b-chart3-legend'), c3LegendHtml);
    }

    // Now draw all Canvas layers cleanly
    Charts.drawLineChart($('#b-canvas-demand'), c1Spec);
    Charts.drawLineChart($('#b-canvas-tracking'), {
      x: xT,
      xLabel: b.fixedMode ? 'Step →' : 'Month →',
      yLabel: 'Total Qₜ',
      vLines: [{ x: xT[b.cursor], color: C.crosshair, width: 1.1 }],
      series: trackSeries,
      onSelectX: (_, idx) => setBaselineCursor(idx),
    });
    if (!skipC3) {
      if (c3Kind === 'phase') Charts.drawPhasePortrait($('#b-canvas-firms'), c3Spec);
      else Charts.drawLineChart($('#b-canvas-firms'), c3Spec);
    }
  }

  function stopBaselinePlayback() {
    if (state.baseline.timer) {
      clearInterval(state.baseline.timer);
      state.baseline.timer = null;
    }
    state.baseline.playing = false;
    const btn = $('#b-play');
    if (btn) btn.textContent = '▶ Play';
  }

  function toggleBaselinePlayback() {
    const b = state.baseline;
    if (b.playing) { stopBaselinePlayback(); return; }
    const maxIdx = getActiveBaselineRows().length - 1;
    if (b.cursor >= maxIdx) b.cursor = 0;
    b.playing = true;
    $('#b-play').textContent = '⏸ Pause';
    b.timer = setInterval(() => {
      const m = getActiveBaselineRows().length - 1;
      if (b.cursor >= m) { stopBaselinePlayback(); return; }
      setBaselineCursor(b.cursor + 1);
    }, b.speedMs);
  }

  function applyBaselinePreset(key) {
    stopBaselinePlayback();
    const b = state.baseline;
    b.shocks = [];
    b.fixedMode = false;
    b.nFirms = 3;
    b.slope = 0.08;
    b.marginalCost = 12.0;
    b.learningRate = 0.55;
    b.base = 85.0;
    b.trend = 0.18;
    b.seasonality = 8.0;
    b.volatility = 3.0;
    b.shockPersistence = 0.35;
    b.asymmetricInit = true;
    b.policy = 'sarimax';
    b.seed = 7;

    if (key === 'fixed_convergence') b.fixedMode = true;
    else if (key === 'high_trend') { b.seed = 11; b.trend = 0.36; }
    else if (key === 'high_seasonality') { b.seed = 11; b.seasonality = 14.0; }
    else if (key === 'high_volatility') { b.seed = 11; b.volatility = 7.0; }

    $$('[data-b-preset]').forEach((el) => el.classList.toggle('active-chip', el.dataset.bPreset === key));
    syncBaselineInputsFromState();
    recomputeBaseline(true);
  }

  /* ============================================================================
   * VIEW 02: PLAYABLE FIRM ARENA
   * ========================================================================== */
  function startNewArenaGame() {
    const rivalAlpha = Number($('#ar-rival').value) || 0.55;
    state.arena.session = Engine.createArenaSession({
      preset: $('#ar-preset').value,
      rivalAlpha,
      seed: 7,
    });
    const pct = Math.round(rivalAlpha * 100);
    $('#ar-btn-damped').textContent = `Damped ${pct}%`;
    $('#ar-autoplay').title = `Let ${pct}% Damped AI finish remaining months`;

    const prompt = Engine.getArenaPromptInfo(state.arena.session);
    const defaultQ = Math.round(prompt.dampedHint);
    $('#ar-q-slider').value = defaultQ;
    $('#ar-q-input').value = defaultQ;
    $('#ar-q-val').value = defaultQ.toFixed(1);
    $('#ar-feedback').className = 'feedback-banner';
    $('#ar-feedback').innerHTML = 'New 24-month market started. Inspect the SARIMAX forecast and rivals\' last output, then commit Month 72.';
    renderArenaUI();
  }

  function updateArenaPricePreview() {
    const sess = state.arena.session;
    const prompt = Engine.getArenaPromptInfo(sess);
    if (!prompt) return;
    const q1 = Math.max(0, Number($('#ar-q-input').value) || 0);
    const expP = prompt.forecastA - sess.config.slope * (q1 + prompt.rivalsPrevSum);
    $('#ar-exp-price').textContent = `E[P] ≈ ${expP.toFixed(2)}`;
  }

  function renderArenaUI() {
    const sess = state.arena.session;
    if (!sess) return;
    const C = Charts.getColors();
    const sum = Engine.summarizeArena(sess);
    const prompt = Engine.getArenaPromptInfo(sess);

    $('#ar-kpi-you').textContent = Math.round(sum.playerTotalProfit).toLocaleString();
    const dSign = sum.profitDelta >= 0 ? '+' : '';
    $('#ar-kpi-delta').textContent = `vs Shadow AI: ${dSign}${Math.round(sum.profitDelta).toLocaleString()}`;
    $('#ar-kpi-ai').textContent = Math.round(sum.shadowTotalProfit).toLocaleString();
    $('#ar-kpi-eff').textContent = sum.efficiencyPct != null ? `${sum.efficiencyPct.toFixed(1)}%` : '—';
    $('#ar-kpi-dist').textContent = sum.periodsPlayed ? sum.playerMeanDist.toFixed(2) : '—';
    $('#ar-kpi-aidist').textContent = sum.periodsPlayed ? `Shadow AI: ${sum.shadowMeanDist.toFixed(2)}` : 'Shadow AI: —';

    const commitBtn = $('#ar-commit');
    const autoBtn = $('#ar-autoplay');
    if (sess.finished) {
      $('#ar-month-tag').textContent = 'SIMULATION COMPLETE · 24 / 24 MONTHS';
      $('#ar-status-badge').textContent = sum.profitDelta >= 0 ? 'YOU BEAT THE AI' : 'AI WON THIS RUN';
      $('#ar-status-badge').className = 'badge ' + (sum.profitDelta >= 0 ? 'good' : 'warn');
      commitBtn.disabled = true;
      autoBtn.disabled = true;
      $('#ar-briefing').innerHTML = `
        <div class="brief-box"><small>Final Profit (You)</small><strong>${Math.round(sum.playerTotalProfit).toLocaleString()}</strong></div>
        <div class="brief-box"><small>Final Profit (AI)</small><strong>${Math.round(sum.shadowTotalProfit).toLocaleString()}</strong></div>
        <div class="brief-box"><small>Your Mean Gap</small><strong>${sum.playerMeanDist.toFixed(2)}</strong></div>
        <div class="brief-box"><small>AI Mean Gap</small><strong>${sum.shadowMeanDist.toFixed(2)}</strong></div>
      `;
    } else {
      $('#ar-month-tag').textContent = `MONTH ${prompt.calendarPeriod} · TURN ${prompt.step + 1} / ${sess.testLen}`;
      $('#ar-status-badge').textContent = 'AWAITING ORDER';
      $('#ar-status-badge').className = 'badge info';
      commitBtn.disabled = false;
      autoBtn.disabled = false;

      const coach = state.arena.coach;
      $('#ar-briefing').innerHTML = `
        <div class="brief-box"><small>SARIMAX Forecast Âₜ</small><strong style="color:${C.primary}">${prompt.forecastA.toFixed(2)}</strong></div>
        <div class="brief-box"><small>95% Band</small><strong>${prompt.lower95.toFixed(1)} – ${prompt.upper95.toFixed(1)}</strong></div>
        <div class="brief-box"><small>Rivals' Last Sum q₋₁</small><strong>${prompt.rivalsPrevSum.toFixed(1)}</strong></div>
        <div class="brief-box"><small>Your Last Output q₁</small><strong>${prompt.prevQ[0].toFixed(1)}</strong></div>
        ${coach ? `
          <div class="brief-box"><small>Coach: Best Resp.</small><strong>${prompt.brHint.toFixed(1)}</strong></div>
          <div class="brief-box"><small>Coach: Damped / q*</small><strong>${prompt.dampedHint.toFixed(1)} / ${prompt.eqHint.toFixed(1)}</strong></div>
        ` : ''}
      `;
      updateArenaPricePreview();
    }

    // Properly sliced X-range [startIdx .. endIdx] (fixes unclipped Y-axis bleed & scale distortion!)
    const startIdx = Math.max(0, sess.trainSize - 24);
    const revealedCount = sess.trainSize + sess.history.length;
    const endIdx = Math.min(sess.fullDemand.length, revealedCount + (sess.finished ? 0 : 1));
    const xDem = [];
    const visibleActual = [];
    for (let m = startIdx; m < endIdx; m++) {
      xDem.push(m);
      visibleActual.push(m < revealedCount ? sess.fullDemand[m] : null);
    }
    const fcX = [], fcPred = [], fcLo = [], fcHi = [];
    const maxFc = Math.min(sess.testLen, sess.history.length + (sess.finished ? 0 : 1));
    for (let k = 0; k < maxFc; k++) {
      fcX.push(sess.trainSize + k);
      fcPred.push(sess.forecast.predicted[k]);
      fcLo.push(sess.forecast.lower[k]);
      fcHi.push(sess.forecast.upper[k]);
    }
    Charts.drawLineChart($('#ar-canvas-demand'), {
      x: xDem,
      xLabel: 'Month →',
      yLabel: 'Demand Aₜ',
      bands: fcX.length ? [{ x: fcX, lower: fcLo, upper: fcHi, color: C.band }] : [],
      vLines: [{ x: sess.trainSize - 0.5, color: C.axis, label: 'Start' }],
      series: [
        { name: 'Realized Aₜ', x: xDem, values: visibleActual, color: C.bright, width: 2.0 },
        { name: 'SARIMAX Forecast', x: fcX, values: fcPred, color: C.primary, width: 2.2, dots: true, dotRadius: 3 },
      ],
    });

    const hist = sess.history;
    if (hist.length) {
      const hx = hist.map((r) => r.calendarPeriod);
      Charts.drawLineChart($('#ar-canvas-q'), {
        x: hx,
        xLabel: 'Month →',
        yLabel: 'Quantity q₁',
        series: [
          { name: 'Your q₁', values: hist.map((r) => r.quantities[0]), color: C.primary, width: 2.4, dots: true },
          { name: 'Shadow AI q₁', values: hist.map((r) => r.shadowQ1), color: C.tertiary, width: 1.9, dots: hist.length === 1 },
          { name: 'Nash q*', values: hist.map((r) => r.qStarActual), color: C.secondary, dashed: [5, 4], width: 1.8, dots: hist.length === 1 },
        ],
      });

      let cumYou = 0, cumAi = 0;
      const yCum = hist.map((r) => (cumYou += r.playerProfit));
      const aCum = hist.map((r) => (cumAi += r.shadowProfit));
      Charts.drawLineChart($('#ar-canvas-profit'), {
        x: hx,
        xLabel: 'Month →',
        yLabel: 'Cumulative Profit',
        series: [
          { name: 'Your Cumulative π', values: yCum, color: C.primary, width: 2.4, dots: hist.length <= 2 },
          { name: 'Shadow AI π', values: aCum, color: C.secondary, width: 2.0, dashed: [4, 4], dots: hist.length <= 2 },
        ],
      });
    } else {
      Charts.drawLineChart($('#ar-canvas-q'), { x: [72, 73], series: [{ name: 'Commit Month 72 to start', values: [null, null], color: C.primary }] });
      Charts.drawLineChart($('#ar-canvas-profit'), { x: [72, 73], series: [{ name: 'Commit Month 72 to start', values: [null, null], color: C.secondary }] });
    }
  }

  function commitArenaTurn() {
    const sess = state.arena.session;
    if (!sess || sess.finished) return;
    const q1 = Math.max(0, Number($('#ar-q-input').value) || 0);
    const rec = Engine.stepArenaDecision(sess, q1);
    if (!rec) return;

    const shock = rec.actualA - rec.forecastA;
    const beat = rec.playerProfit >= rec.shadowProfit;
    const fb = $('#ar-feedback');
    fb.className = 'feedback-banner' + (beat ? '' : ' negative');
    fb.innerHTML = `<strong>Month ${rec.calendarPeriod}:</strong> Actual A = <code>${rec.actualA.toFixed(2)}</code> (shock ${shock >= 0 ? '+' : ''}${shock.toFixed(2)}) → Price <code>${rec.price.toFixed(2)}</code>.<br>
      Your profit: <strong>${rec.playerProfit.toFixed(0)}</strong> vs. Shadow AI: <strong>${rec.shadowProfit.toFixed(0)}</strong> (Ex-post opt q₁ = ${rec.exPostOptQ.toFixed(1)}).`;

    if (!sess.finished) {
      const next = Engine.getArenaPromptInfo(sess);
      const suggested = Math.round(next.dampedHint);
      $('#ar-q-slider').value = suggested;
      $('#ar-q-input').value = suggested;
      $('#ar-q-val').value = suggested.toFixed(1);
    }
    renderArenaUI();
  }

  /* ============================================================================
   * VIEW 03: SCENARIO SUITE & PARAMETER SWEEPER
   * ========================================================================== */
  function parseSweeperSeeds() {
    const raw = $('#sw-seeds').value.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    const uniq = new Set();
    for (const tok of raw) {
      const n = Number(tok);
      if (Number.isFinite(n)) uniq.add(Math.trunc(n));
      if (uniq.size >= 20) break;
    }
    return uniq.size ? Array.from(uniq) : [11, 23, 37];
  }

  function runSweeperSuite(useExactDefaults = false) {
    if (useExactDefaults) {
      $('#sw-seeds').value = '11, 23, 37';
      $('#sw-alpha').value = '0.55';
      $('#sw-nfirms').value = '3';
    }
    const seeds = parseSweeperSeeds();
    const alpha = parseNum($('#sw-alpha').value, 0.05, 1.0, 0.55);
    const nFirms = parseNum($('#sw-nfirms').value, 3, 8, 3, true);
    $('#sw-seeds').value = seeds.join(', ');
    $('#sw-alpha').value = alpha.toFixed(2);
    $('#sw-nfirms').value = nFirms;
    state.sweeper.lastConfig = { seeds, alpha, nFirms };

    const t0 = performance.now();
    state.sweeper.suiteResult = Engine.runProjectScenarioSuite({ seeds, learningRate: alpha, nFirms });
    state.sweeper.sweepResult = Engine.runParameterSweep({ axis: state.sweeper.sweepAxis, seeds, learningRate: alpha, nFirms });
    const dt = (performance.now() - t0).toFixed(2);
    const totalRuns = state.sweeper.suiteResult.bySeed.length;
    $('#sw-tab-byseed').textContent = `All ${totalRuns} Runs`;
    $('#sw-timing').textContent = `${totalRuns} paths + sweep in ${dt} ms`;

    renderSweeperTable();
    renderSweeperCharts();
  }

  function renderSweeperTable() {
    const sw = state.sweeper;
    if (!sw.suiteResult) return;
    const head = $('#sw-summary-head');
    const body = $('#sw-summary-body');

    if (sw.tableTab === 'summary') {
      head.innerHTML = '<tr><th>Scenario</th><th>Track Dist</th><th>SD</th><th>SARIMAX MAE</th><th>Naive MAE</th><th>Mean Profit</th></tr>';
      body.innerHTML = sw.suiteResult.summary.map((row) => `
        <tr><td>${row.label}</td><td><strong>${row.mean_tracking_distance.toFixed(2)}</strong></td><td>±${row.sd_tracking_distance.toFixed(2)}</td><td>${row.mean_forecast_mae.toFixed(2)}</td><td>${row.mean_baseline_mae.toFixed(2)}</td><td>${row.mean_total_profit.toFixed(0)}</td></tr>
      `).join('');
    } else if (sw.tableTab === 'paired') {
      head.innerHTML = '<tr><th>Scenario vs. Baseline</th><th>Seed</th><th>Δ Track Dist</th><th>Δ Forecast MAE</th><th>Δ Mean Profit</th></tr>';
      body.innerHTML = sw.suiteResult.pairedChanges.map((row) => {
        const s = (v, d = 2) => (v >= 0 ? '+' : '') + v.toFixed(d);
        return `<tr><td>${row.label}</td><td>${row.seed}</td><td><strong>${s(row.tracking_distance_change, 2)}</strong></td><td>${s(row.forecast_mae_change, 4)}</td><td>${s(row.total_profit_change, 0)}</td></tr>`;
      }).join('');
    } else {
      head.innerHTML = '<tr><th>Scenario</th><th>Seed</th><th>Track Dist</th><th>SARIMAX MAE</th><th>Naive MAE</th><th>Mean Price</th><th>Profit</th></tr>';
      body.innerHTML = sw.suiteResult.bySeed.map((row) => `
        <tr><td>${row.label}</td><td>${row.seed}</td><td><strong>${row.mean_equilibrium_distance.toFixed(2)}</strong></td><td>${row.forecast_mae.toFixed(2)}</td><td>${row.baseline_mae.toFixed(2)}</td><td>${row.mean_price.toFixed(2)}</td><td>${row.mean_total_profit.toFixed(0)}</td></tr>
      `).join('');
    }
  }

  function renderSweeperCharts() {
    const sw = state.sweeper;
    const C = Charts.getColors();
    if (sw.suiteResult) {
      const colors = [C.primary, C.tertiary, C.quaternary, C.secondary];
      Charts.drawBarChart($('#sw-canvas-bars'), {
        yLabel: 'Mean Euclidean distance',
        metricLabel: 'Mean Track Dist',
        items: sw.suiteResult.summary.map((row, i) => ({
          label: row.label.replace('High ', 'Hi '),
          fullLabel: row.label,
          value: row.mean_tracking_distance,
          err: row.sd_tracking_distance,
          color: colors[i % colors.length],
          extra: `<div class="tt-row"><span>SARIMAX MAE</span><strong>${row.mean_forecast_mae.toFixed(2)}</strong></div>`,
        })),
      });
    }

    if (sw.sweepResult) {
      const pts = sw.sweepResult.points;
      const axisLabels = {
        learningRate: 'Adjustment rate α →',
        volatility: 'Shock volatility σ →',
        nFirms: 'Number of firms N →',
      };
      setHtmlIfChanged($('#sw-sens-legend'), `
        <span class="legend-item"><span class="legend-swatch" style="background:${C.primary}"></span>SARIMAX Tracking Dist.</span>
        <span class="legend-item"><span class="legend-swatch dashed" style="color:${C.secondary}"></span>Seasonal Naive Tracking Dist.</span>
        <span class="legend-item"><span class="legend-swatch dashed" style="color:${C.tertiary}"></span>Perfect Foresight Tracking Dist.</span>
      `);
      Charts.drawLineChart($('#sw-canvas-sensitivity'), {
        x: pts.map((p) => p.x),
        xFormatter: (v) => (sw.sweepAxis === 'nFirms' ? Math.round(v) : v.toFixed(2)),
        xLabel: axisLabels[sw.sweepAxis],
        yLabel: 'Mean tracking dist.',
        series: [
          { name: 'SARIMAX', values: pts.map((p) => p.sarimaxDist), color: C.primary, width: 2.4, dots: true, dotRadius: 3.5 },
          { name: 'Seasonal Naive', values: pts.map((p) => p.naiveDist), color: C.secondary, dashed: [5, 4], width: 2.0, dots: true, dotRadius: 3 },
          { name: 'Perfect Foresight', values: pts.map((p) => p.oracleDist), color: C.tertiary, dashed: [3, 3], width: 1.9, dots: true, dotRadius: 3 },
        ],
      });
    }
  }

  /* ============================================================================
   * VIEW 04: EQUATIONS & SELF-VERIFICATION
   * ========================================================================== */
  function renderEquationsView() {
    const b = state.baseline;
    const bEig = Engine.stabilityEigenvalues(b.nFirms, b.learningRate);
    const qStarBase = Engine.equilibrium(b.base, b.nFirms, b.slope, b.marginalCost);
    const pStarBase = b.base - b.slope * b.nFirms * qStarBase;
    const piStarBase = qStarBase * (pStarBase - b.marginalCost);

    $('#eq-cards').innerHTML = `
      <article class="eq-card">
        <span class="micro">01 / Demand Generator · demand.py</span>
        <h3>Synthetic Inverse-Demand Intercept</h3>
        <div class="formula-block">Aₜ = A₀ + trend·t + S·sin(2πt/12) + uₜ
uₜ = ρ·uₜ₋₁ + εₜ,   εₜ ~ N(0, σ²)</div>
        <div class="live-sub">Live: A₀=${b.base.toFixed(1)}, trend=${b.trend.toFixed(2)}, S=${b.seasonality.toFixed(1)}, σ=${b.volatility.toFixed(1)}, ρ=${b.shockPersistence.toFixed(2)}, seed=${b.seed}</div>
      </article>

      <article class="eq-card">
        <span class="micro">02 / One-Step Forecast · forecast.py</span>
        <h3>Time-Ordered SARIMAX(1,0,0) vs. Seasonal Naive</h3>
        <div class="formula-block">yₜ = β₀ + β₁(t/12) + β₂sin(2πt/12) + β₃cos(2πt/12) + eₜ
eₜ = ϕ·eₜ₋₁ + νₜ,   Âₜ = Xₜβ̂ + ϕ̂(yₜ₋₁ − Xₜ₋₁β̂)
Seasonal Naive: Â_naive,t = yₜ₋₁₂</div>
        <div class="live-sub">Trained strictly on months 0..${b.trainSize - 1}; each test month ${b.trainSize}..${b.n - 1} enters the filter only after prediction.</div>
      </article>

      <article class="eq-card">
        <span class="micro">03 / Cournot Competition · cournot.py</span>
        <h3>Best Response, Clearing Price &amp; Nash Target</h3>
        <div class="formula-block">BRᵢ(Âₜ, q₋ᵢ,ₜ₋₁) = max{0, (Âₜ − c − b·Σⱼ≠ᵢ qⱼ,ₜ₋₁) / (2b)}
qᵢ,ₜ = (1 − α)·qᵢ,ₜ₋₁ + α·BRᵢ,   Pₜ = Aₜ − b·Σᵢ qᵢ,ₜ
q*(Aₜ) = max{0, (Aₜ − c) / [b(N + 1)]}</div>
        <div class="live-sub">At A=${b.base.toFixed(1)}, N=${b.nFirms}, b=${b.slope}, c=${b.marginalCost.toFixed(1)}: q*=${qStarBase.toFixed(3)}, P*=${pStarBase.toFixed(2)}, π*=${piStarBase.toFixed(1)}</div>
      </article>

      <article class="eq-card">
        <span class="micro">04 / Interior Stability · cournot.py</span>
        <h3>Common &amp; Difference Eigenvalues</h3>
        <div class="formula-block">λ_common = 1 − α(N + 1)/2,   λ_diff = 1 − α/2
Locally stable interior ⇔ 0 &lt; α &lt; 4/(N + 1)</div>
        <div class="live-sub">Live (N=${b.nFirms}, α=${b.learningRate.toFixed(2)}): λ_c=${bEig.common_mode.toFixed(4)}, λ_d=${bEig.difference_mode.toFixed(4)}, α_crit=${bEig.critical_alpha.toFixed(3)} → ${bEig.stable_interior ? 'STABLE' : 'UNSTABLE'}</div>
      </article>
    `;

    if (!state.verifyRanOnce) {
      state.verifyRanOnce = true;
      runAndRenderVerification();
    }
  }

  function runAndRenderVerification() {
    const res = Engine.runSelfVerification();
    const badge = $('#verify-summary-badge');
    badge.textContent = `${res.passedCount} / ${res.totalCount} PASSED`;
    badge.className = 'badge ' + (res.allPassed ? 'good' : 'warn');
    $('#verify-list').innerHTML = res.checks.map((ck) => `
      <div class="verify-row">
        <span class="verify-pill ${ck.passed ? 'pass' : 'fail'}">${ck.passed ? 'PASS' : 'FAIL'}</span>
        <div>
          <strong>${ck.name}</strong>
          <small>${ck.detail}</small>
        </div>
      </div>
    `).join('');
  }

  /* ============================================================================
   * SAFE EXPORTS (Lazy-Init Guard + TypedArray Replacer + Deferred Revoke)
   * ========================================================================== */
  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportCurrentCSV() {
    ensureBaselineComputed();
    const rows = getActiveBaselineRows();
    const header = 'calendar_period,period,actual_A,decision_A,total_quantity,price,eq_q_per_firm,eq_total_q,distance_to_equilibrium,total_profit\n';
    const lines = rows.map((r) => [
      r.calendar_period, r.period, r.actual_A, r.decision_A, r.total_quantity,
      r.price, r.equilibrium_quantity_per_firm, r.equilibrium_total_quantity,
      r.distance_to_equilibrium, r.total_profit,
    ].join(',')).join('\n');
    downloadBlob('cournot_simulation.csv', header + lines, 'text/csv');
    showToast('Downloaded cournot_simulation.csv');
  }

  function exportCurrentJSON() {
    ensureBaselineComputed();
    const json = JSON.stringify(state.baseline.result, (_, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v), 2);
    downloadBlob('cournot_simulation.json', json, 'application/json');
    showToast('Downloaded cournot_simulation.json');
  }

  /* ============================================================================
   * EVENT BINDING & LAZY INIT
   * ========================================================================== */
  function bindEvents() {
    $$('.mode-tab').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));

    $('#btn-theme').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark', true));

    $('#btn-share-url').addEventListener('click', () => {
      const hash = encodeStateToHash();
      window.history.replaceState(null, '', hash);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(window.location.href)
          .then(() => showToast('Shareable URL copied!'))
          .catch(() => showToast('URL updated — copy from address bar'));
      } else {
        showToast('URL updated — copy from address bar');
      }
    });
    $('#btn-export-csv').addEventListener('click', exportCurrentCSV);
    $('#btn-export-json').addEventListener('click', exportCurrentJSON);

    $('#b-table-body').addEventListener('click', (e) => {
      const tr = e.target && e.target.closest ? e.target.closest('tr[data-row-idx]') : null;
      if (tr) setBaselineCursor(Number(tr.dataset.rowIdx));
    });
    $('#b-shock-chips').addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('button[data-del-shock]') : null;
      if (!btn) return;
      state.baseline.shocks.splice(Number(btn.dataset.delShock), 1);
      recomputeBaseline(false);
    });

    $$('[data-b-preset]').forEach((btn) => btn.addEventListener('click', () => applyBaselinePreset(btn.dataset.bPreset)));

    const bindRange = (id, outId, obj, key, fmt, onAfter) => {
      $(id).addEventListener('input', (e) => {
        clearActivePresetChip();
        const val = Number(e.target.value);
        obj[key] = val;
        if (outId) $(outId).value = fmt(val);
        onAfter();
      });
    };

    const b = state.baseline;
    $('#b-fixed-mode').addEventListener('change', (e) => {
      clearActivePresetChip();
      b.fixedMode = e.target.checked;
      syncBaselineInputsFromState();
      recomputeBaseline(true);
    });
    bindRange('#b-nfirms', '#b-nfirms-val', b, 'nFirms', (v) => v, () => scheduleBaselineRecompute(false));
    bindRange('#b-alpha', '#b-alpha-val', b, 'learningRate', (v) => v.toFixed(2), () => scheduleBaselineRecompute(false));
    bindRange('#b-slope', '#b-slope-val', b, 'slope', (v) => v.toFixed(3), () => scheduleBaselineRecompute(false));
    bindRange('#b-mc', '#b-mc-val', b, 'marginalCost', (v) => v.toFixed(1), () => scheduleBaselineRecompute(false));
    $('#b-asym').addEventListener('change', (e) => { clearActivePresetChip(); b.asymmetricInit = e.target.checked; recomputeBaseline(false); });
    $('#b-seed').addEventListener('change', (e) => {
      clearActivePresetChip();
      const s = parseNum(e.target.value, -1e9, 1e9, 7, true);
      b.seed = s;
      e.target.value = s;
      recomputeBaseline(false);
    });
    $('#b-rand-seed').addEventListener('click', () => {
      clearActivePresetChip();
      b.seed = Math.floor(Math.random() * 9000) + 100;
      $('#b-seed').value = b.seed;
      recomputeBaseline(false);
    });
    bindRange('#b-base', '#b-base-val', b, 'base', (v) => v.toFixed(1), () => scheduleBaselineRecompute(false));
    bindRange('#b-trend', '#b-trend-val', b, 'trend', (v) => v.toFixed(2), () => scheduleBaselineRecompute(false));
    bindRange('#b-season', '#b-season-val', b, 'seasonality', (v) => v.toFixed(1), () => scheduleBaselineRecompute(false));
    bindRange('#b-vol', '#b-vol-val', b, 'volatility', (v) => v.toFixed(1), () => scheduleBaselineRecompute(false));
    bindRange('#b-rho', '#b-rho-val', b, 'shockPersistence', (v) => v.toFixed(2), () => scheduleBaselineRecompute(false));
    $('#b-policy').addEventListener('change', (e) => {
      b.policy = VALID_POLICIES.has(e.target.value) ? e.target.value : 'sarimax';
      renderBaselineDiagnosticsAndTable();
      updateBaselineCursorUI();
      renderBaselineCharts(false);
    });
    $('#b-overlay-all').addEventListener('change', (e) => { b.overlayAll = e.target.checked; renderBaselineCharts(false); });

    $('#b-play').addEventListener('click', toggleBaselinePlayback);
    $('#b-step-back').addEventListener('click', () => { stopBaselinePlayback(); setBaselineCursor(Math.max(0, b.cursor - 1)); });
    $('#b-step-fwd').addEventListener('click', () => { stopBaselinePlayback(); setBaselineCursor(Math.min(getActiveBaselineRows().length - 1, b.cursor + 1)); });
    $('#b-reset-end').addEventListener('click', () => { stopBaselinePlayback(); setBaselineCursor(getActiveBaselineRows().length - 1); });
    $('#b-speed').addEventListener('change', (e) => { b.speedMs = Number(e.target.value); if (b.playing) { stopBaselinePlayback(); toggleBaselinePlayback(); } });
    $('#b-scrubber').addEventListener('input', (e) => { stopBaselinePlayback(); scheduleCursorUpdate(Number(e.target.value)); });

    $$('[data-shock]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rows = getActiveBaselineRows();
        const period = rows[Math.min(b.cursor, rows.length - 1)].calendar_period;
        const kind = btn.dataset.shock;
        if (kind === 'boom') b.shocks.push({ period, type: 'pulse', magnitude: 15, duration: 2 });
        else if (kind === 'crash') b.shocks.push({ period, type: 'pulse', magnitude: -15, duration: 2 });
        else if (kind === 'step') b.shocks.push({ period, type: 'step', magnitude: 20 });
        recomputeBaseline(false);
        showToast(`Injected ${kind} shock at Month ${period}`);
      });
    });
    $('#b-clear-shocks').addEventListener('click', () => { b.shocks = []; recomputeBaseline(false); });

    $$('#b-chart3-tabs .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
      $$('#b-chart3-tabs .seg-btn').forEach((x) => x.classList.toggle('active', x === btn));
      b.chart3Mode = btn.dataset.b3;
      renderBaselineCharts(false);
    }));

    // Arena bindings
    $('#ar-new-game').addEventListener('click', startNewArenaGame);
    $('#ar-preset').addEventListener('change', startNewArenaGame);
    $('#ar-rival').addEventListener('change', startNewArenaGame);
    $('#ar-coach').addEventListener('change', (e) => { state.arena.coach = e.target.checked; renderArenaUI(); });
    $('#ar-q-slider').addEventListener('input', (e) => {
      const v = Math.max(0, Number(e.target.value) || 0);
      $('#ar-q-input').value = v;
      $('#ar-q-val').value = v.toFixed(1);
      updateArenaPricePreview();
    });
    $('#ar-q-input').addEventListener('input', (e) => {
      const v = Math.max(0, Math.min(600, Number(e.target.value) || 0));
      $('#ar-q-slider').value = v;
      $('#ar-q-val').value = v.toFixed(1);
      updateArenaPricePreview();
    });
    $$('[data-ar-pick]').forEach((btn) => btn.addEventListener('click', () => {
      const prompt = Engine.getArenaPromptInfo(state.arena.session);
      if (!prompt) return;
      let val = prompt.dampedHint;
      if (btn.dataset.arPick === 'hold') val = prompt.prevQ[0];
      else if (btn.dataset.arPick === 'br') val = prompt.brHint;
      else if (btn.dataset.arPick === 'aggressive') val = prompt.dampedHint * 1.15;
      val = Math.max(0, Math.min(600, Math.round(val * 10) / 10));
      $('#ar-q-slider').value = val;
      $('#ar-q-input').value = val;
      $('#ar-q-val').value = val.toFixed(1);
      updateArenaPricePreview();
    }));
    $('#ar-commit').addEventListener('click', commitArenaTurn);
    $('#ar-autoplay').addEventListener('click', () => {
      const sess = state.arena.session;
      while (sess && !sess.finished) {
        const prompt = Engine.getArenaPromptInfo(sess);
        Engine.stepArenaDecision(sess, prompt.dampedHint);
      }
      const sum = Engine.summarizeArena(sess);
      const fb = $('#ar-feedback');
      fb.className = 'feedback-banner' + (sum.profitDelta >= 0 ? '' : ' negative');
      fb.innerHTML = `<strong>Auto-Finished 24 months.</strong> Your total profit: <strong>${Math.round(sum.playerTotalProfit).toLocaleString()}</strong> vs. Shadow AI: <strong>${Math.round(sum.shadowTotalProfit).toLocaleString()}</strong>.`;
      renderArenaUI();
      showToast('Auto-finished remaining months');
    });

    // Sweeper bindings
    $('#sw-run-exact').addEventListener('click', () => runSweeperSuite(true));
    $('#sw-run-custom').addEventListener('click', () => runSweeperSuite(false));
    $$('#sw-table-tabs .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
      $$('#sw-table-tabs .seg-btn').forEach((x) => x.classList.toggle('active', x === btn));
      state.sweeper.tableTab = btn.dataset.swtab;
      renderSweeperTable();
    }));
    $$('#sw-axis-tabs .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
      $$('#sw-axis-tabs .seg-btn').forEach((x) => x.classList.toggle('active', x === btn));
      state.sweeper.sweepAxis = btn.dataset.axis;
      const cfg = state.sweeper.lastConfig;
      state.sweeper.sweepResult = Engine.runParameterSweep({ axis: state.sweeper.sweepAxis, seeds: cfg.seeds, learningRate: cfg.alpha, nFirms: cfg.nFirms });
      renderSweeperCharts();
    }));

    $('#btn-run-verify').addEventListener('click', () => {
      runAndRenderVerification();
      showToast('Verification suite executed');
    });

    window.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable)) return;
      if (e.code === 'Space' && state.view === 'baseline') {
        e.preventDefault();
        toggleBaselinePlayback();
      } else if (e.code === 'ArrowRight' && state.view === 'baseline') {
        $('#b-step-fwd').click();
      } else if (e.code === 'ArrowLeft' && state.view === 'baseline') {
        $('#b-step-back').click();
      }
    });

    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.view === 'baseline' && state.baseline.result) renderBaselineCharts(false);
        else if (state.view === 'arena' && state.arena.session) renderArenaUI();
        else if (state.view === 'sweeper' && state.sweeper.suiteResult) renderSweeperCharts();
      }, 100);
    }, { passive: true });
  }

  function init() {
    initTheme();
    loadStateFromHash();
    bindEvents();
    syncBaselineInputsFromState();
    if (state.view === 'baseline') {
      state.initializedViews.baseline = true;
      recomputeBaseline(true);
    } else {
      switchView(state.view);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
