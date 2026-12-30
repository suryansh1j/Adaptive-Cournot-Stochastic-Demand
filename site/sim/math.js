/* Exact statistical, numerical, and SARIMAX(1,0,0) math routines for Forecasting Demand & Firm Competition.
 * Optimized for low latency and float64 numerical stability:
 * - OLS pre-residualization before O(1) sufficient-statistics Prais-Winsten profile MLE
 *   (eliminates catastrophic cancellation at arbitrary base intercept A0 / sigma ratios)
 * - Reusable scratch Float64Arrays (zero allocation inside Brent loop)
 * - Bounded cached calendar features
 */
(function (global) {
  'use strict';

  const Z_95 = 1.959963984540054;
  const TWO_PI = 2 * Math.PI;
  const LOG_TWO_PI = Math.log(TWO_PI);

  const _M4 = new Float64Array(20);
  const _DELTA4 = new Float64Array(4);
  const _CAL_CACHE = new Map();
  const _CAL_CACHE_MAX = 16;

  /* ---------- Deterministic PRNG (Mulberry32 + Box-Muller) ---------- */
  function createRng(seed) {
    let a = Number(seed) >>> 0;
    let spare = null;
    function uniform() {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function normal(mean = 0, sd = 1) {
      if (spare !== null) {
        const z = spare;
        spare = null;
        return mean + sd * z;
      }
      let u1 = 0;
      while (u1 <= 1e-15) u1 = uniform();
      const u2 = uniform();
      const mag = Math.sqrt(-2.0 * Math.log(u1));
      spare = mag * Math.sin(TWO_PI * u2);
      return mean + sd * (mag * Math.cos(TWO_PI * u2));
    }
    return { uniform, normal };
  }

  function getStandardNormals(seed, n, presetsData) {
    const key = String(Math.trunc(Number(seed)));
    const presets = presetsData || (typeof global !== 'undefined' ? global.CournotPresets : null);
    if (presets && presets.canonical_z && presets.canonical_z[key] && n <= presets.canonical_z[key].length) {
      return { values: presets.canonical_z[key].slice(0, n), exactNumpy: true };
    }
    const rng = createRng(seed);
    const arr = new Float64Array(n);
    for (let i = 0; i < n; i++) arr[i] = rng.normal(0, 1);
    return { values: arr, exactNumpy: false };
  }

  /* ---------- In-Place 4x4 Gaussian Elimination with Partial Pivoting ---------- */
  function solve4x4InPlace(M, out) {
    for (let col = 0; col < 4; col++) {
      let pivotRow = col;
      let maxAbs = Math.abs(M[col * 5 + col]);
      for (let r = col + 1; r < 4; r++) {
        const v = Math.abs(M[r * 5 + col]);
        if (v > maxAbs) { maxAbs = v; pivotRow = r; }
      }
      if (!Number.isFinite(maxAbs) || maxAbs < 1e-14) return false;
      if (pivotRow !== col) {
        const aOff = col * 5, bOff = pivotRow * 5;
        for (let c = col; c < 5; c++) {
          const tmp = M[aOff + c];
          M[aOff + c] = M[bOff + c];
          M[bOff + c] = tmp;
        }
      }
      const pOff = col * 5;
      const pivot = M[pOff + col];
      for (let r = col + 1; r < 4; r++) {
        const rOff = r * 5;
        const factor = M[rOff + col] / pivot;
        M[rOff + col] = 0;
        for (let c = col + 1; c < 5; c++) M[rOff + c] -= factor * M[pOff + c];
      }
    }
    for (let i = 3; i >= 0; i--) {
      const iOff = i * 5;
      let sum = M[iOff + 4];
      for (let j = i + 1; j < 4; j++) sum -= M[iOff + j] * out[j];
      const val = sum / M[iOff + i];
      if (!Number.isFinite(val)) return false;
      out[i] = val;
    }
    return true;
  }

  /* ---------- Brent 1D Bounded Minimization ---------- */
  function minimizeScalarBounded(fn, a, b, tol = 1e-9, maxIter = 80) {
    const CGOLD = 0.3819660112501051;
    let x = a + CGOLD * (b - a);
    let w = x, v = x;
    let fx = fn(x);
    let fw = fx, fv = fx;
    let d = 0, e = 0;
    let lo = a, hi = b;

    for (let iter = 0; iter < maxIter; iter++) {
      const xm = 0.5 * (lo + hi);
      const tol1 = tol * Math.abs(x) + 1e-11;
      const tol2 = 2.0 * tol1;
      if (Math.abs(x - xm) <= tol2 - 0.5 * (hi - lo)) {
        return { x, fx, converged: true, iterations: iter };
      }
      let useGolden = true;
      let u = 0;
      if (Math.abs(e) > tol1) {
        const r = (x - w) * (fx - fv);
        let q = (x - v) * (fx - fw);
        let p = (x - v) * q - (x - w) * r;
        q = 2.0 * (q - r);
        if (q > 0) p = -p;
        q = Math.abs(q);
        const etemp = e;
        e = d;
        if (Math.abs(p) < Math.abs(0.5 * q * etemp) && p > q * (lo - x) && p < q * (hi - x)) {
          d = p / q;
          u = x + d;
          if (u - lo < tol2 || hi - u < tol2) d = xm >= x ? tol1 : -tol1;
          useGolden = false;
        }
      }
      if (useGolden) {
        e = (x >= xm ? lo : hi) - x;
        d = CGOLD * e;
      }
      u = Math.abs(d) >= tol1 ? x + d : x + (d >= 0 ? tol1 : -tol1);
      const fu = fn(u);
      if (fu <= fx) {
        if (u >= x) lo = x; else hi = x;
        v = w; fv = fw;
        w = x; fw = fx;
        x = u; fx = fu;
      } else {
        if (u < x) lo = u; else hi = u;
        if (fu <= fw || w === x) { v = w; fv = fw; w = u; fw = fu; }
        else if (fu <= fv || v === x || v === w) { v = u; fv = fu; }
      }
    }
    return { x, fx, converged: false, iterations: maxIter };
  }

  /* ---------- Special Functions & Statistical Diagnostics ---------- */
  function logGamma(z) {
    const p = [
      0.99999999999980993, 676.5203681218851, -1259.1392167224028,
      771.32342877765313, -176.61502916214059, 12.507343278686905,
      -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
    ];
    if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
    const zz = z - 1;
    let x = p[0];
    for (let i = 1; i < p.length; i++) x += p[i] / (zz + i);
    const t = zz + 7.5;
    return 0.5 * LOG_TWO_PI + (zz + 0.5) * Math.log(t) - t + Math.log(x);
  }

  function chi2Survival(x, df) {
    if (!(df > 0) || !Number.isFinite(x)) return NaN;
    if (x <= 0) return 1.0;
    const a = df * 0.5;
    const z = x * 0.5;
    const gln = logGamma(a);
    if (z < a + 1.0) {
      let ap = a, sum = 1.0 / a, del = sum;
      for (let n = 1; n <= 160; n++) {
        ap += 1.0;
        del *= z / ap;
        sum += del;
        if (Math.abs(del) < Math.abs(sum) * 1e-14) break;
      }
      return Math.max(0, Math.min(1, 1.0 - sum * Math.exp(-z + a * Math.log(z) - gln)));
    }
    const FPMIN = 1e-300;
    let b = z + 1.0 - a, c = 1.0 / FPMIN, d = 1.0 / b, h = d;
    for (let i = 1; i <= 160; i++) {
      const an = -i * (i - a);
      b += 2.0;
      d = an * d + b; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = b + an / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1.0 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1.0) < 1e-14) break;
    }
    return Math.max(0, Math.min(1, Math.exp(-z + a * Math.log(z) - gln) * h));
  }

  function mean(arr) {
    const n = arr.length;
    if (!n) return NaN;
    let s = 0;
    for (let i = 0; i < n; i++) s += arr[i];
    return s / n;
  }

  function sampleSd(arr) {
    const n = arr.length;
    if (n < 2) return 0;
    const m = mean(arr);
    let ss = 0;
    for (let i = 0; i < n; i++) {
      const d = arr[i] - m;
      ss += d * d;
    }
    return Math.sqrt(ss / (n - 1));
  }

  function errorMetrics(actual, predicted) {
    const n = actual.length;
    let sumAbs = 0, sumSq = 0;
    for (let i = 0; i < n; i++) {
      const e = actual[i] - predicted[i];
      sumAbs += Math.abs(e);
      sumSq += e * e;
    }
    return { mae: sumAbs / n, rmse: Math.sqrt(sumSq / n), mse: sumSq / n };
  }

  function ljungBox(residuals, lag = 12) {
    const n = residuals.length;
    if (n <= lag) return { stat: NaN, pvalue: NaN };
    const m = mean(residuals);
    let denom = 0;
    for (let i = 0; i < n; i++) { const d = residuals[i] - m; denom += d * d; }
    if (denom <= 1e-18) return { stat: 0, pvalue: 1 };
    let q = 0;
    for (let k = 1; k <= lag; k++) {
      let num = 0;
      for (let t = k; t < n; t++) num += (residuals[t] - m) * (residuals[t - k] - m);
      const rk = num / denom;
      q += (rk * rk) / (n - k);
    }
    q *= n * (n + 2);
    return { stat: q, pvalue: chi2Survival(q, lag) };
  }

  function jarqueBera(residuals) {
    const n = residuals.length;
    if (n < 3) return { stat: NaN, pvalue: NaN, skewness: NaN, kurtosis: NaN };
    const m = mean(residuals);
    let m2 = 0, m3 = 0, m4 = 0;
    for (let i = 0; i < n; i++) {
      const d = residuals[i] - m;
      const d2 = d * d;
      m2 += d2; m3 += d2 * d; m4 += d2 * d2;
    }
    m2 /= n; m3 /= n; m4 /= n;
    if (m2 <= 1e-18) return { stat: 0, pvalue: 1, skewness: 0, kurtosis: 0 };
    const skew = m3 / Math.pow(m2, 1.5);
    const excessKurt = m4 / (m2 * m2) - 3.0;
    const jb = (n / 6.0) * (skew * skew + 0.25 * excessKurt * excessKurt);
    return { stat: jb, pvalue: Math.exp(-jb * 0.5), skewness: skew, kurtosis: excessKurt + 3.0 };
  }

  /* ---------- Bounded Cached Flat Calendar Features (stride 4) ---------- */
  function calendarFeaturesFlat(n) {
    let cached = _CAL_CACHE.get(n);
    if (cached) return cached;
    cached = new Float64Array(n * 4);
    for (let t = 0; t < n; t++) {
      const ang = (TWO_PI * t) / 12.0;
      const off = t * 4;
      cached[off] = 1.0;
      cached[off + 1] = t / 12.0;
      cached[off + 2] = Math.sin(ang);
      cached[off + 3] = Math.cos(ang);
    }
    if (_CAL_CACHE.size >= _CAL_CACHE_MAX) {
      _CAL_CACHE.delete(_CAL_CACHE.keys().next().value);
    }
    _CAL_CACHE.set(n, cached);
    return cached;
  }

  /* ---------- Numerically Stable O(1)-Profile Exact Gaussian MLE ---------- */
  function evaluateForecast(intercept, trainSize = 72, opts = null) {
    const computeDiagnostics = !opts || opts.diagnostics !== false;
    const nTotal = intercept.length;
    if (!(trainSize >= 24 && trainSize <= nTotal - 12)) {
      throw new Error('Need at least 24 training and 12 test observations');
    }

    const X = calendarFeaturesFlat(nTotal);
    const nTr = trainSize;

    // Step 1: Initial OLS fit on training slice (centered around yMean) to pre-residualize
    // r_t = y_t - X_t * beta_ols. This makes ||r|| = O(sqrt(n)*sigma) invariant to A0, trend,
    // and seasonality, eliminating catastrophic float64 cancellation in yty - delta^T v!
    let yMean = 0;
    let allFinite = true;
    for (let t = 0; t < nTotal; t++) {
      if (!Number.isFinite(intercept[t])) allFinite = false;
      if (t < nTr) yMean += intercept[t];
    }
    yMean /= nTr;

    const A0 = new Float64Array(16);
    const A1 = new Float64Array(16);
    const A2 = new Float64Array(16);
    const olsRhs = new Float64Array(4);

    for (let t = 0; t < nTr; t++) {
      const yc = intercept[t] - yMean;
      const off = t * 4;
      const x0 = X[off], x1 = X[off + 1], x2 = X[off + 2], x3 = X[off + 3];
      olsRhs[0] += x0 * yc; olsRhs[1] += x1 * yc; olsRhs[2] += x2 * yc; olsRhs[3] += x3 * yc;
      A0[0] += x0 * x0; A0[1] += x0 * x1; A0[2] += x0 * x2; A0[3] += x0 * x3;
      A0[5] += x1 * x1; A0[6] += x1 * x2; A0[7] += x1 * x3;
      A0[10] += x2 * x2; A0[11] += x2 * x3;
      A0[15] += x3 * x3;

      if (t >= 1 && t <= nTr - 2) {
        A2[0] += x0 * x0; A2[1] += x0 * x1; A2[2] += x0 * x2; A2[3] += x0 * x3;
        A2[5] += x1 * x1; A2[6] += x1 * x2; A2[7] += x1 * x3;
        A2[10] += x2 * x2; A2[11] += x2 * x3;
        A2[15] += x3 * x3;
      }

      if (t >= 1) {
        const pOff = (t - 1) * 4;
        const p0 = X[pOff], p1 = X[pOff + 1], p2 = X[pOff + 2], p3 = X[pOff + 3];
        A1[0] -= 2.0 * x0 * p0;
        A1[1] -= x0 * p1 + p0 * x1;
        A1[2] -= x0 * p2 + p0 * x2;
        A1[3] -= x0 * p3 + p0 * x3;
        A1[5] -= 2.0 * x1 * p1;
        A1[6] -= x1 * p2 + p1 * x2;
        A1[7] -= x1 * p3 + p1 * x3;
        A1[10] -= 2.0 * x2 * p2;
        A1[11] -= x2 * p3 + p2 * x3;
        A1[15] -= 2.0 * x3 * p3;
      }
    }

    const symPairs = [[1, 4], [2, 8], [3, 12], [6, 9], [7, 13], [11, 14]];
    for (let k = 0; k < symPairs.length; k++) {
      const u = symPairs[k][0], l = symPairs[k][1];
      A0[l] = A0[u]; A1[l] = A1[u]; A2[l] = A2[u];
    }

    // Solve A0 * beta_ols_c = olsRhs
    for (let r = 0; r < 4; r++) {
      const aRow = r * 4, mRow = r * 5;
      _M4[mRow] = A0[aRow]; _M4[mRow + 1] = A0[aRow + 1];
      _M4[mRow + 2] = A0[aRow + 2]; _M4[mRow + 3] = A0[aRow + 3];
      _M4[mRow + 4] = olsRhs[r];
    }
    const betaOls = new Float64Array(4);
    let olsOk = allFinite && solve4x4InPlace(_M4, betaOls);
    if (olsOk) betaOls[0] += yMean;

    // Step 2: Accumulate quadratic sufficient statistics on OLS residuals r_t = y_t - X_t * beta_ols
    const rTr = new Float64Array(nTr);
    const b0 = new Float64Array(4);
    const b1 = new Float64Array(4);
    const b2 = new Float64Array(4);
    let c0 = 0, c1 = 0, c2 = 0;

    if (olsOk) {
      for (let t = 0; t < nTr; t++) {
        const off = t * 4;
        const x0 = X[off], x1 = X[off + 1], x2 = X[off + 2], x3 = X[off + 3];
        const rt = intercept[t] - (x0 * betaOls[0] + x1 * betaOls[1] + x2 * betaOls[2] + x3 * betaOls[3]);
        rTr[t] = rt;
        c0 += rt * rt;
        b0[0] += x0 * rt; b0[1] += x1 * rt; b0[2] += x2 * rt; b0[3] += x3 * rt;
        if (t >= 1 && t <= nTr - 2) {
          c2 += rt * rt;
          b2[0] += x0 * rt; b2[1] += x1 * rt; b2[2] += x2 * rt; b2[3] += x3 * rt;
        }
        if (t >= 1) {
          const rp = rTr[t - 1];
          const pOff = (t - 1) * 4;
          const p0 = X[pOff], p1 = X[pOff + 1], p2 = X[pOff + 2], p3 = X[pOff + 3];
          c1 -= 2.0 * rt * rp;
          b1[0] -= x0 * rp + p0 * rt;
          b1[1] -= x1 * rp + p1 * rt;
          b1[2] -= x2 * rp + p2 * rt;
          b1[3] -= x3 * rp + p3 * rt;
        }
      }
    }

    const llfConst = -0.5 * nTr * (LOG_TWO_PI + 1.0);
    let lastSolveOk = false;

    function evalProfileLlf(phi) {
      const phi2 = phi * phi;
      for (let r = 0; r < 4; r++) {
        const aRow = r * 4, mRow = r * 5;
        _M4[mRow] = A0[aRow] + phi * A1[aRow] + phi2 * A2[aRow];
        _M4[mRow + 1] = A0[aRow + 1] + phi * A1[aRow + 1] + phi2 * A2[aRow + 1];
        _M4[mRow + 2] = A0[aRow + 2] + phi * A1[aRow + 2] + phi2 * A2[aRow + 2];
        _M4[mRow + 3] = A0[aRow + 3] + phi * A1[aRow + 3] + phi2 * A2[aRow + 3];
        _M4[mRow + 4] = b0[r] + phi * b1[r] + phi2 * b2[r];
      }
      lastSolveOk = solve4x4InPlace(_M4, _DELTA4);
      if (!lastSolveOk) {
        for (let r = 0; r < 4; r++) {
          const aRow = r * 4, mRow = r * 5;
          _M4[mRow] = A0[aRow] + phi * A1[aRow] + phi2 * A2[aRow];
          _M4[mRow + 1] = A0[aRow + 1] + phi * A1[aRow + 1] + phi2 * A2[aRow + 1];
          _M4[mRow + 2] = A0[aRow + 2] + phi * A1[aRow + 2] + phi2 * A2[aRow + 2];
          _M4[mRow + 3] = A0[aRow + 3] + phi * A1[aRow + 3] + phi2 * A2[aRow + 3];
          _M4[mRow + r] += 1e-10;
          _M4[mRow + 4] = b0[r] + phi * b1[r] + phi2 * b2[r];
        }
        lastSolveOk = solve4x4InPlace(_M4, _DELTA4);
        if (!lastSolveOk) {
          _DELTA4[0] = _DELTA4[1] = _DELTA4[2] = _DELTA4[3] = NaN;
          return -1e30;
        }
      }
      const v0 = b0[0] + phi * b1[0] + phi2 * b2[0];
      const v1 = b0[1] + phi * b1[1] + phi2 * b2[1];
      const v2 = b0[2] + phi * b1[2] + phi2 * b2[2];
      const v3 = b0[3] + phi * b1[3] + phi2 * b2[3];
      const rtr = c0 + phi * c1 + phi2 * c2;
      const sse = Math.max(rtr - (_DELTA4[0] * v0 + _DELTA4[1] * v1 + _DELTA4[2] * v2 + _DELTA4[3] * v3), 1e-24 * nTr);
      const sigma2 = sse / nTr;
      return llfConst - 0.5 * nTr * Math.log(sigma2) + 0.5 * Math.log(1.0 - phi2);
    }

    let fallbackUsed = !olsOk;
    let opt = { x: 0, converged: false };
    let phi = 0;
    let beta0 = NaN, beta1 = NaN, beta2 = NaN, beta3 = NaN;

    if (!fallbackUsed) {
      let bestPhi = 0, bestLlf = -Infinity;
      for (let i = 0; i <= 18; i++) {
        const p = -0.9 + 0.1 * i;
        const val = evalProfileLlf(p);
        if (val > bestLlf) { bestLlf = val; bestPhi = p; }
      }
      const lo = Math.max(-0.998, bestPhi - 0.14);
      const hi = Math.min(0.998, bestPhi + 0.14);
      opt = minimizeScalarBounded((p) => -evalProfileLlf(p), lo, hi, 1e-10, 80);
      phi = opt.x;
      evalProfileLlf(phi);
      if (!lastSolveOk) {
        fallbackUsed = true;
      } else {
        beta0 = betaOls[0] + _DELTA4[0];
        beta1 = betaOls[1] + _DELTA4[1];
        beta2 = betaOls[2] + _DELTA4[2];
        beta3 = betaOls[3] + _DELTA4[3];
      }
    }

    // Step 3: Exact residual pass for sigma2, consistent llf/aic, and one-step test forecasts
    const allErrors = new Float64Array(nTotal);
    const trainInnovations = computeDiagnostics ? new Float64Array(nTr) : null;
    const w0 = Math.sqrt(Math.max(1e-12, 1.0 - phi * phi));
    let exactSse = 0;
    if (!fallbackUsed) {
      for (let t = 0; t < nTotal; t++) {
        const off = t * 4;
        const mu = X[off] * beta0 + X[off + 1] * beta1 + X[off + 2] * beta2 + X[off + 3] * beta3;
        const err = intercept[t] - mu;
        allErrors[t] = err;
        if (t < nTr) {
          const innov = t === 0 ? err : err - phi * allErrors[t - 1];
          const wErr = t === 0 ? w0 * err : innov;
          exactSse += wErr * wErr;
          if (trainInnovations) trainInnovations[t] = innov;
        }
      }
    }

    const sigma2 = fallbackUsed ? NaN : Math.max(exactSse / nTr, 1e-24);
    const se = fallbackUsed ? NaN : Math.sqrt(sigma2);
    const llf = fallbackUsed ? NaN : (llfConst - 0.5 * nTr * Math.log(sigma2) + 0.5 * Math.log(Math.max(1e-12, 1.0 - phi * phi)));
    const aic = fallbackUsed ? NaN : (-2.0 * llf + 12.0);

    const testSize = nTotal - trainSize;
    const actual = new Array(testSize);
    const baseline = new Array(testSize);
    const predicted = new Array(testSize);
    const lower = new Array(testSize);
    const upper = new Array(testSize);
    let covered = 0;

    for (let k = 0; k < testSize; k++) {
      const t = trainSize + k;
      actual[k] = intercept[t];
      baseline[k] = intercept[t - 12];
      if (!fallbackUsed) {
        const off = t * 4;
        const mu = X[off] * beta0 + X[off + 1] * beta1 + X[off + 2] * beta2 + X[off + 3] * beta3;
        const pred = mu + phi * allErrors[t - 1];
        if (!Number.isFinite(pred)) fallbackUsed = true;
        predicted[k] = pred;
        const lo95 = pred - Z_95 * se;
        const hi95 = pred + Z_95 * se;
        lower[k] = lo95;
        upper[k] = hi95;
        if (actual[k] >= lo95 && actual[k] <= hi95) covered++;
      }
    }

    if (fallbackUsed) {
      covered = 0;
      for (let k = 0; k < testSize; k++) {
        predicted[k] = baseline[k];
        lower[k] = baseline[k];
        upper[k] = baseline[k];
        if (actual[k] >= lower[k] && actual[k] <= upper[k]) covered++;
      }
    }

    const residuals = computeDiagnostics && !fallbackUsed ? Array.from(trainInnovations.subarray(12)) : [];
    const lb = computeDiagnostics && !fallbackUsed ? ljungBox(residuals, 12) : { stat: NaN, pvalue: NaN };
    const jb = computeDiagnostics && !fallbackUsed ? jarqueBera(residuals) : { stat: NaN, pvalue: NaN };

    const diagnostics = {
      train_size: trainSize,
      test_size: testSize,
      sarimax_order: [1, 0, 0],
      seasonal_order: [0, 0, 0, 12],
      exog: ['time_in_years', 'annual_sine', 'annual_cosine'],
      converged: !fallbackUsed && opt.converged,
      fallback_used: fallbackUsed,
      llf,
      aic,
      params: {
        intercept_state: fallbackUsed ? NaN : beta0 * (1 - phi),
        beta_const: beta0,
        beta_time_years: beta1,
        beta_sin: beta2,
        beta_cos: beta3,
        ar_L1: phi,
        sigma2,
        sigma: se,
      },
      ljung_box_lag12_stat: lb.stat,
      ljung_box_lag12_pvalue: lb.pvalue,
      jarque_bera_stat: jb.stat,
      jarque_bera_pvalue: jb.pvalue,
      test_95pct_interval_coverage: covered / testSize,
      sarimax: errorMetrics(actual, predicted),
      seasonal_naive: errorMetrics(actual, baseline),
    };

    return {
      actual,
      predicted,
      baseline,
      oracle: actual,
      lower,
      upper,
      train_residuals: residuals,
      diagnostics,
    };
  }

  const CournotMath = {
    Z_95,
    createRng,
    getStandardNormals,
    minimizeScalarBounded,
    chi2Survival,
    mean,
    sampleSd,
    errorMetrics,
    ljungBox,
    jarqueBera,
    evaluateForecast,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CournotMath;
  } else {
    global.CournotMath = CournotMath;
  }
})(typeof window !== 'undefined' ? window : globalThis);
