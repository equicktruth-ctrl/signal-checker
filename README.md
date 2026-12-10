# Signal Checker

Phone-friendly second opinion for manual forex call/put trades. It never places trades and never connects to Quotex.

- Open index.html over https (GitHub Pages works: Settings > Pages > main / root). Everything is static; no build step.
- Data: Twelve Data 1-minute candles (free key, called straight from the browser). Demo key built in covers EUR/USD + USD/JPY only.
  Free key: https://twelvedata.com/register (Basic plan: 8 requests/min, 800/day).
- Log, settings and key are kept in the phone's localStorage only.
- indicators.js mirrors /workspace/forex-backtest/backtest.py; `node tests/test_indicators.js` checks it against pandas output (fixtures.json).
- stats.js is generated from /workspace/forex-backtest/results.json (pooled out-of-sample win rates, ties excluded).

