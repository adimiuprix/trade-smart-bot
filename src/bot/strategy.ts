import { computeIndicatorSnapshot } from './indicators.ts';
import type {
  BotConfig,
  Candle,
  ConfluenceFactor,
  ConfluenceSignal,
  IndicatorSnapshot,
  MarketRegime,
  SignalAction,
} from './types.ts';

function roundPrice(value: number): number {
  if (value >= 1000) return Math.round(value * 100) / 100;
  if (value >= 1) return Math.round(value * 10000) / 10000;
  return Math.round(value * 1000000) / 1000000;
}

export function detectMarketRegime(
  indicators: IndicatorSnapshot,
  config: BotConfig,
): MarketRegime {
  if (indicators.atrPct > config.maxVolatilityPct) {
    return 'HIGH_VOLATILITY';
  }
  if (indicators.adx.adx < config.adxTrendThreshold) {
    return 'RANGING';
  }
  if (indicators.ema50 > indicators.ema200 && indicators.price > indicators.ema50) {
    return 'TRENDING_UP';
  }
  if (indicators.ema50 < indicators.ema200 && indicators.price < indicators.ema50) {
    return 'TRENDING_DOWN';
  }
  return 'RANGING';
}

export function analyzeConfluenceSignal(params: {
  symbol: string;
  candles: Candle[];
  config: BotConfig;
  fundingRatePct?: number;
}): ConfluenceSignal {
  const { symbol, candles, config, fundingRatePct = 0.01 } = params;
  const indicators = computeIndicatorSnapshot(candles);
  const regime = detectMarketRegime(indicators, config);

  const lastCandle = candles[candles.length - 1];
  const prevCandle = candles[candles.length - 2];

  const rejectedReasons: string[] = [];
  const reasons: string[] = [];

  if (regime === 'HIGH_VOLATILITY') {
    rejectedReasons.push(
      `Volatility filter triggered: ATR ${indicators.atrPct.toFixed(2)}% > max ${config.maxVolatilityPct.toFixed(2)}%`,
    );
  }
  if (regime === 'RANGING') {
    rejectedReasons.push(
      `Sideways/chop filter triggered: ADX ${indicators.adx.adx.toFixed(1)} < ${config.adxTrendThreshold} or EMA50/200 unaligned`,
    );
  }

  // Evaluate LONG confluence factors (total max 100)
  const longTrendAligned =
    indicators.price > indicators.ema50 &&
    indicators.ema50 > indicators.ema200 &&
    indicators.ema21 > indicators.ema50;

  const longPullbackZone =
    indicators.price <= indicators.ema21 * 1.012 ||
    indicators.bollinger.percentB <= 0.48;
  const longRsiSweetSpot = indicators.rsi >= 28 && indicators.rsi <= 56;
  const longCandleTurn =
    lastCandle.close > lastCandle.open ||
    lastCandle.close > prevCandle.close ||
    indicators.rsi > indicators.prevRsi;

  const longAdxPass =
    indicators.adx.adx >= config.adxTrendThreshold &&
    indicators.adx.plusDI > indicators.adx.minusDI;

  const longMomentumPass =
    indicators.macd.histogram >= indicators.macd.prevHistogram ||
    indicators.rsi > indicators.prevRsi;

  const volatilitySafe = indicators.atrPct > 0 && indicators.atrPct <= config.maxVolatilityPct;
  const volumeConfirmed = indicators.volumeRatio >= 0.85;
  const longFundingSafe = fundingRatePct <= config.fundingRateLimitPct;

  const longFactors: ConfluenceFactor[] = [
    {
      name: 'Macro Uptrend Alignment',
      passed: longTrendAligned,
      score: longTrendAligned ? 25 : 0,
      maxScore: 25,
      detail: `Price(${indicators.price}) > EMA50(${indicators.ema50}) > EMA200(${indicators.ema200})`,
    },
    {
      name: 'Pullback Into Value + Reversal Candle',
      passed: longPullbackZone && longRsiSweetSpot && longCandleTurn,
      score:
        (longPullbackZone ? 10 : 0) +
        (longRsiSweetSpot ? 10 : 0) +
        (longCandleTurn ? 5 : 0),
      maxScore: 25,
      detail: `RSI=${indicators.rsi}, %B=${indicators.bollinger.percentB}, EMA21=${indicators.ema21}`,
    },
    {
      name: 'ADX Trend Strength & +DI Dominance',
      passed: longAdxPass,
      score: longAdxPass ? 15 : 0,
      maxScore: 15,
      detail: `ADX=${indicators.adx.adx}, +DI=${indicators.adx.plusDI}, -DI=${indicators.adx.minusDI}`,
    },
    {
      name: 'Momentum Acceleration',
      passed: longMomentumPass,
      score: longMomentumPass ? 15 : 0,
      maxScore: 15,
      detail: `MACD Hist=${indicators.macd.histogram} (prev ${indicators.macd.prevHistogram})`,
    },
    {
      name: 'Volatility & Volume Quality',
      passed: volatilitySafe && volumeConfirmed,
      score: (volatilitySafe ? 10 : 0) + (volumeConfirmed ? 5 : 0),
      maxScore: 15,
      detail: `ATR=${indicators.atrPct}%, VolRatio=${indicators.volumeRatio}x`,
    },
    {
      name: 'Funding Rate Crowding Check',
      passed: longFundingSafe,
      score: longFundingSafe ? 5 : 0,
      maxScore: 5,
      detail: `Funding=${fundingRatePct}% <= ${config.fundingRateLimitPct}%`,
    },
  ];

  // Evaluate SHORT confluence factors (total max 100)
  const shortTrendAligned =
    indicators.price < indicators.ema50 &&
    indicators.ema50 < indicators.ema200 &&
    indicators.ema21 < indicators.ema50;

  const shortPullbackZone =
    indicators.price >= indicators.ema21 * 0.988 ||
    indicators.bollinger.percentB >= 0.52;
  const shortRsiSweetSpot = indicators.rsi >= 44 && indicators.rsi <= 72;
  const shortCandleTurn =
    lastCandle.close < lastCandle.open ||
    lastCandle.close < prevCandle.close ||
    indicators.rsi < indicators.prevRsi;

  const shortAdxPass =
    indicators.adx.adx >= config.adxTrendThreshold &&
    indicators.adx.minusDI > indicators.adx.plusDI;

  const shortMomentumPass =
    indicators.macd.histogram <= indicators.macd.prevHistogram ||
    indicators.rsi < indicators.prevRsi;

  const shortFundingSafe = fundingRatePct >= -config.fundingRateLimitPct;

  const shortFactors: ConfluenceFactor[] = [
    {
      name: 'Macro Downtrend Alignment',
      passed: shortTrendAligned,
      score: shortTrendAligned ? 25 : 0,
      maxScore: 25,
      detail: `Price(${indicators.price}) < EMA50(${indicators.ema50}) < EMA200(${indicators.ema200})`,
    },
    {
      name: 'Relief Bounce Rejection + RSI Sweet Spot',
      passed: shortPullbackZone && shortRsiSweetSpot && shortCandleTurn,
      score:
        (shortPullbackZone ? 10 : 0) +
        (shortRsiSweetSpot ? 10 : 0) +
        (shortCandleTurn ? 5 : 0),
      maxScore: 25,
      detail: `RSI=${indicators.rsi}, %B=${indicators.bollinger.percentB}, EMA21=${indicators.ema21}`,
    },
    {
      name: 'ADX Trend Strength & -DI Dominance',
      passed: shortAdxPass,
      score: shortAdxPass ? 15 : 0,
      maxScore: 15,
      detail: `ADX=${indicators.adx.adx}, -DI=${indicators.adx.minusDI}, +DI=${indicators.adx.plusDI}`,
    },
    {
      name: 'Bearish Momentum Acceleration',
      passed: shortMomentumPass,
      score: shortMomentumPass ? 15 : 0,
      maxScore: 15,
      detail: `MACD Hist=${indicators.macd.histogram} (prev ${indicators.macd.prevHistogram})`,
    },
    {
      name: 'Volatility & Volume Quality',
      passed: volatilitySafe && volumeConfirmed,
      score: (volatilitySafe ? 10 : 0) + (volumeConfirmed ? 5 : 0),
      maxScore: 15,
      detail: `ATR=${indicators.atrPct}%, VolRatio=${indicators.volumeRatio}x`,
    },
    {
      name: 'Funding Rate Crowding Check',
      passed: shortFundingSafe,
      score: shortFundingSafe ? 5 : 0,
      maxScore: 5,
      detail: `Funding=${fundingRatePct}% >= -${config.fundingRateLimitPct}%`,
    },
  ];

  const longScore = longFactors.reduce((sum, f) => sum + f.score, 0);
  const shortScore = shortFactors.reduce((sum, f) => sum + f.score, 0);

  let action: SignalAction = 'HOLD';
  let chosenFactors = longScore >= shortScore ? longFactors : shortFactors;
  const confidence = Math.max(longScore, shortScore);

  const longHardGate =
    regime === 'TRENDING_UP' &&
    longTrendAligned &&
    longPullbackZone &&
    longRsiSweetSpot &&
    longAdxPass &&
    volatilitySafe &&
    longFundingSafe &&
    longScore >= config.minConfidenceScore;

  const shortHardGate =
    regime === 'TRENDING_DOWN' &&
    shortTrendAligned &&
    shortPullbackZone &&
    shortRsiSweetSpot &&
    shortAdxPass &&
    volatilitySafe &&
    shortFundingSafe &&
    shortScore >= config.minConfidenceScore;

  if (longHardGate && longScore >= shortScore) {
    action = 'LONG';
    chosenFactors = longFactors;
    reasons.push(
      `High-probability LONG confluence (${longScore}/100): uptrend pullback with ADX ${indicators.adx.adx} and RSI ${indicators.rsi}`,
    );
  } else if (shortHardGate && shortScore > longScore) {
    action = 'SHORT';
    chosenFactors = shortFactors;
    reasons.push(
      `High-probability SHORT confluence (${shortScore}/100): downtrend rejection with ADX ${indicators.adx.adx} and RSI ${indicators.rsi}`,
    );
  } else {
    if (confidence < config.minConfidenceScore) {
      rejectedReasons.push(
        `Confluence score ${confidence}/100 is below strict threshold ${config.minConfidenceScore}/100`,
      );
    }
    if (!longPullbackZone && regime === 'TRENDING_UP') {
      rejectedReasons.push('Price extended above pullback zone; refusing to chase highs');
    }
    if (!shortPullbackZone && regime === 'TRENDING_DOWN') {
      rejectedReasons.push('Price extended below pullback zone; refusing to chase lows');
    }
    if (!longFundingSafe || !shortFundingSafe) {
      rejectedReasons.push(`Extreme funding rate (${fundingRatePct}%) indicates crowded leverage`);
    }
  }

  const entryPrice = roundPrice(indicators.price);
  const minStopDist = entryPrice * 0.0035;
  const maxStopDist = entryPrice * 0.03;
  const rawStopDist = indicators.atr * config.stopLossAtrMultiplier;
  const stopDistance = Math.min(maxStopDist, Math.max(minStopDist, rawStopDist));

  const tp1Distance = Math.max(entryPrice * 0.0025, indicators.atr * config.tp1AtrMultiplier);
  const tp2Distance = Math.max(tp1Distance * 1.4, indicators.atr * config.tp2AtrMultiplier);

  let stopLoss: number | null = null;
  let takeProfit1: number | null = null;
  let takeProfit2: number | null = null;

  if (action === 'LONG') {
    stopLoss = roundPrice(entryPrice - stopDistance);
    takeProfit1 = roundPrice(entryPrice + tp1Distance);
    takeProfit2 = roundPrice(entryPrice + tp2Distance);
  } else if (action === 'SHORT') {
    stopLoss = roundPrice(entryPrice + stopDistance);
    takeProfit1 = roundPrice(entryPrice - tp1Distance);
    takeProfit2 = roundPrice(entryPrice - tp2Distance);
  }

  const blendedReward =
    tp1Distance * config.tp1CloseRatio + tp2Distance * (1 - config.tp1CloseRatio);
  const riskRewardRatio =
    action === 'HOLD' || stopDistance <= 0
      ? 0
      : Math.round((blendedReward / stopDistance) * 100) / 100;

  return {
    symbol,
    action,
    confidence,
    regime,
    entryPrice,
    stopLoss,
    takeProfit1,
    takeProfit2,
    riskRewardRatio,
    atr: indicators.atr,
    fundingRatePct,
    reasons,
    rejectedReasons,
    factors: chosenFactors,
    indicators,
    generatedAt: new Date(lastCandle.timestamp).toISOString(),
  };
}
