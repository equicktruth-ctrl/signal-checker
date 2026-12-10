/* Indicator math. Mirrors /workspace/forex-backtest/backtest.py exactly (pandas semantics):
   - Stochastic 14,3,3: raw %K = 100*(close-LL14)/(HH14-LL14) (50 when range is 0 or during warm-up), %K = SMA3(raw), %D = SMA3(%K)
   - RSI(n): Wilder smoothing, ewm(alpha=1/n, adjust=False), seeded from the first bar
   - Bollinger(20,2): SMA20 +/- 2 * population std (ddof=0)                                  */
(function (root) {
  'use strict';
  var NaNv = NaN;

  function rollingMean(a, n) {
    var out = new Array(a.length).fill(NaNv), s = 0;
    for (var i = 0; i < a.length; i++) {
      s += a[i];
      if (i >= n) s -= a[i - n];
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  }
  function rollingStd(a, n) { // population std (ddof=0), two-pass for accuracy
    var out = new Array(a.length).fill(NaNv);
    for (var i = n - 1; i < a.length; i++) {
      var m = 0, j;
      for (j = i - n + 1; j <= i; j++) m += a[j];
      m /= n;
      var v = 0;
      for (j = i - n + 1; j <= i; j++) v += (a[j] - m) * (a[j] - m);
      out[i] = Math.sqrt(v / n);
    }
    return out;
  }
  function stochastic(h, l, c, kp, ks, ds) {
    kp = kp || 14; ks = ks || 3; ds = ds || 3;
    var raw = new Array(c.length);
    for (var i = 0; i < c.length; i++) {
      if (i < kp - 1) { raw[i] = 50; continue; }
      var hh = -Infinity, ll = Infinity;
      for (var j = i - kp + 1; j <= i; j++) { if (h[j] > hh) hh = h[j]; if (l[j] < ll) ll = l[j]; }
      raw[i] = hh > ll ? 100 * (c[i] - ll) / (hh - ll) : 50;
    }
    var k = rollingMean(raw, ks);
    // %D = SMA of %K, skipping the NaN warm-up the way pandas does (needs ds valid values)
    var d = new Array(c.length).fill(NaNv);
    for (var t = 0; t < c.length; t++) {
      if (t - ds + 1 < 0) continue;
      var ok = true, s = 0;
      for (var q = t - ds + 1; q <= t; q++) { if (isNaN(k[q])) { ok = false; break; } s += k[q]; }
      if (ok) d[t] = s / ds;
    }
    return { k: k, d: d, raw: raw };
  }
  function rsi(c, n) {
    var a = 1 / n, up = 0, dn = 0, out = new Array(c.length);
    for (var i = 0; i < c.length; i++) {
      var d = i === 0 ? 0 : c[i] - c[i - 1];
      var u = d > 0 ? d : 0, w = d < 0 ? -d : 0;
      if (i === 0) { up = u; dn = w; } else { up = a * u + (1 - a) * up; dn = a * w + (1 - a) * dn; }
      var r = 100 - 100 / (1 + up / dn);
      if (dn === 0) r = 100;
      if (up === 0 && dn === 0) r = 50;
      out[i] = r;
    }
    return out;
  }
  function bollinger(c, n, mult) {
    n = n || 20; mult = mult || 2;
    var ma = rollingMean(c, n), sd = rollingStd(c, n);
    var up = ma.map(function (m, i) { return m + mult * sd[i]; });
    var lo = ma.map(function (m, i) { return m - mult * sd[i]; });
    return { mid: ma, upper: up, lower: lo };
  }

  // Per-bar signals, same definitions as backtest.py signals_1m (+1 = CALL, -1 = PUT, 0 = none)
  function signalsAll(o, h, l, c) {
    var st = stochastic(h, l, c, 14, 3, 3), k = st.k, d = st.d;
    var r14 = rsi(c, 14), bbd = bollinger(c, 20, 2);
    var n = c.length, S = {
      'Stochastic cross (14,3,3)': new Array(n).fill(0),
      'Stochastic zone <20 / >80': new Array(n).fill(0),
      'RSI(14) 30/70 reversal': new Array(n).fill(0),
      'Bollinger (20,2) touch-reverse': new Array(n).fill(0),
      'Combo: Stochastic + Bollinger': new Array(n).fill(0)
    };
    for (var i = 0; i < n; i++) {
      var k0 = k[i], d0 = d[i], k1 = i ? k[i - 1] : NaNv, d1 = i ? d[i - 1] : NaNv;
      var up = (k1 <= d1) && (k0 > d0), dn = (k1 >= d1) && (k0 < d0);
      S['Stochastic cross (14,3,3)'][i] = (up && k1 < 20) ? 1 : ((dn && k1 > 80) ? -1 : 0);
      var z = k0 < 20 ? 1 : (k0 > 80 ? -1 : 0);
      S['Stochastic zone <20 / >80'][i] = z;
      S['RSI(14) 30/70 reversal'][i] = r14[i] < 30 ? 1 : (r14[i] > 70 ? -1 : 0);
      var b = c[i] <= bbd.lower[i] ? 1 : (c[i] >= bbd.upper[i] ? -1 : 0);
      S['Bollinger (20,2) touch-reverse'][i] = b;
      S['Combo: Stochastic + Bollinger'][i] = (z === 1 && b === 1) ? 1 : ((z === -1 && b === -1) ? -1 : 0);
    }
    return { signals: S, k: k, d: d, rsi14: r14, bb: bbd };
  }

  // Turn the latest bar's readings into one lean. Votes: Bollinger, RSI(14), Stochastic zone (the three
  // fade/reversal rules that tested best). The Stochastic cross is reported but not counted.
  function decide(A) {
    var i = A.k.length - 1, S = A.signals;
    var v = {
      bb: S['Bollinger (20,2) touch-reverse'][i],
      rsi: S['RSI(14) 30/70 reversal'][i],
      st: S['Stochastic zone <20 / >80'][i]
    };
    var calls = (v.bb === 1) + (v.rsi === 1) + (v.st === 1);
    var puts = (v.bb === -1) + (v.rsi === -1) + (v.st === -1);
    var lean = 0, count = 0;
    if (calls > 0 && puts === 0) { lean = 1; count = calls; }
    else if (puts > 0 && calls === 0) { lean = -1; count = puts; }
    var rule = null;
    if (lean) {
      if (v.st === lean && v.bb === lean) rule = 'combo';
      else if (v.bb === lean) rule = 'bb';
      else if (v.rsi === lean) rule = 'rsi';
      else rule = 'stoch';
    }
    return {
      i: i, votes: v, lean: lean, count: count, conflict: calls > 0 && puts > 0,
      strength: count === 3 ? 'Strong' : count === 2 ? 'Medium' : count === 1 ? 'Weak' : 'None',
      rule: rule, cross: S['Stochastic cross (14,3,3)'][i],
      k: A.k[i], d: A.d[i], rsi: A.rsi14[i],
      close: null, upper: A.bb.upper[i], lower: A.bb.lower[i], mid: A.bb.mid[i]
    };
  }

  var api = { rollingMean: rollingMean, stochastic: stochastic, rsi: rsi, bollinger: bollinger, signalsAll: signalsAll, decide: decide };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Ind = api;
})(typeof window !== 'undefined' ? window : globalThis);

