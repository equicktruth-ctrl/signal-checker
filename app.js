(function () {
'use strict';
var PAIRS = ['AUD/CAD','AUD/CHF','AUD/JPY','AUD/USD','CAD/CHF','CAD/JPY','CHF/JPY','EUR/CHF','EUR/GBP','EUR/JPY','EUR/USD','GBP/AUD','GBP/CAD','GBP/CHF','GBP/JPY','GBP/USD','USD/CAD','USD/CHF','USD/JPY'];
var DEMO_PAIRS = ['EUR/USD', 'USD/JPY'];
var EXPIRIES = [{s:15,l:'15s'},{s:30,l:'30s'},{s:60,l:'1m'},{s:120,l:'2m'},{s:180,l:'3m'},{s:300,l:'5m'}];
var RULE_LABEL = {combo:'Stochastic + Bollinger', bb:'Bollinger touch', rsi:'RSI 30/70', stoch:'Stochastic <20 / >80', cross:'Stochastic 14,3,3 cross'};
var BT = window.BACKTEST, Ind = window.Ind;

function $(s) { return document.querySelector(s); }
function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
var store = {
  get: function (k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
var settings = Object.assign({key:'demo', pair:'EUR/USD', expiry:120, payout:85, hideSignal:false}, store.get('sc_settings', {}));
var trades = store.get('sc_trades', []);
function saveSettings() { store.set('sc_settings', settings); }
function saveTrades() { store.set('sc_trades', trades); }

var tab = 'check', revealed = false, editingId = null, settingsOpen = false, lastError = '';
var cache = {}; // pair -> {ts, bars}
var scan = {running:false, stop:false, rows:{}, done:0, total:0, note:''};

/* ---------- formatting / math ---------- */
function dec(pair) { return /JPY$/.test(pair) ? 3 : 5; }
function fp(pair, x) { return (x === null || x === undefined || isNaN(x)) ? '-' : Number(x).toFixed(dec(pair)); }
function pct(x, d) { return (x * 100).toFixed(d === undefined ? 1 : d) + '%'; }
function be(payoutPct) { return 1 / (1 + payoutPct / 100); }
function wilson(w, n) {
  if (!n) return null;
  var z = 1.96, p = w / n, den = 1 + z * z / n, c = (p + z * z / (2 * n)) / den;
  var h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}
function dirName(x) { return x === 1 ? 'CALL' : x === -1 ? 'PUT' : 'none'; }
function dirCls(x) { return x === 1 ? 'call' : x === -1 ? 'put' : ''; }
function expLabel(s) { for (var i = 0; i < EXPIRIES.length; i++) if (EXPIRIES[i].s === s) return EXPIRIES[i].l; return s + 's'; }
function clock(ms) { return new Date(ms).toLocaleTimeString([], {hour:'numeric', minute:'2-digit', second:'2-digit'}); }
function toast(msg, ms) {
  var t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, ms || 4500);
}

/* ---------- Twelve Data (free key) with a client-side rate limiter ---------- */
var calls = [];
async function acquire(prio) {
  var cap = prio === 'hi' ? 7 : 5; // free plan = 8 credits/min; scan leaves headroom for trade prices
  for (;;) {
    var now = Date.now();
    while (calls.length && now - calls[0] > 60000) calls.shift();
    if (calls.length < cap) { calls.push(now); return; }
    await sleep(1000);
  }
}
function bumpCredits() {
  var day = new Date().toISOString().slice(0, 10), c = store.get('sc_credits', {day:day, n:0});
  if (c.day !== day) c = {day:day, n:0};
  c.n++; store.set('sc_credits', c);
}
function creditsToday() { var c = store.get('sc_credits', null); return c && c.day === new Date().toISOString().slice(0, 10) ? c.n : 0; }
async function td(path, params, prio) {
  if (settings.key === 'demo' && params.symbol && DEMO_PAIRS.indexOf(params.symbol) < 0) {
    throw new Error('Demo key only covers EUR/USD and USD/JPY. Add your free key in settings (gear) for ' + params.symbol + '.');
  }
  await acquire(prio || 'hi'); bumpCredits();
  var q = new URLSearchParams(Object.assign({apikey: settings.key || 'demo'}, params));
  var res, j;
  try { res = await fetch('https://api.twelvedata.com/' + path + '?' + q.toString()); j = await res.json(); }
  catch (e) { throw new Error('No connection to the price feed.'); }
  if (j && j.status === 'error') {
    if (j.code === 429) throw new Error('Price feed rate limit hit (free plan: 8 requests/min). Wait a minute.');
    if (j.code === 401) throw new Error('Price feed rejected the key. Check it in settings.');
    throw new Error(j.message || 'Price feed error.');
  }
  return j;
}
async function fetchBars(pair, prio) {
  var j = await td('time_series', {symbol: pair, interval: '1min', outputsize: '200', timezone: 'UTC', order: 'DESC'}, prio);
  if (!j.values || j.values.length < 40) throw new Error('Not enough price history for ' + pair + '.');
  var bars = j.values.map(function (v) {
    return {t: Date.parse(v.datetime.replace(' ', 'T') + 'Z'), o: +v.open, h: +v.high, l: +v.low, c: +v.close};
  }).reverse();
  cache[pair] = {ts: Date.now(), bars: bars};
  return bars;
}
async function fetchPrice(pair, prio) {
  var j = await td('price', {symbol: pair}, prio || 'hi');
  var p = +j.price; if (!isFinite(p)) throw new Error('No price returned.');
  return p;
}
function analyze(pair) {
  var e = cache[pair]; if (!e) return null;
  var b = e.bars, o = [], h = [], l = [], c = [];
  for (var i = 0; i < b.length; i++) { o.push(b[i].o); h.push(b[i].h); l.push(b[i].l); c.push(b[i].c); }
  var A = Ind.signalsAll(o, h, l, c), d = Ind.decide(A);
  d.close = c[c.length - 1]; d.lastT = b[b.length - 1].t; d.fetched = e.ts;
  return d;
}
function feedState(d) { // how fresh is the newest bar
  if (!d) return {cls:'', txt:'not loaded'};
  var ageMin = (Date.now() - d.lastT) / 60000;
  if (ageMin < 2.2) return {cls:'ok', txt:'live'};
  if (ageMin < 10) return {cls:'old', txt:'delayed ' + Math.round(ageMin) + 'm'};
  return {cls:'bad', txt:'stale ' + (ageMin < 90 ? Math.round(ageMin) + 'm' : 'market closed?')};
}

/* ---------- Check tab ---------- */
function renderCheck() {
  var opts = PAIRS.map(function (p) { return '<option' + (p === settings.pair ? ' selected' : '') + '>' + p + '</option>'; }).join('');
  var chips = EXPIRIES.map(function (e) { return '<button class="chip' + (e.s === settings.expiry ? ' on' : '') + '" data-exp="' + e.s + '">' + e.l + '</button>'; }).join('');
  $('#view').innerHTML =
    '<div class="card"><select id="pair" aria-label="Pair">' + opts + '</select><div class="chips">' + chips + '</div></div>' +
    '<div id="quote"></div><div id="sigbox"></div>' +
    '<div class="card"><h3>My hunch</h3><div class="row2"><button class="btn call" data-act="hunch" data-dir="1">CALL &#9650;</button><button class="btn put" data-act="hunch" data-dir="-1">PUT &#9660;</button></div>' +
    '<div class="small" style="margin-top:8px">Tap at the moment you place the trade in Quotex. It starts the timer and records the price. When time is up the app checks the price and scores your hunch and the signal.</div></div>' +
    '<div id="active"></div>';
  activeKey = null; renderSig(); renderActive();
}
function btRule(d, exp) {
  var rule = d && d.rule ? d.rule : 'bb';
  var r = BT.rules[rule].byExpiry[exp];
  return {rule: rule, stat: r};
}
function renderSig() {
  if (tab !== 'check') return;
  var pair = settings.pair, d = analyze(pair), el = $('#sigbox'), qe = $('#quote');
  if (!el) return;
  if (lastError && !d) { qe.innerHTML = ''; el.innerHTML = '<div class="card"><b>Couldn\'t load prices.</b><div class="small" style="margin:6px 0 10px">' + esc(lastError) + '</div><button class="btn acc" data-act="refresh">Try again</button></div>'; return; }
  if (!d) { qe.innerHTML = ''; el.innerHTML = '<div class="card mut">Loading ' + pair + '&hellip;</div>'; return; }
  var fs = feedState(d);
  qe.innerHTML = '<div class="price"><b>' + fp(pair, d.close) + '</b><span>' + esc(pair) + ' &middot; bar ' + clock(d.lastT) + ' &middot; ' + fs.txt + '<br><a href="#" data-act="refresh">Refresh</a></span></div>' + (lastError ? '<div class="small" style="color:var(--warn);margin-bottom:8px">' + esc(lastError) + '</div>' : '');
  if (settings.hideSignal && !revealed) {
    el.innerHTML = '<div class="card lean none"><div class="big">Signal hidden</div><div class="sub">Tap your hunch below to reveal it.</div></div>'; return;
  }
  var cls = d.lean === 1 ? 'call' : d.lean === -1 ? 'put' : 'none';
  var big = d.lean ? dirName(d.lean) : (d.conflict ? 'NO CLEAR SIGNAL' : 'NO CLEAR SIGNAL');
  var sub = d.lean ? d.strength + ' &middot; ' + d.count + ' of 3 indicators agree' : (d.conflict ? 'Indicators disagree' : 'Nothing is stretched right now');
  var v = d.votes;
  function vote(x) { return '<span class="vote ' + dirCls(x) + '">' + (x ? dirName(x) : '-') + '</span>'; }
  var bbPos = d.upper > d.lower ? (d.close - d.lower) / (d.upper - d.lower) : 0.5;
  var ind =
    '<div class="ind"><div><div class="n">Stochastic 14,3,3</div><div class="v">%K ' + d.k.toFixed(1) + ' &middot; %D ' + d.d.toFixed(1) + '</div></div>' + vote(v.st) + '</div>' +
    '<div class="ind"><div><div class="n">RSI 14</div><div class="v">' + d.rsi.toFixed(1) + '</div></div>' + vote(v.rsi) + '</div>' +
    '<div class="ind"><div><div class="n">Bollinger 20,2</div><div class="v">' + (bbPos <= 0 ? 'below lower band' : bbPos >= 1 ? 'above upper band' : 'inside bands, ' + Math.round(bbPos * 100) + '% of the way up') + '</div></div>' + vote(v.bb) + '</div>' +
    '<div class="ind"><div><div class="n">Your Stochastic cross</div><div class="v">cross out of &lt;20 / &gt;80 on this bar &middot; not counted above</div></div>' + vote(d.cross) + '</div>';
  var exp = settings.expiry, b = btRule(d, exp), r = b.stat;
  var lo = 0.46, hi = 0.56;
  function pos(x) { return Math.max(0, Math.min(100, (x - lo) / (hi - lo) * 100)); }
  var be90 = be(90), be85 = be(85);
  var below = r.wr < be90;
  var nm = d.lean ? RULE_LABEL[b.rule] : 'Bollinger touch (best rule tested)';
  var bt = '<div class="card bt"><h3>Backtest &middot; ' + expLabel(exp) + ' expiry</h3>' +
    '<div><b>' + nm + '</b> won <b>' + pct(r.wr) + '</b> of trades (' + r.n.toLocaleString() + ' trades it had not been tuned on, 19 pairs).</div>' +
    '<div class="track">' +
      '<div class="pin" style="left:' + pos(r.wr) + '%;background:var(--acc)"><i>win ' + (r.wr * 100).toFixed(1) + '</i></div>' +
      '<div class="pin top" style="left:' + pos(be90) + '%;background:var(--warn)"><i>' + (be90 * 100).toFixed(1) + '</i></div>' +
      '<div class="pin top" style="left:' + pos(be85) + '%;background:var(--warn)"><i>' + (be85 * 100).toFixed(1) + '</i></div>' +
    '</div>' +
    '<div class="small">Yellow = break-even: ' + pct(be90) + ' at a 90% payout, ' + pct(be85) + ' at 85%. ' + (below ? 'This rule sat below both lines.' : 'This rule cleared the lines.') + (exp <= 30 ? ' 15s/30s use the same 1-minute indicators.' : '') + '</div></div>';
  el.innerHTML = '<div class="card lean ' + cls + '"><div class="big">' + big + '</div><div class="sub">' + sub + '</div></div>' +
    '<div class="card">' + ind + '</div>' + bt;
}
async function loadPair(pair, force) {
  var e = cache[pair];
  if (!force && e && Date.now() - e.ts < 20000) { renderSig(); updateFeed(); return; }
  try { lastError = ''; await fetchBars(pair, 'hi'); }
  catch (err) { lastError = err.message; }
  if (pair === settings.pair) { renderSig(); updateFeed(); }
}
function updateFeed() {
  var d = analyze(settings.pair), fs = feedState(d), f = $('#feed');
  f.className = 'feed ' + fs.cls; $('#feedtxt').textContent = fs.txt;
}

/* ---------- Trades: hunch log ---------- */
function resultOf(dir, entry, exit, pair) {
  if (!dir) return null;
  var k = Math.pow(10, dec(pair)), e = Math.round(entry * k), x = Math.round(exit * k);
  if (e === x) return 'tie';
  return ((x > e) === (dir === 1)) ? 'win' : 'loss';
}
function invert(r) { return r === 'win' ? 'loss' : r === 'loss' ? 'win' : r; }
async function logHunch(dir) {
  var pair = settings.pair, d = analyze(pair);
  var t = {id: Date.now() + '' + Math.floor(Math.random() * 1000), pair: pair, exp: settings.expiry, start: Date.now(), hunch: dir,
    sig: d ? {lean: d.lean, count: d.count, strength: d.strength, rule: d.rule, k: +d.k.toFixed(1), rsi: +d.rsi.toFixed(1), stale: feedState(d).cls !== 'ok'} : null,
    entry: null, state: 'pending'};
  trades.unshift(t); saveTrades(); revealed = true; renderSig(); renderActive();
  toast('Logged ' + dirName(dir) + ' hunch on ' + pair + ' for ' + expLabel(t.exp) + '. Timer started.');
  try { t.entry = await fetchPrice(pair, 'hi'); t.entryTs = Date.now(); }
  catch (e) { if (d) { t.entry = d.close; t.entryApprox = true; } }
  saveTrades(); renderActive();
}
function dueTrades() { var now = Date.now(); return trades.filter(function (t) { return t.state === 'pending' && now >= t.start + t.exp * 1000; }); }
var resolving = {};
async function resolveTrade(t) {
  if (resolving[t.id] || t.entry == null || (t.retryAt && Date.now() < t.retryAt)) return;
  resolving[t.id] = true;
  try {
    var end = t.start + t.exp * 1000, exit, approx = false;
    if (Date.now() - end <= 20000) exit = await fetchPrice(t.pair, 'hi');
    else {
      var bars = await fetchBars(t.pair, 'hi'), bar = null;
      for (var i = 0; i < bars.length; i++) if (bars[i].t <= end && end < bars[i].t + 60000) bar = bars[i];
      if (!bar) throw new Error('no bar for expiry time');
      exit = bar.o + (bar.c - bar.o) * ((end - bar.t) / 60000); approx = true;
    }
    t.exit = exit; t.exitApprox = approx || !!t.entryApprox;
    t.hunchRes = resultOf(t.hunch, t.entry, exit, t.pair);
    t.sigRes = t.sig && t.sig.lean ? resultOf(t.sig.lean, t.entry, exit, t.pair) : null;
    t.state = 'done'; saveTrades();
    toast(t.pair + ' ' + expLabel(t.exp) + ': your hunch ' + t.hunchRes + (t.sigRes ? ', signal ' + t.sigRes : ', no signal'), 7000);
  } catch (e) { t.retryAt = Date.now() + 12000; t.err = e.message; }
  delete resolving[t.id];
  if (tab === 'check') renderActive(); else if (tab === 'scores') renderScores();
}
function setManual(id, res) {
  var t = trades.filter(function (x) { return x.id === id; })[0]; if (!t) return;
  t.hunchRes = res; t.manual = true; t.state = 'done';
  var l = t.sig && t.sig.lean ? t.sig.lean : 0;
  t.sigRes = l ? (l === t.hunch ? res : invert(res)) : null;
  editingId = null; saveTrades(); render();
}
var activeKey = null;
function renderActive() {
  var el = $('#active'); if (!el) return;
  var p = trades.filter(function (t) { return t.state === 'pending'; });
  var now = Date.now();
  function over(t) { return now >= t.start + t.exp * 1000; }
  function late(t) { return over(t) && now - t.start - t.exp * 1000 > 90000; }
  function timerText(t) {
    var left = Math.round((t.start + t.exp * 1000 - now) / 1000);
    return left > 0 ? Math.floor(left / 60) + ':' + ('0' + (left % 60)).slice(-2) : (t.err && t.entry != null ? 'retrying...' : 'checking price...');
  }
  var key = p.map(function (t) { return t.id + (over(t) ? 'o' : 'r') + (t.entry == null ? 'n' : 'e') + (late(t) ? 'm' : '') + (t.err ? 'x' : ''); }).join('|');
  if (!p.length) { el.innerHTML = ''; activeKey = null; return; }
  if (key === activeKey && el.firstChild) { p.forEach(function (t) { var s = el.querySelector('[data-tm="' + t.id + '"]'); if (s) s.textContent = timerText(t); }); return; }
  activeKey = key;
  el.innerHTML = '<div class="card"><h3>Running</h3>' + p.map(function (t) {
    var s = t.sig && t.sig.lean ? 'signal ' + dirName(t.sig.lean) : 'no signal';
    var manual = (late(t) || (over(t) && t.entry == null)) ? manualRow(t) : '';
    return '<div class="trade"><div class="h"><span>' + esc(t.pair) + ' &middot; ' + expLabel(t.exp) + '</span><span data-tm="' + t.id + '">' + timerText(t) + '</span></div><div class="small">hunch ' + dirName(t.hunch) + ' &middot; ' + s + ' &middot; entry ' + (t.entry != null ? fp(t.pair, t.entry) : '...') + '</div>' + manual + '</div>';
  }).join('') + '</div>';
}
function manualRow(t) {
  return '<div class="small" style="margin:6px 0">Can\'t read the price. What did Quotex show for your ' + dirName(t.hunch) + '?</div><div class="row2" style="grid-template-columns:1fr 1fr 1fr"><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="win">Won</button><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="loss">Lost</button><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="tie">Tie</button></div>';
}

/* ---------- Scores tab ---------- */
function stats() {
  var done = trades.filter(function (t) { return t.state === 'done'; });
  var H = {w:0, l:0, t:0}, S = {w:0, l:0, t:0}, same = {n:0, w:0, l:0}, diff = {n:0, hw:0, sw:0, t:0}, none = {n:0, w:0, l:0};
  done.forEach(function (t) {
    H[t.hunchRes === 'win' ? 'w' : t.hunchRes === 'loss' ? 'l' : 't']++;
    var lean = t.sig ? t.sig.lean : 0;
    if (lean) {
      S[t.sigRes === 'win' ? 'w' : t.sigRes === 'loss' ? 'l' : 't']++;
      if (lean === t.hunch) { same.n++; if (t.hunchRes === 'win') same.w++; else if (t.hunchRes === 'loss') same.l++; }
      else { diff.n++; if (t.hunchRes === 'win') diff.hw++; else if (t.hunchRes === 'loss') diff.sw++; else diff.t++; }
    } else { none.n++; if (t.hunchRes === 'win') none.w++; else if (t.hunchRes === 'loss') none.l++; }
  });
  return {done: done, H: H, S: S, same: same, diff: diff, none: none};
}
function rate(o) { var n = o.w + o.l; return n ? pct(o.w / n, 0) : '-'; }
function ci(o) { var n = o.w + o.l, w = wilson(o.w, n); return w ? 'n=' + n + ' &middot; likely ' + Math.round(w[0] * 100) + '-' + Math.round(w[1] * 100) + '%' : 'n=0'; }
function renderScores() {
  var s = stats(), bePct = be(settings.payout);
  var payouts = [80, 85, 90].map(function (p) { return '<button class="chip' + (p === settings.payout ? ' on' : '') + '" data-pay="' + p + '">' + p + '%</button>'; }).join('');
  var nH = s.H.w + s.H.l;
  var note = !s.done.length ? 'No finished trades yet. Go to Check, tap your hunch when you place a trade, and results will land here.' :
    (nH < 30 ? 'Only ' + nH + ' scored so far. Swings of 10-20 points are normal at this size, so treat the numbers as a rough read.' : '');
  var html = '<div class="card"><h3>Scoreboard</h3><div class="big3">' +
    '<div class="b"><b style="color:var(--call)">' + rate(s.H) + '</b><span>My hunch<br>' + s.H.w + 'W ' + s.H.l + 'L ' + s.H.t + 'T</span></div>' +
    '<div class="b"><b style="color:var(--acc)">' + rate(s.S) + '</b><span>Signal<br>' + s.S.w + 'W ' + s.S.l + 'L ' + s.S.t + 'T</span></div>' +
    '<div class="b"><b style="color:var(--warn)">' + pct(bePct) + '</b><span>Break-even<br>at ' + settings.payout + '% payout</span></div></div>' +
    '<div class="small" style="margin-top:10px">Payout on Quotex: </div><div class="chips">' + payouts + '</div>' +
    '<div class="small" style="margin-top:10px">Hunch ' + ci(s.H) + '<br>Signal ' + ci(s.S) + '<br>Ties are left out of the rates.' + (note ? '<br>' + note : '') + '</div></div>';
  if (s.done.length) {
    html += '<div class="card"><h3>Hunch vs signal</h3><table class="tbl"><tr><th></th><th>Trades</th><th>Result</th></tr>' +
      '<tr><td>Agreed (same side)</td><td>' + s.same.n + '</td><td>won ' + rate({w:s.same.w, l:s.same.l}) + '</td></tr>' +
      '<tr><td>Disagreed</td><td>' + s.diff.n + '</td><td>hunch right ' + s.diff.hw + ', signal right ' + s.diff.sw + (s.diff.t ? ', tie ' + s.diff.t : '') + '</td></tr>' +
      '<tr><td>Signal had no lean</td><td>' + s.none.n + '</td><td>hunch won ' + rate(s.none) + '</td></tr></table></div>';
  }
  if (s.done.length) {
    html += '<div class="card"><h3>History</h3>' + trades.filter(function (t) { return t.state === 'done'; }).map(function (t) {
      var sg = t.sig && t.sig.lean ? dirName(t.sig.lean) + ' (' + t.sig.strength + ')' : 'none';
      var chip = function (r) { return r ? '<span class="res ' + r + '">' + r.toUpperCase() + '</span>' : '<span class="res">-</span>'; };
      var edit = editingId === t.id ? '<div class="small" style="margin:6px 0">What did Quotex show for your ' + dirName(t.hunch) + '?</div><div class="row2" style="grid-template-columns:1fr 1fr 1fr 1fr"><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="win">Won</button><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="loss">Lost</button><button class="btn small" data-act="manual" data-id="' + t.id + '" data-res="tie">Tie</button><button class="btn small" data-act="del" data-id="' + t.id + '">Delete</button></div>' : '';
      return '<div class="trade"><div class="h"><span>' + esc(t.pair) + ' &middot; ' + expLabel(t.exp) + '</span><span class="small">' + new Date(t.start).toLocaleString([], {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'}) + '</span></div>' +
        '<div class="small">Hunch ' + dirName(t.hunch) + ' ' + chip(t.hunchRes) + ' &nbsp; Signal ' + esc(sg) + ' ' + (t.sig && t.sig.lean ? chip(t.sigRes) : '') + '</div>' +
        '<div class="small">' + fp(t.pair, t.entry) + ' &rarr; ' + fp(t.pair, t.exit) + (t.exitApprox ? ' (estimated)' : '') + (t.manual ? ' (set by you)' : '') + ' &nbsp; <a href="#" data-act="edit" data-id="' + t.id + '">' + (editingId === t.id ? 'close' : 'fix / delete') + '</a></div>' + edit + '</div>';
    }).join('') + '</div>' +
    '<div class="row2"><button class="btn" data-act="export">Save a copy</button><button class="btn" data-act="clear">Clear all</button></div>';
  }
  $('#view').innerHTML = html;
}

/* ---------- Scan tab ---------- */
function scanOrder(a, b) {
  var ra = scan.rows[a], rb = scan.rows[b];
  function score(r) { if (!r || !r.d) return -1; var d = r.d; return d.lean ? 10 + d.count : d.conflict ? 5 : Math.abs(d.k - 50) / 100; }
  return score(rb) - score(ra);
}
function renderScan() {
  var pairs = PAIRS.slice().sort(scanOrder);
  var rows = pairs.map(function (p) {
    var r = scan.rows[p];
    if (!r) return '<tr><td>' + p + '</td><td class="mut" colspan="3">' + (scan.running ? 'waiting' : '-') + '</td></tr>';
    if (r.err) return '<tr><td>' + p + '</td><td class="mut" colspan="3">' + esc(r.err) + '</td></tr>';
    var d = r.d, tag = d.lean === -1 ? '<span class="vote put">OVERBOUGHT</span>' : d.lean === 1 ? '<span class="vote call">OVERSOLD</span>' : d.conflict ? '<span class="vote">mixed</span>' : '<span class="vote">normal</span>';
    return '<tr class="tap" data-act="gopair" data-pair="' + p + '"><td><b>' + p + '</b></td><td>' + tag + '</td><td class="small">K ' + d.k.toFixed(0) + '<br>RSI ' + d.rsi.toFixed(0) + '</td><td class="small">' + (d.lean ? d.count + '/3 &middot; ' + (d.lean === 1 ? 'CALL' : 'PUT') : '') + '</td></tr>';
  }).join('');
  var demo = settings.key === 'demo';
  $('#view').innerHTML = '<div class="card"><h3>Scan all pairs</h3><div class="small" style="margin-bottom:10px">Lists pairs that are stretched right now. Overbought = price is high, signal leans PUT. Oversold = price is low, leans CALL. The free plan allows about 5 pairs per minute here, so a full scan takes about 4 minutes' + (demo ? '. With the demo key only EUR/USD and USD/JPY can be scanned' : '') + '.</div>' +
    '<button class="btn acc" data-act="' + (scan.running ? 'scanstop' : 'scanstart') + '">' + (scan.running ? 'Stop (' + scan.done + '/' + scan.total + ')' : 'Scan now') + '</button></div>' +
    '<div class="card"><table class="tbl"><tr><th>Pair</th><th>State</th><th>Reading</th><th>Lean</th></tr>' + rows + '</table><div class="small" style="margin-top:8px">Tap a pair to open it.</div></div>';
}
async function runScan() {
  if (scan.running) return;
  scan.running = true; scan.stop = false; scan.done = 0;
  var list = settings.key === 'demo' ? DEMO_PAIRS.slice() : PAIRS.slice();
  if (settings.key === 'demo') PAIRS.forEach(function (p) { if (list.indexOf(p) < 0) scan.rows[p] = {err: 'needs your key'}; });
  scan.total = list.length; renderScanIf();
  for (var i = 0; i < list.length && !scan.stop; i++) {
    var p = list[i];
    try { if (!cache[p] || Date.now() - cache[p].ts > 60000) await fetchBars(p, 'lo'); scan.rows[p] = {d: analyze(p)}; }
    catch (e) { scan.rows[p] = {err: e.message.slice(0, 60)}; if (/key|rate limit/i.test(e.message)) { if (/rate limit/i.test(e.message)) { await sleep(30000); i--; continue; } break; } }
    scan.done = i + 1; renderScanIf();
  }
  scan.running = false; renderScanIf();
}
function renderScanIf() { if (tab === 'scan') renderScan(); }

/* ---------- Settings ---------- */
function renderSettings() {
  var el = $('#settings'); el.hidden = !settingsOpen; if (!settingsOpen) return;
  var demo = settings.key === 'demo';
  el.innerHTML = '<div class="small" style="margin-bottom:8px">' + (demo ? '<b>Demo key active:</b> EUR/USD and USD/JPY only. For all 19 pairs, sign up free at <a href="https://twelvedata.com/register" target="_blank" rel="noopener">twelvedata.com/register</a> (Basic plan: 8 requests/min, 800/day, no card), copy your API key from the dashboard, and paste it here.' : 'Using your own Twelve Data key.') + '</div>' +
    '<input type="text" id="keyin" placeholder="Twelve Data API key" autocomplete="off" autocapitalize="off" value="' + (demo ? '' : esc(settings.key)) + '">' +
    '<div class="row2" style="margin-top:8px"><button class="btn" data-act="savekey">Save key</button><button class="btn" data-act="demokey">Use demo</button></div>' +
    '<label class="tog"><input type="checkbox" id="hidesig"' + (settings.hideSignal ? ' checked' : '') + '> Hide the signal until I tap my hunch</label>' +
    '<div class="small">Price requests used today on this phone: ' + creditsToday() + ' of 800. Your key and your log stay on this device.</div>';
}

/* ---------- Plumbing ---------- */
function render() {
  document.querySelectorAll('nav button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === tab); });
  if (tab === 'check') renderCheck(); else if (tab === 'scan') renderScan(); else renderScores();
  renderSettings(); updateFeed();
}
document.addEventListener('click', function (ev) {
  var el = ev.target.closest('[data-act],[data-tab],[data-exp],[data-pay]'); if (!el) return;
  var a = el.getAttribute('data-act');
  if (el.hasAttribute('data-tab')) { ev.preventDefault(); tab = el.getAttribute('data-tab'); render(); if (tab === 'check') loadPair(settings.pair); return; }
  if (el.hasAttribute('data-exp')) { settings.expiry = +el.getAttribute('data-exp'); saveSettings(); revealed = false; renderCheck(); return; }
  if (el.hasAttribute('data-pay')) { settings.payout = +el.getAttribute('data-pay'); saveSettings(); renderScores(); return; }
  if (a === 'settings') { settingsOpen = !settingsOpen; renderSettings(); }
  else if (a === 'refresh') { ev.preventDefault(); loadPair(settings.pair, true); }
  else if (a === 'hunch') { logHunch(+el.getAttribute('data-dir')); }
  else if (a === 'manual') { setManual(el.getAttribute('data-id'), el.getAttribute('data-res')); }
  else if (a === 'edit') { ev.preventDefault(); var id = el.getAttribute('data-id'); editingId = editingId === id ? null : id; renderScores(); }
  else if (a === 'del') { var did = el.getAttribute('data-id'); trades = trades.filter(function (t) { return t.id !== did; }); editingId = null; saveTrades(); renderScores(); }
  else if (a === 'export') {
    var blob = new Blob([JSON.stringify(trades, null, 1)], {type: 'application/json'}), u = URL.createObjectURL(blob), l = document.createElement('a');
    l.href = u; l.download = 'signal-checker-log.json'; document.body.appendChild(l); l.click(); l.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 2000);
  }
  else if (a === 'clear') { if (confirm('Delete the whole log from this phone?')) { trades = []; saveTrades(); renderScores(); } }
  else if (a === 'scanstart') { runScan(); }
  else if (a === 'scanstop') { scan.stop = true; }
  else if (a === 'gopair') { settings.pair = el.getAttribute('data-pair'); saveSettings(); revealed = false; tab = 'check'; render(); loadPair(settings.pair); }
  else if (a === 'savekey') { var v = ($('#keyin').value || '').trim(); settings.key = v || 'demo'; saveSettings(); cache = {}; scan.rows = {}; lastError = ''; toast(v ? 'Key saved.' : 'Using demo key.'); settingsOpen = false; render(); loadPair(settings.pair, true); }
  else if (a === 'demokey') { settings.key = 'demo'; saveSettings(); cache = {}; scan.rows = {}; settingsOpen = false; render(); loadPair(settings.pair, true); }
});
document.addEventListener('change', function (ev) {
  if (ev.target.id === 'pair') { settings.pair = ev.target.value; saveSettings(); revealed = false; lastError = ''; renderSig(); loadPair(settings.pair); }
  else if (ev.target.id === 'hidesig') { settings.hideSignal = ev.target.checked; saveSettings(); renderSig(); }
});
// 1-second tick: countdowns, resolve due trades
setInterval(function () {
  if (tab === 'check') renderActive();
  dueTrades().forEach(resolveTrade);
}, 1000);
// refresh the current pair's prices every 40s while the Check tab is visible (about 1.5 requests/min)
setInterval(function () { if (tab === 'check' && !document.hidden) loadPair(settings.pair, true); }, 40000);
document.addEventListener('visibilitychange', function () { if (!document.hidden) { dueTrades().forEach(resolveTrade); if (tab === 'check') loadPair(settings.pair); } });
window.addEventListener('storage', function () { trades = store.get('sc_trades', trades); });
window.__sc = {analyze: analyze, cache: cache, resultOf: resultOf, fetchBars: fetchBars, settings: settings}; // for tests
render(); loadPair(settings.pair, true);
})();

