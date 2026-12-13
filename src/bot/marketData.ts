import ccxt from 'ccxt';
import type { BotConfig, Candle, Timeframe } from './types.ts';

export const ALLOWED_SYMBOL_REGEX = /^[A-Z0-9]{2,12}(?:USDT|\/USDT(?::USDT)?)$/;

export const DEFAULT_BOT_CONFIG: BotConfig = {
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'],
  timeframe: '15m',
  pollIntervalMs: 15000,
  initialBalance: 10,
  fixedTradeMarginUsd: 1,
  maxRiskPerTradePct: 1.5,
  maxDailyDrawdownPct: 3.0,
  maxLeverage: 5,
  maxConcurrentPositions: 2,
  maxMarginUtilizationPct: 20,
  minConfidenceScore: 80,
  adxTrendThreshold: 20,
  maxVolatilityPct: 2.5,
  stopLossAtrMultiplier: 1.6,
  tp1AtrMultiplier: 1.0,
  tp2AtrMultiplier: 2.0,
  tp1CloseRatio: 0.65,
  trailingAtrMultiplier: 1.1,
  consecutiveLossCooldownLimit: 2,
  takerFeeRate: 0.0004,
  makerFeeRate: 0.0002,
  fundingRateLimitPct: 0.05,
};

export type SyntheticRegimeMode =
  | 'UPTREND_PULLBACK'
  | 'DOWNTREND_PULLBACK'
  | 'RANGING_CHOP'
  | 'MIXED_REALISTIC';

export interface BitgetMarketFeedResult {
  source: 'bitget-ccxt';
  symbol: string;
  ccxtSymbol: string;
  timeframe: Timeframe;
  candles: Candle[];
  fundingRatePct: number;
  lastPrice: number;
  fetchedAt: string;
}

export function normalizeCanonicalSymbol(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (!ALLOWED_SYMBOL_REGEX.test(upper)) {
    throw new Error(`Invalid Bitget futures symbol format: ${raw}`);
  }
  if (upper.includes('/')) {
    const base = upper.split('/')[0];
    return `${base}USDT`;
  }
  return upper;
}

export function toBitgetCcxtSymbol(raw: string): string {
  const canonical = normalizeCanonicalSymbol(raw);
  const base = canonical.slice(0, -4);
  return `${base}/USDT:USDT`;
}

function createBitgetPublicClient() {
  const useSandbox = process.env.EXCHANGE_TESTNET === 'true' && process.env.EXCHANGE_MODE === 'TESTNET';
  const client = new ccxt.bitget({
    enableRateLimit: true,
    timeout: 8000,
    options: {
      defaultType: 'swap',
    },
  });
  if (useSandbox) {
    client.setSandboxMode(true);
  }
  return client;
}

let sharedPublicBitgetClient: ReturnType<typeof createBitgetPublicClient> | null = null;

function getBitgetPublicClient() {
  if (!sharedPublicBitgetClient) {
    sharedPublicBitgetClient = createBitgetPublicClient();
  }
  return sharedPublicBitgetClient;
}

export async function fetchBitgetMarketData(params: {
  symbol: string;
  timeframe: Timeframe;
  limit?: number;
}): Promise<BitgetMarketFeedResult | null> {
  const canonical = normalizeCanonicalSymbol(params.symbol);
  const ccxtSymbol = toBitgetCcxtSymbol(canonical);
  const safeLimit = Math.min(500, Math.max(60, Math.floor(params.limit ?? 260)));

  try {
    const bitget = getBitgetPublicClient();
    const [ohlcv, fundingRes] = await Promise.all([
      bitget.fetchOHLCV(ccxtSymbol, params.timeframe, undefined, safeLimit),
      bitget.fetchFundingRate(ccxtSymbol).catch(() => null),
    ]);

    if (!Array.isArray(ohlcv) || ohlcv.length < 50) {
      return null;
    }

    const candles: Candle[] = [];
    for (const row of ohlcv) {
      const ts = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] ?? 0);
      if (
        Number.isFinite(ts) &&
        Number.isFinite(open) &&
        Number.isFinite(high) &&
        Number.isFinite(low) &&
        Number.isFinite(close) &&
        close > 0
      ) {
        candles.push({ timestamp: ts, open, high, low, close, volume });
      }
    }

    if (candles.length < 50) {
      return null;
    }

    const rawFundingRate =
      fundingRes && typeof fundingRes.fundingRate === 'number' && Number.isFinite(fundingRes.fundingRate)
        ? fundingRes.fundingRate * 100
        : 0.01;

    return {
      source: 'bitget-ccxt',
      symbol: canonical,
      ccxtSymbol,
      timeframe: params.timeframe,
      candles,
      fundingRatePct: Math.round(rawFundingRate * 10000) / 10000,
      lastPrice: candles[candles.length - 1].close,
      fetchedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function fetchBitgetHistoricalCandles(params: {
  symbol: string;
  timeframe: Timeframe;
  days: number;
}): Promise<{
  symbol: string;
  ccxtSymbol: string;
  timeframe: Timeframe;
  days: number;
  candles: Candle[];
  fundingRatePct: number;
}> {
  const canonical = normalizeCanonicalSymbol(params.symbol);
  const ccxtSymbol = toBitgetCcxtSymbol(canonical);
  const safeDays = Math.min(30, Math.max(1, params.days));
  const stepMs = getTimeframeMs(params.timeframe);
  const nowMs = Date.now();
  const startMs = nowMs - safeDays * 24 * 60 * 60 * 1000;

  const bitget = getBitgetPublicClient();
  const candleMap = new Map<number, Candle>();
  let cursor = startMs;
  let pages = 0;
  const maxPages = 25;

  while (cursor < nowMs && pages < maxPages) {
    pages += 1;
    const batch = await bitget.fetchOHLCV(ccxtSymbol, params.timeframe, cursor, 200);
    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }

    let lastBatchTs = cursor;
    for (const row of batch) {
      const ts = Number(row[0]);
      const open = Number(row[1]);
      const high = Number(row[2]);
      const low = Number(row[3]);
      const close = Number(row[4]);
      const volume = Number(row[5] ?? 0);
      if (
        Number.isFinite(ts) &&
        ts >= startMs &&
        ts <= nowMs &&
        Number.isFinite(open) &&
        Number.isFinite(high) &&
        Number.isFinite(low) &&
        Number.isFinite(close) &&
        close > 0
      ) {
        candleMap.set(ts, { timestamp: ts, open, high, low, close, volume });
        if (ts > lastBatchTs) {
          lastBatchTs = ts;
        }
      }
    }

    const nextCursor = lastBatchTs + stepMs;
    if (nextCursor <= cursor || batch.length < 2) {
      break;
    }
    cursor = nextCursor;
  }

  const candles = Array.from(candleMap.values()).sort((a, b) => a.timestamp - b.timestamp);
  if (candles.length === 0) {
    throw new Error(`No historical OHLCV candles returned by Bitget for ${ccxtSymbol}`);
  }

  const fundingRes = await bitget.fetchFundingRate(ccxtSymbol).catch(() => null);
  const rawFundingRate =
    fundingRes && typeof fundingRes.fundingRate === 'number' && Number.isFinite(fundingRes.fundingRate)
      ? fundingRes.fundingRate * 100
      : 0.01;

  return {
    symbol: canonical,
    ccxtSymbol,
    timeframe: params.timeframe,
    days: safeDays,
    candles,
    fundingRatePct: Math.round(rawFundingRate * 10000) / 10000,
  };
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getBasePrice(symbol: string): number {
  if (symbol.startsWith('BTC')) return 92000;
  if (symbol.startsWith('ETH')) return 3250;
  if (symbol.startsWith('SOL')) return 185;
  if (symbol.startsWith('BNB')) return 640;
  return 100;
}

function getTimeframeMs(timeframe: Timeframe): number {
  switch (timeframe) {
    case '5m':
      return 5 * 60_000;
    case '15m':
      return 15 * 60_000;
    case '1h':
      return 60 * 60_000;
    case '4h':
      return 4 * 60 * 60_000;
  }
}

export function generateSyntheticCandles(options: {
  symbol: string;
  count?: number;
  timeframe?: Timeframe;
  regime?: SyntheticRegimeMode;
  seed?: number;
  endTimestamp?: number;
}): Candle[] {
  const {
    symbol,
    count = 300,
    timeframe = '15m',
    regime = 'MIXED_REALISTIC',
    seed = 42,
    endTimestamp = Date.UTC(2026, 11, 13, 12, 0, 0),
  } = options;

  const rand = createSeededRandom(
    seed + symbol.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0),
  );
  const stepMs = getTimeframeMs(timeframe);
  const startTs = endTimestamp - count * stepMs;

  let price = getBasePrice(symbol);
  const candles: Candle[] = [];

  for (let i = 0; i < count; i += 1) {
    const noise = (rand() - 0.5) * 0.0045;
    let drift = 0;
    let volMult = 1;

    if (regime === 'UPTREND_PULLBACK') {
      const cyclePos = i % 28;
      if (i > 160 && cyclePos >= 18 && cyclePos <= 22) {
        drift = -0.0042;
        volMult = 1.15;
      } else if (i > 160 && cyclePos === 23) {
        drift = 0.0068;
        volMult = 1.45;
      } else {
        drift = 0.0024;
      }
    } else if (regime === 'DOWNTREND_PULLBACK') {
      const cyclePos = i % 28;
      if (i > 160 && cyclePos >= 18 && cyclePos <= 22) {
        drift = 0.004;
        volMult = 1.15;
      } else if (i > 160 && cyclePos === 23) {
        drift = -0.0068;
        volMult = 1.45;
      } else {
        drift = -0.0024;
      }
    } else if (regime === 'RANGING_CHOP') {
      drift = Math.sin(i * 0.55) * 0.0032;
      volMult = 0.9;
    } else {
      const phase = Math.floor(i / 140) % 3;
      const cyclePos = i % 26;
      if (phase === 0) {
        if (cyclePos >= 17 && cyclePos <= 20) {
          drift = -0.0038;
        } else if (cyclePos === 21) {
          drift = 0.0062;
          volMult = 1.4;
        } else {
          drift = 0.0022;
        }
      } else if (phase === 1) {
        drift = Math.sin(i * 0.65) * 0.0028;
      } else {
        if (cyclePos >= 17 && cyclePos <= 20) {
          drift = 0.0038;
        } else if (cyclePos === 21) {
          drift = -0.0062;
          volMult = 1.4;
        } else {
          drift = -0.0022;
        }
      }
    }

    const open = price;
    const close = Math.max(0.01, open * (1 + drift + noise));
    const wickUp = Math.abs(rand() * 0.003 + 0.0008);
    const wickDown = Math.abs(rand() * 0.003 + 0.0008);
    const high = Math.max(open, close) * (1 + wickUp);
    const low = Math.min(open, close) * (1 - wickDown);
    const baseVol = (1200 + rand() * 800) * volMult;

    candles.push({
      timestamp: startTs + i * stepMs,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: Number(baseVol.toFixed(2)),
    });

    price = close;
  }

  return candles;
}
