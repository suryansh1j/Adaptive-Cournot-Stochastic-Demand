/* Core simulation engine for Forecasting Demand & Firm Competition (market_project/).
 * True LRU demand/forecast cache (|D entries satisfy |F requests), strict Cournot
 * validation matching market_project/cournot.py, and fast parameter sweep reuse.
 */
(function (global) {
  'use strict';

  const MathLib = (typeof module !== 'undefined' && module.exports)
    ? require('./math.js')
    : global.CournotMath;
  const Presets = (typeof module !== 'undefined' && module.exports)
    ? require('./presets.js')
    : global.CournotPresets;

  const TWO_PI = 2 * Math.PI;

  const PROJECT_SCENARIOS = {
    baseline: { label: 'Baseline', trend: 0.18, seasonality: 8.0, volatility: 3.0 },
    high_trend: { label: 'High trend', trend: 0.36, seasonality: 8.0, volatility: 3.0 },
    high_seasonality: { label: 'High seasonality', trend: 0.18, seasonality: 14.0, volatility: 3.0 },
    high_volatility: { label: 'High volatility', trend: 0.18, seasonality: 8.0, volatility: 7.0 },
  };

  const PROJECT_SEEDS = [11, 23, 37];

  // True LRU cache for (demand + SARIMAX forecast)
  const _FORECAST_CACHE = new Map();
  const _CACHE_MAX = 64;

  function demandCacheBaseKey(cfg) {
    const n = cfg.n ?? 96;
    const trainSize = cfg.trainSize ?? 72;
    const seed = Math.trunc(Number(cfg.seed ?? 7));
    const base = cfg.base ?? 85.0;
    const trend = cfg.trend ?? 0.18;
    const seasonality = cfg.seasonality ?? 8.0;
    const volatility = cfg.volatility ?? 3.0;
    const shockPersistence = cfg.shockPersistence ?? 0.35;
    let shKey = '';
    if (cfg.shocks && cfg.shocks.length) {
      shKey = cfg.shocks.map((s) => `${Math.trunc(s.period)}:${s.type}:${s.magnitude}:${Math.trunc(s.duration || 1)}`).join('|');
    }
    return `${n}|${trainSize}|${seed}|${base}|${trend}|${seasonality}|${volatility}|${shockPersistence}|${shKey}`;
  }

  function lruTouch(key, val) {
    _FORECAST_CACHE.delete(key);
    _FORECAST_CACHE.set(key, val);
    return val;
  }

  function getCachedDemandAndForecast(cfg, diagnostics = true) {
    const baseKey = demandCacheBaseKey(cfg);
    const keyD = baseKey + '|D';
    const keyF = baseKey + '|F';

    // Full diagnostic entry satisfies both diagnostics=true and diagnostics=false requests
    if (_FORECAST_CACHE.has(keyD)) {
      return lruTouch(keyD, _FORECAST_CACHE.get(keyD));
    }
    if (!diagnostics && _FORECAST_CACHE.has(keyF)) {
      return lruTouch(keyF, _FORECAST_CACHE.get(keyF));
    }

    const demandObj = generateDemand(cfg);
    const forecast = MathLib.evaluateForecast(demandObj.intercept, cfg.trainSize ?? 72, { diagnostics });
    const entry = { demandObj, forecast };
    const storeKey = diagnostics ? keyD : keyF;
    if (diagnostics) _FORECAST_CACHE.delete(keyF);
    if (_FORECAST_CACHE.size >= _CACHE_MAX) {
      _FORECAST_CACHE.delete(_FORECAST_CACHE.keys().next().value);
    }
    _FORECAST_CACHE.set(storeKey, entry);
    return entry;
  }

  /* ============================================================================
   * 1. DEMAND & COURNOT ENGINE (market_project/demand.py & cournot.py)
   * ========================================================================== */

  function generateDemand(opts = {}) {
    const {
      n = 96,
      seed = 7,
      trend = 0.18,
      seasonality = 8.0,
      volatility = 3.0,
      base = 85.0,
      shockPersistence = 0.35,
      shocks = [],
    } = opts;

    const { values: z, exactNumpy } = MathLib.getStandardNormals(seed, n, Presets);
    const hasShocks = shocks && shocks.length > 0;
    const volScale = hasShocks ? new Float64Array(n).fill(1.0) : null;
    const addShift = hasShocks ? new Float64Array(n) : null;

    if (hasShocks) {
      for (let idx = 0; idx < shocks.length; idx++) {
        const sh = shocks[idx];
        const p = Math.trunc(Number(sh.period));
        const mag = Number(sh.magnitude) || 0;
        const dur = Math.max(1, Math.trunc(Number(sh.duration) || 1));
        if (sh.type === 'pulse') {
          for (let k = Math.max(0, p); k < Math.min(n, p + dur); k++) addShift[k] += mag;
        } else if (sh.type === 'step') {
          for (let k = Math.max(0, p); k < n; k++) addShift[k] += mag;
        } else if (sh.type === 'vol_burst') {
          for (let k = Math.max(0, p); k < Math.min(n, p + dur); k++) volScale[k] *= Math.max(0.1, mag);
        }
      }
    }

    const intercept = new Float64Array(n);
    let prevShock = 0.0;
    const stepAngle = TWO_PI / 12.0;
    for (let t = 0; t < n; t++) {
      const vMult = hasShocks ? volScale[t] : 1.0;
      const shock = z[t] * volatility * vMult + (t > 0 ? shockPersistence * prevShock : 0.0);
      prevShock = shock;
      intercept[t] = base + trend * t + seasonality * Math.sin(stepAngle * t) + shock + (hasShocks ? addShift[t] : 0.0);
    }

    return { intercept, exactNumpy };
  }

  function equilibrium(intercept, nFirms = 3, slope = 0.08, marginalCost = 12.0) {
    return Math.max(0.0, (intercept - marginalCost) / (slope * (nFirms + 1)));
  }

  function bestResponse(intercept, rivalsQuantity, slope = 0.08, marginalCost = 12.0) {
    return Math.max(0.0, (intercept - marginalCost - slope * rivalsQuantity) / (2 * slope));
  }

  function stabilityEigenvalues(nFirms = 3, learningRate = 0.55) {
    const common = 1.0 - (learningRate * (nFirms + 1)) / 2.0;
    const diff = 1.0 - learningRate / 2.0;
    return {
      common_mode: common,
      difference_mode: diff,
      spectral_radius: Math.max(Math.abs(common), Math.abs(diff)),
      critical_alpha: 4.0 / (nFirms + 1),
      stable_interior: learningRate > 0 && learningRate < 4.0 / (nFirms + 1),
    };
  }

  function simulateCournot(actualIntercepts, decisionIntercepts, opts = {}) {
    const {
      nFirms = 3,
      slope = 0.08,
      marginalCost = 12.0,
      learningRate = 0.55,
      initialQuantity = 0.0,
      startCalendarPeriod = 0,
    } = opts;

    const T = actualIntercepts.length;
    if (decisionIntercepts.length !== T) {
      throw new Error('Actual and decision intercepts must have equal length');
    }
    if (!Number.isInteger(nFirms) || nFirms < 3 || !Number.isFinite(slope) || slope <= 0 || !Number.isFinite(learningRate) || !(learningRate > 0 && learningRate <= 1)) {
      throw new Error('Need integer >=3 firms, positive slope, and 0 < learning_rate <= 1');
    }

    const old = new Float64Array(nFirms);
    if (Array.isArray(initialQuantity) || ArrayBuffer.isView(initialQuantity)) {
      if (initialQuantity.length !== nFirms) throw new Error('Initial quantity length must match nFirms');
      for (let i = 0; i < nFirms; i++) {
        const v = Number(initialQuantity[i]);
        if (!Number.isFinite(v) || v < 0) throw new Error('Initial quantities must be finite and nonnegative');
        old[i] = v;
      }
    } else {
      const v = Number(initialQuantity);
      if (!Number.isFinite(v) || v < 0) throw new Error('Initial quantity must be finite and nonnegative');
      old.fill(v);
    }

    const inv2Slope = 0.5 / slope;
    const invSlopeN1 = 1.0 / (slope * (nFirms + 1));
    const keepWeight = 1.0 - learningRate;
    const rows = new Array(T);

    for (let t = 0; t < T; t++) {
      const a = actualIntercepts[t];
      const aHat = decisionIntercepts[t];
      let oldSum = 0;
      for (let i = 0; i < nFirms; i++) oldSum += old[i];

      const q = new Array(nFirms);
      let total = 0;
      for (let i = 0; i < nFirms; i++) {
        const rawResp = (aHat - marginalCost - slope * (oldSum - old[i])) * inv2Slope;
        const qi = keepWeight * old[i] + learningRate * (rawResp > 0 ? rawResp : 0.0);
        q[i] = qi;
        total += qi;
      }

      const price = a - slope * total;
      const margin = price - marginalCost;
      const profits = new Array(nFirms);
      let totalProfit = 0;
      for (let i = 0; i < nFirms; i++) {
        const pi = q[i] * margin;
        profits[i] = pi;
        totalProfit += pi;
      }

      const qStarRaw = (a - marginalCost) * invSlopeN1;
      const qStar = qStarRaw > 0 ? qStarRaw : 0.0;
      let sqDist = 0;
      for (let i = 0; i < nFirms; i++) {
        const d = q[i] - qStar;
        sqDist += d * d;
        old[i] = q[i];
      }

      rows[t] = {
        calendar_period: startCalendarPeriod + t,
        period: t,
        actual_A: a,
        decision_A: aHat,
        total_quantity: total,
        price,
        equilibrium_quantity_per_firm: qStar,
        equilibrium_total_quantity: nFirms * qStar,
        distance_to_equilibrium: Math.sqrt(sqDist),
        quantities: q,
        profits,
        total_profit: totalProfit,
      };
    }
    return rows;
  }

  function makeInitialQuantities(baseQ, nFirms, asymmetric = true) {
    const arr = new Array(nFirms);
    if (!asymmetric || nFirms < 2) {
      arr.fill(baseQ);
      return arr;
    }
    for (let i = 0; i < nFirms; i++) {
      const frac = -0.1 + (0.2 * i) / (nFirms - 1);
      arr[i] = Math.max(0, baseQ * (1.0 + frac));
    }
    return arr;
  }

  function summarizeCournotRun(rows) {
    const n = rows.length;
    if (!n) {
      return { mean_distance: NaN, final_distance: NaN, mean_total_profit: NaN, cumulative_total_profit: 0, mean_price: NaN };
    }
    let sumDist = 0, sumProfit = 0, sumPrice = 0;
    for (let i = 0; i < n; i++) {
      sumDist += rows[i].distance_to_equilibrium;
      sumProfit += rows[i].total_profit;
      sumPrice += rows[i].price;
    }
    return {
      mean_distance: sumDist / n,
      final_distance: rows[n - 1].distance_to_equilibrium,
      mean_total_profit: sumProfit / n,
      cumulative_total_profit: sumProfit,
      mean_price: sumPrice / n,
    };
  }

  function runBaselinePipeline(params = {}) {
    const cfg = {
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
      shocks: [],
      diagnostics: true,
      ...params,
    };

    const { demandObj, forecast } = getCachedDemandAndForecast(cfg, cfg.diagnostics);
    const initBase = equilibrium(demandObj.intercept[cfg.trainSize - 1], cfg.nFirms, cfg.slope, cfg.marginalCost);
    const initialQuantity = makeInitialQuantities(initBase, cfg.nFirms, cfg.asymmetricInit);

    const commonSimOpts = {
      nFirms: cfg.nFirms,
      slope: cfg.slope,
      marginalCost: cfg.marginalCost,
      learningRate: cfg.learningRate,
      initialQuantity,
      startCalendarPeriod: cfg.trainSize,
    };

    const sarimaxRows = simulateCournot(forecast.actual, forecast.predicted, commonSimOpts);
    const naiveRows = simulateCournot(forecast.actual, forecast.baseline, commonSimOpts);
    const oracleRows = simulateCournot(forecast.actual, forecast.oracle, commonSimOpts);

    return {
      config: cfg,
      demand: demandObj.intercept,
      exactNumpySeed: demandObj.exactNumpy,
      forecast,
      initialQuantity,
      eigenvalues: stabilityEigenvalues(cfg.nFirms, cfg.learningRate),
      runs: {
        sarimax: { rows: sarimaxRows, summary: summarizeCournotRun(sarimaxRows) },
        seasonal_naive: { rows: naiveRows, summary: summarizeCournotRun(naiveRows) },
        oracle: { rows: oracleRows, summary: summarizeCournotRun(oracleRows) },
      },
    };
  }

  function runFixedDemandConvergence(params = {}) {
    const cfg = {
      A: 85.0,
      steps: 80,
      nFirms: 3,
      slope: 0.08,
      marginalCost: 12.0,
      learningRate: 0.55,
      asymmetricInit: true,
      initialQuantity: null,
      ...params,
    };
    const qStar = equilibrium(cfg.A, cfg.nFirms, cfg.slope, cfg.marginalCost);
    let initQ = cfg.initialQuantity;
    if (!initQ || initQ.length !== cfg.nFirms) {
      if (!cfg.asymmetricInit) {
        initQ = new Array(cfg.nFirms).fill(qStar * 0.5);
      } else if (cfg.nFirms === 3 && Math.abs(cfg.A - 85.0) < 1e-9 && Math.abs(cfg.slope - 0.08) < 1e-9 && Math.abs(cfg.marginalCost - 12.0) < 1e-9) {
        initQ = [0.0, 80.0, 160.0];
      } else {
        initQ = Array.from({ length: cfg.nFirms }, (_, i) => (i / Math.max(1, cfg.nFirms - 1)) * qStar * 0.7);
      }
    }
    const actual = new Float64Array(cfg.steps).fill(cfg.A);
    const rows = simulateCournot(actual, actual, {
      nFirms: cfg.nFirms,
      slope: cfg.slope,
      marginalCost: cfg.marginalCost,
      learningRate: cfg.learningRate,
      initialQuantity: initQ,
      startCalendarPeriod: 0,
    });
    return {
      config: { ...cfg, initialQuantity: initQ },
      qStar,
      eigenvalues: stabilityEigenvalues(cfg.nFirms, cfg.learningRate),
      rows,
      summary: summarizeCournotRun(rows),
    };
  }

  /* ============================================================================
   * 2. MULTI-SEED SCENARIO SUITE & SENSITIVITY SWEEPER (market_project/run.py)
   * ========================================================================== */

  function runProjectScenarioSuite(opts = {}) {
    const seeds = opts.seeds || PROJECT_SEEDS;
    const scenarios = opts.scenarios || PROJECT_SCENARIOS;
    const n = opts.n ?? 96;
    const trainSize = opts.trainSize ?? 72;
    const nFirms = Math.max(3, Math.trunc(opts.nFirms ?? 3));
    const slope = opts.slope ?? 0.08;
    const marginalCost = opts.marginalCost ?? 12.0;
    const learningRate = opts.learningRate ?? 0.55;

    const bySeed = [];
    const eig = stabilityEigenvalues(nFirms, learningRate);

    for (const [scenarioKey, sc] of Object.entries(scenarios)) {
      for (let si = 0; si < seeds.length; si++) {
        const seed = seeds[si];
        const res = runBaselinePipeline({
          n, trainSize, seed,
          trend: sc.trend, seasonality: sc.seasonality, volatility: sc.volatility,
          nFirms, slope, marginalCost, learningRate, asymmetricInit: true,
          diagnostics: false,
        });
        let minDemand = Infinity;
        for (let k = 0; k < res.demand.length; k++) {
          if (res.demand[k] < minDemand) minDemand = res.demand[k];
        }
        const sSummary = res.runs.sarimax.summary;
        bySeed.push({
          scenario: scenarioKey,
          label: sc.label || scenarioKey,
          seed,
          trend: sc.trend,
          seasonality: sc.seasonality,
          volatility: sc.volatility,
          forecast_mae: res.forecast.diagnostics.sarimax.mae,
          baseline_mae: res.forecast.diagnostics.seasonal_naive.mae,
          mean_equilibrium_distance: sSummary.mean_distance,
          naive_equilibrium_distance: res.runs.seasonal_naive.summary.mean_distance,
          mean_total_profit: sSummary.mean_total_profit,
          mean_price: sSummary.mean_price,
          fit_converged: res.forecast.diagnostics.converged,
          all_periods_interior: minDemand > marginalCost,
          fixed_demand_common_eigenvalue: eig.common_mode,
          fixed_demand_difference_eigenvalue: eig.difference_mode,
          fixed_demand_locally_stable: eig.stable_interior,
        });
      }
    }

    const summary = [];
    for (const [scenarioKey, sc] of Object.entries(scenarios)) {
      const sub = bySeed.filter((r) => r.scenario === scenarioKey);
      summary.push({
        scenario: scenarioKey,
        label: sc.label || scenarioKey,
        mean_tracking_distance: MathLib.mean(sub.map((r) => r.mean_equilibrium_distance)),
        sd_tracking_distance: MathLib.sampleSd(sub.map((r) => r.mean_equilibrium_distance)),
        mean_naive_distance: MathLib.mean(sub.map((r) => r.naive_equilibrium_distance)),
        mean_forecast_mae: MathLib.mean(sub.map((r) => r.forecast_mae)),
        mean_baseline_mae: MathLib.mean(sub.map((r) => r.baseline_mae)),
        mean_total_profit: MathLib.mean(sub.map((r) => r.mean_total_profit)),
        all_periods_interior: sub.every((r) => r.all_periods_interior),
        fixed_demand_locally_stable: sub.every((r) => r.fixed_demand_locally_stable),
      });
    }

    const baseBySeed = new Map(bySeed.filter((r) => r.scenario === 'baseline').map((r) => [r.seed, r]));
    const pairedChanges = [];
    for (let i = 0; i < bySeed.length; i++) {
      const row = bySeed[i];
      if (row.scenario === 'baseline' || !baseBySeed.has(row.seed)) continue;
      const b = baseBySeed.get(row.seed);
      pairedChanges.push({
        scenario: row.scenario,
        label: row.label,
        seed: row.seed,
        tracking_distance_change: row.mean_equilibrium_distance - b.mean_equilibrium_distance,
        forecast_mae_change: row.forecast_mae - b.forecast_mae,
        total_profit_change: row.mean_total_profit - b.mean_total_profit,
      });
    }

    return { bySeed, summary, pairedChanges };
  }

  function runParameterSweep(opts = {}) {
    const {
      axis = 'learningRate',
      seeds = PROJECT_SEEDS,
      nFirms = 3,
      slope = 0.08,
      marginalCost = 12.0,
      learningRate = 0.55,
      volatility = 3.0,
      trend = 0.18,
      seasonality = 8.0,
    } = opts;

    const gridValues = axis === 'learningRate'
      ? [0.15, 0.25, 0.40, 0.55, 0.70, 0.85, 0.98]
      : axis === 'volatility'
      ? [1.0, 2.0, 3.0, 5.0, 7.0, 9.0, 11.0]
      : [3, 4, 5, 6, 7, 8];

    const precomputed = axis !== 'volatility'
      ? seeds.map((seed) => getCachedDemandAndForecast({
          n: 96, trainSize: 72, seed, base: 85.0, trend, seasonality, volatility, shockPersistence: 0.35, shocks: [],
        }, false))
      : null;

    const points = new Array(gridValues.length);
    for (let gi = 0; gi < gridValues.length; gi++) {
      const val = gridValues[gi];
      const curN = axis === 'nFirms' ? val : nFirms;
      const curAlpha = axis === 'learningRate' ? val : learningRate;
      const curVol = axis === 'volatility' ? val : volatility;
      let sumS = 0, sumN = 0, sumO = 0, sumP = 0;

      for (let si = 0; si < seeds.length; si++) {
        const { demandObj, forecast } = precomputed
          ? precomputed[si]
          : getCachedDemandAndForecast({
              n: 96, trainSize: 72, seed: seeds[si], base: 85.0, trend, seasonality, volatility: curVol, shockPersistence: 0.35, shocks: [],
            }, false);

        const initBase = equilibrium(demandObj.intercept[71], curN, slope, marginalCost);
        const initQ = makeInitialQuantities(initBase, curN, true);
        const simOpts = { nFirms: curN, slope, marginalCost, learningRate: curAlpha, initialQuantity: initQ, startCalendarPeriod: 72 };
        const sSum = summarizeCournotRun(simulateCournot(forecast.actual, forecast.predicted, simOpts));
        const nSum = summarizeCournotRun(simulateCournot(forecast.actual, forecast.baseline, simOpts));
        const oSum = summarizeCournotRun(simulateCournot(forecast.actual, forecast.oracle, simOpts));
        sumS += sSum.mean_distance;
        sumN += nSum.mean_distance;
        sumO += oSum.mean_distance;
        sumP += sSum.mean_total_profit;
      }
      const invS = 1.0 / seeds.length;
      points[gi] = {
        x: val,
        sarimaxDist: sumS * invS,
        naiveDist: sumN * invS,
        oracleDist: sumO * invS,
        meanProfit: sumP * invS,
      };
    }

    return { axis, seeds, points };
  }

  /* ============================================================================
   * 3. PLAYABLE FIRM ARENA ("BE FIRM 1")
   * ========================================================================== */

  function createArenaSession(opts = {}) {
    const {
      preset = 'baseline',
      rivalAlpha = 0.55,
      nFirms = 3,
      slope = 0.08,
      marginalCost = 12.0,
      seed = 7,
    } = opts;

    const actualN = Math.max(3, Math.trunc(nFirms));
    const isFixed = preset === 'fixed';
    const trend = preset === 'high_trend' ? 0.36 : 0.18;
    const seasonality = preset === 'high_seasonality' ? 14.0 : 8.0;
    const volatility = preset === 'high_volatility' ? 7.0 : preset === 'crisis' ? 4.0 : 3.0;
    const shocks = preset === 'crisis'
      ? [{ period: 79, type: 'step', magnitude: -18 }, { period: 87, type: 'pulse', magnitude: 22, duration: 2 }]
      : [];

    const testLen = 24;
    const trainSize = 72;
    let fullDemand;
    let forecast;

    if (isFixed) {
      fullDemand = new Float64Array(96).fill(85.0);
      const flat = new Array(testLen).fill(85.0);
      forecast = { actual: flat, predicted: flat, baseline: flat, lower: flat, upper: flat };
    } else {
      const cached = getCachedDemandAndForecast({
        n: 96, trainSize, seed, base: 85.0, trend, seasonality, volatility, shockPersistence: 0.35, shocks,
      }, false);
      fullDemand = cached.demandObj.intercept;
      forecast = cached.forecast;
    }

    const qStarInit = equilibrium(fullDemand[trainSize - 1], actualN, slope, marginalCost);
    const startQ = makeInitialQuantities(qStarInit, actualN, true);

    return {
      config: { preset, rivalAlpha, nFirms: actualN, slope, marginalCost, seed },
      trainSize,
      testLen,
      step: 0,
      finished: false,
      fullDemand,
      forecast,
      humanPrevQ: startQ.slice(),
      shadowPrevQ: startQ.slice(),
      history: [],
    };
  }

  function computeDampedChoice(prevQ, idx, aHat, b, c, alpha) {
    let sum = 0;
    for (let i = 0; i < prevQ.length; i++) sum += prevQ[i];
    const br = bestResponse(aHat, sum - prevQ[idx], b, c);
    return (1.0 - alpha) * prevQ[idx] + alpha * br;
  }

  function getArenaPromptInfo(session) {
    const t = session.step;
    if (t >= session.testLen) return null;
    const { nFirms, slope, marginalCost, rivalAlpha } = session.config;
    const aHat = session.forecast.predicted[t];
    const aNaive = session.forecast.baseline[t];
    const prevQ = session.humanPrevQ;
    let rivalsPrevSum = 0;
    for (let i = 1; i < prevQ.length; i++) rivalsPrevSum += prevQ[i];
    const brHint = bestResponse(aHat, rivalsPrevSum, slope, marginalCost);
    const dampedHint = (1.0 - rivalAlpha) * prevQ[0] + rivalAlpha * brHint;
    const eqHint = equilibrium(aHat, nFirms, slope, marginalCost);
    return {
      step: t,
      calendarPeriod: session.trainSize + t,
      forecastA: aHat,
      naiveA: aNaive,
      lower95: session.forecast.lower[t],
      upper95: session.forecast.upper[t],
      prevQ: prevQ.slice(),
      rivalsPrevSum,
      brHint,
      dampedHint,
      eqHint,
    };
  }

  function stepArenaDecision(session, playerQuantity) {
    if (session.finished || session.step >= session.testLen) return null;
    const t = session.step;
    const { nFirms, slope, marginalCost, rivalAlpha } = session.config;
    const aActual = session.forecast.actual[t];
    const aHat = session.forecast.predicted[t];
    const qPlayer = Math.max(0.0, Number(playerQuantity) || 0);

    const qHumanMarket = new Array(nFirms);
    qHumanMarket[0] = qPlayer;
    let totalHumanQ = qPlayer;
    for (let i = 1; i < nFirms; i++) {
      const qi = computeDampedChoice(session.humanPrevQ, i, aHat, slope, marginalCost, rivalAlpha);
      qHumanMarket[i] = qi;
      totalHumanQ += qi;
    }
    const priceHuman = aActual - slope * totalHumanQ;
    const profitsHuman = qHumanMarket.map((qi) => qi * (priceHuman - marginalCost));
    const qStarActual = equilibrium(aActual, nFirms, slope, marginalCost);

    const rivalsActualSum = totalHumanQ - qPlayer;
    const exPostOptQ = bestResponse(aActual, rivalsActualSum, slope, marginalCost);
    const exPostOptProfit = exPostOptQ * (aActual - slope * (exPostOptQ + rivalsActualSum) - marginalCost);

    const qShadowMarket = new Array(nFirms);
    let totalShadowQ = 0;
    for (let i = 0; i < nFirms; i++) {
      const qi = computeDampedChoice(session.shadowPrevQ, i, aHat, slope, marginalCost, rivalAlpha);
      qShadowMarket[i] = qi;
      totalShadowQ += qi;
    }
    const priceShadow = aActual - slope * totalShadowQ;
    const profitShadowFirm1 = qShadowMarket[0] * (priceShadow - marginalCost);

    const record = {
      step: t,
      calendarPeriod: session.trainSize + t,
      actualA: aActual,
      forecastA: aHat,
      qStarActual,
      quantities: qHumanMarket,
      totalQ: totalHumanQ,
      price: priceHuman,
      profits: profitsHuman,
      playerProfit: profitsHuman[0],
      playerDistToEq: Math.abs(qPlayer - qStarActual),
      exPostOptQ,
      exPostOptProfit,
      shadowQ1: qShadowMarket[0],
      shadowPrice: priceShadow,
      shadowProfit: profitShadowFirm1,
      shadowDistToEq: Math.abs(qShadowMarket[0] - qStarActual),
    };

    session.history.push(record);
    session.humanPrevQ = qHumanMarket;
    session.shadowPrevQ = qShadowMarket;
    session.step += 1;
    if (session.step >= session.testLen) session.finished = true;
    return record;
  }

  function summarizeArena(session) {
    const hist = session.history;
    const n = hist.length;
    if (!n) {
      return {
        periodsPlayed: 0, playerTotalProfit: 0, shadowTotalProfit: 0,
        exPostTotalProfit: 0, profitDelta: 0, efficiencyPct: null,
        playerMeanDist: 0, shadowMeanDist: 0,
      };
    }
    let pProf = 0, sProf = 0, eProf = 0, pDist = 0, sDist = 0;
    for (let i = 0; i < n; i++) {
      const r = hist[i];
      pProf += r.playerProfit;
      sProf += r.shadowProfit;
      eProf += r.exPostOptProfit;
      pDist += r.playerDistToEq;
      sDist += r.shadowDistToEq;
    }
    return {
      periodsPlayed: n,
      playerTotalProfit: pProf,
      shadowTotalProfit: sProf,
      exPostTotalProfit: eProf,
      profitDelta: pProf - sProf,
      efficiencyPct: eProf > 1e-9 ? (100 * pProf) / eProf : null,
      playerMeanDist: pDist / n,
      shadowMeanDist: sDist / n,
    };
  }

  /* ============================================================================
   * 4. SELF-VERIFICATION SUITE (market_project/checks.py + Python Parity)
   * ========================================================================== */

  function runSelfVerification() {
    const checks = [];
    const add = (id, name, passed, detail) => checks.push({ id, name, passed: Boolean(passed), detail });

    const a = 85.0, b = 0.08, c = 12.0, n = 3;
    const qStar = equilibrium(a, n, b, c);
    const brAtStar = bestResponse(a, (n - 1) * qStar, b, c);
    add('nash_fixed_point', 'Nash Equilibrium Fixed Point (checks.py)', Math.abs(qStar - brAtStar) < 1e-12,
      `q* = ${qStar.toFixed(6)}, BR((n-1)q*) = ${brAtStar.toFixed(6)}, |diff| = ${Math.abs(qStar - brAtStar).toExponential(2)}`);

    const d19a = generateDemand({ seed: 19 }).intercept;
    const d19b = generateDemand({ seed: 19 }).intercept;
    const d20 = generateDemand({ seed: 20 }).intercept;
    let same19 = true, diff1920 = false;
    for (let i = 0; i < d19a.length; i++) {
      if (d19a[i] !== d19b[i]) same19 = false;
      if (d19a[i] !== d20[i]) diff1920 = true;
    }
    add('reproducibility', 'Deterministic Seed Reproducibility (checks.py)', same19 && diff1920,
      `seed(19)==seed(19): ${same19}, seed(19)!=seed(20): ${diff1920}`);

    const fixed = runFixedDemandConvergence({ A: 85.0, steps: 80, initialQuantity: [0, 80, 160] });
    const finalDist = fixed.summary.final_distance;
    add('fixed_convergence', 'Fixed-Demand Convergence (80 steps, checks.py)', finalDist < 1e-6,
      `initial dist = ${fixed.rows[0].distance_to_equilibrium.toFixed(4)} → final dist = ${finalDist.toExponential(3)}`);

    const eig = stabilityEigenvalues(3, 0.55);
    const eigOk = eig.stable_interior && Math.abs(eig.common_mode - (-0.1)) < 1e-12 && Math.abs(eig.difference_mode - 0.725) < 1e-12;
    add('stability_eigenvalues', 'Linear Update Eigenvalues (cournot.py)', eigOk,
      `λ_common = ${eig.common_mode.toFixed(3)}, λ_diff = ${eig.difference_mode.toFixed(3)}, stable_interior = ${eig.stable_interior}`);

    const low = simulateCournot([80.0], [85.0])[0];
    const high = simulateCournot([100.0], [85.0])[0];
    const timingOk = Math.abs(low.total_quantity - high.total_quantity) < 1e-12 && high.price > low.price;
    add('timing_causality', 'Decision Timing Causality (checks.py)', timingOk,
      `Same forecast (85) → Q identical (${low.total_quantity.toFixed(2)}), price moves ${low.price.toFixed(2)} → ${high.price.toFixed(2)}`);

    const baseRun = runBaselinePipeline({ seed: 7 });
    const pyRef = Presets && Presets.python_reference ? Presets.python_reference.summary : null;
    if (pyRef) {
      const jsMae = baseRun.forecast.diagnostics.sarimax.mae;
      const pyMae = pyRef.main_forecast.sarimax.mae;
      const jsNaive = baseRun.forecast.diagnostics.seasonal_naive.mae;
      const pyNaive = pyRef.main_forecast.seasonal_naive.mae;
      const jsDist = baseRun.runs.sarimax.summary.mean_distance;
      const pyDist = pyRef.changing_demand.mean_tracking_distance;
      const parityOk = Math.abs(jsMae - pyMae) < 0.02 && Math.abs(jsNaive - pyNaive) < 1e-9 && Math.abs(jsDist - pyDist) < 0.1;
      add('python_baseline_parity', 'Parity vs Python Seed 7 Baseline (summary.json)', parityOk,
        `SARIMAX MAE: ${jsMae.toFixed(4)} vs Py ${pyMae.toFixed(4)} · Naive: ${jsNaive.toFixed(4)} vs ${pyNaive.toFixed(4)} · Track dist: ${jsDist.toFixed(3)} vs ${pyDist.toFixed(3)}`);
    }

    const suite = runProjectScenarioSuite();
    if (Presets && Presets.python_reference && Presets.python_reference.experiment_summary) {
      const pyExp = new Map(Presets.python_reference.experiment_summary.map((r) => [r.scenario, r]));
      let maxDistDiff = 0;
      let maxMaeDiff = 0;
      for (let i = 0; i < suite.summary.length; i++) {
        const row = suite.summary[i];
        const ref = pyExp.get(row.scenario);
        if (!ref) continue;
        maxDistDiff = Math.max(maxDistDiff, Math.abs(row.mean_tracking_distance - ref.mean_tracking_distance));
        maxMaeDiff = Math.max(maxMaeDiff, Math.abs(row.mean_forecast_mae - ref.mean_forecast_mae));
      }
      add('python_suite_parity', 'Parity vs Python 4×3 Scenario Suite (experiment_summary.csv)', maxDistDiff < 0.05 && maxMaeDiff < 0.01,
        `Max tracking-distance diff = ${maxDistDiff.toFixed(4)}, max MAE diff = ${maxMaeDiff.toFixed(4)} across 12 runs`);
    }

    return {
      allPassed: checks.every((c) => c.passed),
      passedCount: checks.filter((c) => c.passed).length,
      totalCount: checks.length,
      checks,
    };
  }

  const CournotEngine = {
    PROJECT_SCENARIOS,
    PROJECT_SEEDS,
    generateDemand,
    equilibrium,
    bestResponse,
    stabilityEigenvalues,
    simulateCournot,
    makeInitialQuantities,
    summarizeCournotRun,
    runBaselinePipeline,
    runFixedDemandConvergence,
    runProjectScenarioSuite,
    runParameterSweep,
    createArenaSession,
    getArenaPromptInfo,
    stepArenaDecision,
    summarizeArena,
    runSelfVerification,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CournotEngine;
  } else {
    global.CournotEngine = CournotEngine;
  }
})(typeof window !== 'undefined' ? window : globalThis);
