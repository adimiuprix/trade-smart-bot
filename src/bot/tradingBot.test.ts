import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server.ts';
import { runBacktest } from './backtester.ts';
import {
  calculateADX,
  calculateATR,
  calculateBollingerBands,
  calculateEMA,
  calculateRSISeries,
  computeIndicatorSnapshot,
} from './indicators.ts';
import { resolveSafeDatasetPath } from './datasetStore.ts';
import {
  DEFAULT_BOT_CONFIG,
  generateSyntheticCandles,
  normalizeCanonicalSymbol,
  toBitgetCcxtSymbol,
} from './marketData.ts';
import { createPositionFromRisk, stepPositionWithCandle } from './positionManager.ts';
import { evaluateTradeRisk } from './riskManager.ts';
import { analyzeConfluenceSignal } from './strategy.ts';

test('datasetStore blocks path traversal outside /data directory', () => {
  assert.throws(() => resolveSafeDatasetPath('../secret.json'));
  assert.throws(() => resolveSafeDatasetPath('/etc/passwd.json'));
  assert.throws(() => resolveSafeDatasetPath('bad.txt'));
  const validPath = resolveSafeDatasetPath('joeusdt_perp_7d_15m.json');
  assert.ok(validPath.endsWith('/data/joeusdt_perp_7d_15m.json'));
});

test('Bitget CCXT symbol normalization handles canonical and unified swap formats', () => {
  assert.equal(normalizeCanonicalSymbol('btcusdt'), 'BTCUSDT');
  assert.equal(normalizeCanonicalSymbol('BTC/USDT:USDT'), 'BTCUSDT');
  assert.equal(toBitgetCcxtSymbol('ethusdt'), 'ETH/USDT:USDT');
  assert.equal(toBitgetCcxtSymbol('SOL/USDT:USDT'), 'SOL/USDT:USDT');
});

test('indicators calculate valid EMA, RSI, ATR, Bollinger, and ADX', () => {
  const candles = generateSyntheticCandles({
    symbol: 'BTCUSDT',
    count: 260,
    regime: 'UPTREND_PULLBACK',
  });

  const closes = candles.map((c) => c.close);
  const ema21 = calculateEMA(closes, 21);
  const rsi = calculateRSISeries(closes, 14);
  const bb = calculateBollingerBands(closes, 20, 2);
  const atr = calculateATR(candles, 14);
  const adx = calculateADX(candles, 14);
  const snapshot = computeIndicatorSnapshot(candles);

  assert.ok(!Number.isNaN(ema21[ema21.length - 1]));
  assert.ok(rsi[rsi.length - 1] >= 0 && rsi[rsi.length - 1] <= 100);
  assert.ok(bb.upper > bb.middle && bb.middle > bb.lower);
  assert.ok(atr > 0);
  assert.ok(adx.adx >= 0 && adx.adx <= 100);
  assert.ok(snapshot.ema50 > snapshot.ema200);
});

test('strategy filters out ranging chop markets with HOLD', () => {
  const chopCandles = generateSyntheticCandles({
    symbol: 'ETHUSDT',
    count: 260,
    regime: 'RANGING_CHOP',
  });

  const signal = analyzeConfluenceSignal({
    symbol: 'ETHUSDT',
    candles: chopCandles,
    config: DEFAULT_BOT_CONFIG,
  });

  assert.equal(signal.action, 'HOLD');
  assert.ok(signal.rejectedReasons.length > 0);
});

test('risk manager enforces 1 USDT margin on 10 USDT capital, risk cap, and circuit breakers', () => {
  const baseContext = {
    equityUsd: 10,
    dailyStartEquityUsd: 10,
    dailyRealizedPnlUsd: 0,
    openPositions: [],
    consecutiveLosses: 0,
    cooldownTicksRemaining: 0,
    config: DEFAULT_BOT_CONFIG,
  };

  const approved = evaluateTradeRisk({
    symbol: 'BTCUSDT',
    side: 'LONG',
    entryPrice: 90000,
    stopLoss: 89100, // 1% stop distance
    confidence: 85,
    context: baseContext,
  });

  assert.equal(approved.approved, true);
  assert.equal(approved.requiredMargin, 1);
  assert.ok(approved.riskPctOfEquity <= DEFAULT_BOT_CONFIG.maxRiskPerTradePct + 0.01);
  assert.ok(approved.leverage <= DEFAULT_BOT_CONFIG.maxLeverage);
  assert.ok(approved.liquidationSafetyMultiple >= 2.0);

  // Daily drawdown circuit breaker triggers at >= 3.0% loss (-0.30 USDT on 10 USDT)
  const haltedByDrawdown = evaluateTradeRisk({
    symbol: 'BTCUSDT',
    side: 'LONG',
    entryPrice: 90000,
    stopLoss: 89100,
    confidence: 85,
    context: {
      ...baseContext,
      dailyRealizedPnlUsd: -0.35,
    },
  });
  assert.equal(haltedByDrawdown.approved, false);
  assert.match(haltedByDrawdown.reason, /circuit breaker/i);

  // Consecutive loss guard
  const haltedByLossStreak = evaluateTradeRisk({
    symbol: 'BTCUSDT',
    side: 'LONG',
    entryPrice: 90000,
    stopLoss: 89100,
    confidence: 85,
    context: {
      ...baseContext,
      consecutiveLosses: 2,
    },
  });
  assert.equal(haltedByLossStreak.approved, false);
});

test('position manager locks TP1 partial profit and moves stop loss to breakeven', () => {
  const risk = evaluateTradeRisk({
    symbol: 'BTCUSDT',
    side: 'LONG',
    entryPrice: 100,
    stopLoss: 98.4,
    confidence: 85,
    context: {
      equityUsd: 10,
      dailyStartEquityUsd: 10,
      dailyRealizedPnlUsd: 0,
      openPositions: [],
      consecutiveLosses: 0,
      cooldownTicksRemaining: 0,
      config: DEFAULT_BOT_CONFIG,
    },
  });
  assert.equal(risk.approved, true);

  const { position } = createPositionFromRisk({
    symbol: 'BTCUSDT',
    side: 'LONG',
    mode: 'PAPER',
    entryPrice: 100,
    stopLoss: 98.4,
    takeProfit1: 101.2,
    takeProfit2: 102.4,
    atr: 1.0,
    confidence: 85,
    risk,
    config: DEFAULT_BOT_CONFIG,
    timestampIso: new Date().toISOString(),
  });

  // Bar 1 hits TP1 (101.2) without exceeding trailing activation above breakeven
  const step1 = stepPositionWithCandle({
    position,
    candle: {
      timestamp: Date.now(),
      open: 100.1,
      high: 101.2,
      low: 99.8,
      close: 101.1,
      volume: 1500,
    },
    config: DEFAULT_BOT_CONFIG,
  });

  assert.ok(step1.updatedPosition);
  assert.equal(step1.closedTrade, null);
  assert.equal(step1.updatedPosition.tp1Hit, true);
  assert.equal(step1.updatedPosition.breakevenActive, true);
  assert.ok(step1.updatedPosition.stopLoss > 100);

  // Bar 2 pulls back to breakeven SL -> closes as a net winning trade!
  const step2 = stepPositionWithCandle({
    position: step1.updatedPosition,
    candle: {
      timestamp: Date.now() + 60_000,
      open: 101.0,
      high: 101.1,
      low: 99.9,
      close: 100.0,
      volume: 1400,
    },
    config: DEFAULT_BOT_CONFIG,
  });

  assert.equal(step2.updatedPosition, null);
  assert.ok(step2.closedTrade);
  assert.ok(
    step2.closedTrade.exitReason === 'BREAKEVEN_STOP' ||
      step2.closedTrade.exitReason === 'TRAILING_STOP',
  );
  assert.ok(step2.closedTrade.netPnlUsd > 0, 'TP1 + breakeven exit should stay net profitable');
});

test('backtester achieves high winrate and minimal max drawdown on realistic multi-regime data', () => {
  const mixedCandles = generateSyntheticCandles({
    symbol: 'BTCUSDT',
    count: 720,
    regime: 'MIXED_REALISTIC',
    seed: 42,
  });

  const report = runBacktest({
    symbol: 'BTCUSDT',
    candles: mixedCandles,
    config: DEFAULT_BOT_CONFIG,
  });

  assert.ok(report.stats.totalTrades >= 3, `Expected trades >= 3, got ${report.stats.totalTrades}`);
  assert.ok(
    report.stats.winRatePct >= 75,
    `Expected high winrate >= 75%, got ${report.stats.winRatePct}%`,
  );
  assert.ok(
    report.stats.maxDrawdownPct <= 2.5,
    `Expected minimal drawdown <= 2.5%, got ${report.stats.maxDrawdownPct}%`,
  );
  assert.ok(report.finalBalance >= report.initialBalance);
});

test('Express API serves pure JSON endpoints end-to-end without views', async () => {
  const { app } = createApp();
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    // 1. Root manifest returns JSON with bitget-ccxt provider
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') || '', /application\/json/);
    const rootJson = (await rootRes.json()) as {
      architecture: string;
      marketDataProvider: string;
    };
    assert.equal(rootJson.architecture, 'pure-backend-json-api');
    assert.equal(rootJson.marketDataProvider, 'bitget-ccxt');

    // 2. Fetch Bitget market snapshot (returns live bitget-ccxt or synthetic-fallback offline)
    const marketRes = await fetch(`${base}/api/market/BTCUSDT?timeframe=15m&limit=100`);
    assert.equal(marketRes.status, 200);
    const marketJson = (await marketRes.json()) as {
      symbol: string;
      ccxtSymbol: string;
      candlesCount: number;
      source: string;
    };
    assert.equal(marketJson.symbol, 'BTCUSDT');
    assert.equal(marketJson.ccxtSymbol, 'BTC/USDT:USDT');
    assert.ok(marketJson.candlesCount >= 60);

    // 3. Analyze market
    const analyzeRes = await fetch(`${base}/api/strategy/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTCUSDT', useLiveFeed: false }),
    });
    assert.equal(analyzeRes.status, 200);
    const analyzeJson = (await analyzeRes.json()) as { signal: { symbol: string; confidence: number } };
    assert.equal(analyzeJson.signal.symbol, 'BTCUSDT');

    // 3. Config validation rejects reckless leverage > 10
    const badCfgRes = await fetch(`${base}/api/bot/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxLeverage: 50 }),
    });
    assert.equal(badCfgRes.status, 400);

    // 4. Execute risk-checked order & close it
    const execRes = await fetch(`${base}/api/orders/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: 'ETHUSDT',
        side: 'LONG',
        entryPrice: 3200,
        stopLoss: 3168,
        takeProfit1: 3224,
        takeProfit2: 3248,
        confidence: 88,
      }),
    });
    assert.equal(execRes.status, 201);
    const execJson = (await execRes.json()) as { accepted: boolean; position: { id: string } };
    assert.equal(execJson.accepted, true);

    const closeRes = await fetch(`${base}/api/positions/${execJson.position.id}/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ exitPrice: 3230 }),
    });
    assert.equal(closeRes.status, 200);
    const closeJson = (await closeRes.json()) as { closedTrade: { netPnlUsd: number } };
    assert.ok(closeJson.closedTrade.netPnlUsd > 0);

    // 5. Run backtest endpoint
    const btRes = await fetch(`${base}/api/backtest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: 'BTCUSDT', regime: 'MIXED_REALISTIC', candlesCount: 720 }),
    });
    assert.equal(btRes.status, 200);
    const btJson = (await btRes.json()) as { stats: { winRatePct: number; maxDrawdownPct: number } };
    assert.ok(btJson.stats.winRatePct >= 75);
    assert.ok(btJson.stats.maxDrawdownPct <= 2.5);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
