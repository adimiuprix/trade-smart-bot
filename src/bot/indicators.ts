import {
  atr as tcAtr,
  bollingerBands as tcBollingerBands,
  calculateScore as tcCalculateScore,
  choppinessIndex as tcChoppinessIndex,
  dmi as tcDmi,
  ema as tcEma,
  macd as tcMacd,
  perfectOrder as tcPerfectOrder,
  rsi as tcRsi,
  ScoreBuilder,
  sma as tcSma,
  supertrend as tcSupertrend,
  volumeMa as tcVolumeMa,
  type NormalizedCandle,
} from 'trendcraft';
import type {
  AdxSnapshot,
  BollingerBands,
  Candle,
  IndicatorSnapshot,
  MacdSnapshot,
} from './types.ts';

function roundTo(value: number, decimals = 6): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function toTrendCraftCandles(candles: Candle[]): NormalizedCandle[] {
  return candles.map((c) => ({
    time: c.timestamp,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
  }));
}

function valuesToFakeCandles(values: number[]): NormalizedCandle[] {
  return values.map((v, idx) => ({
    time: 1_700_000_000_000 + idx * 60_000,
    open: v,
    high: v,
    low: v,
    close: v,
    volume: 1,
  }));
}

const BULLISH_SCORE_CONFIG = ScoreBuilder.create()
  .addPerfectOrderBullish(2.0)
  .addPullbackEntry(2.0)
  .addMacdBullish(1.5)
  .addPriceAboveEma(50, 1.5)
  .addVolumeSpike(1.2, 1.0)
  .setThresholds(70, 50, 30)
  .build();

export function calculateSMA(values: number[], period: number): number[] {
  if (period <= 0) {
    throw new Error('SMA period must be positive');
  }
  const series = tcSma(valuesToFakeCandles(values), { period });
  return series.map((pt) => (pt.value === null ? Number.NaN : pt.value));
}

export function calculateEMA(values: number[], period: number): number[] {
  if (period <= 0) {
    throw new Error('EMA period must be positive');
  }
  if (values.length === 0) {
    return [];
  }
  const effectivePeriod = Math.min(period, values.length);
  const series = tcEma(valuesToFakeCandles(values), { period: effectivePeriod });
  return series.map((pt) => (pt.value === null ? Number.NaN : pt.value));
}

export function calculateRSISeries(closes: number[], period = 14): number[] {
  if (closes.length <= period) {
    return new Array<number>(closes.length).fill(Number.NaN);
  }
  const series = tcRsi(valuesToFakeCandles(closes), { period });
  return series.map((pt) => (pt.value === null ? Number.NaN : pt.value));
}

export function calculateBollingerBands(
  closes: number[],
  period = 20,
  stdDevMultiplier = 2,
): BollingerBands {
  if (closes.length < period) {
    const last = closes[closes.length - 1] ?? 0;
    return {
      upper: last,
      middle: last,
      lower: last,
      percentB: 0.5,
      bandwidthPct: 0,
    };
  }

  const series = tcBollingerBands(valuesToFakeCandles(closes), {
    period,
    stdDev: stdDevMultiplier,
  });
  const latest = series[series.length - 1]?.value;
  const fallback = closes[closes.length - 1] ?? 0;
  if (!latest) {
    return { upper: fallback, middle: fallback, lower: fallback, percentB: 0.5, bandwidthPct: 0 };
  }

  return {
    upper: roundTo(latest.upper ?? fallback, 6),
    middle: roundTo(latest.middle ?? fallback, 6),
    lower: roundTo(latest.lower ?? fallback, 6),
    percentB: roundTo(latest.percentB ?? 0.5, 4),
    bandwidthPct: roundTo((latest.bandwidth ?? 0) * 100, 4),
  };
}

export function calculateATR(candles: Candle[], period = 14): number {
  if (candles.length < 2) {
    return 0;
  }
  const series = tcAtr(toTrendCraftCandles(candles), { period });
  const latest = series[series.length - 1]?.value;
  return latest !== null && latest !== undefined ? roundTo(latest, 6) : 0;
}

export function calculateADX(candles: Candle[], period = 14): AdxSnapshot {
  if (candles.length < period * 2 + 1) {
    return { adx: 0, plusDI: 0, minusDI: 0 };
  }
  const series = tcDmi(toTrendCraftCandles(candles), { period });
  const latest = series[series.length - 1]?.value;
  if (!latest) {
    return { adx: 0, plusDI: 0, minusDI: 0 };
  }
  return {
    adx: roundTo(latest.adx ?? 0, 2),
    plusDI: roundTo(latest.plusDi ?? 0, 2),
    minusDI: roundTo(latest.minusDi ?? 0, 2),
  };
}

export function calculateMACD(
  closes: number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
): MacdSnapshot {
  if (closes.length < slowPeriod + signalPeriod) {
    return { macdLine: 0, signalLine: 0, histogram: 0, prevHistogram: 0 };
  }
  const series = tcMacd(valuesToFakeCandles(closes), {
    fastPeriod,
    slowPeriod,
    signalPeriod,
  });
  const last = series[series.length - 1]?.value;
  const prev = series[series.length - 2]?.value;
  if (!last) {
    return { macdLine: 0, signalLine: 0, histogram: 0, prevHistogram: 0 };
  }
  const hist = last.histogram ?? 0;
  return {
    macdLine: roundTo(last.macd ?? 0, 6),
    signalLine: roundTo(last.signal ?? 0, 6),
    histogram: roundTo(hist, 6),
    prevHistogram: prev ? roundTo(prev.histogram ?? hist, 6) : roundTo(hist, 6),
  };
}

export function calculateVolumeRatio(candles: Candle[], period = 20): number {
  if (candles.length < 2) {
    return 1;
  }
  const tcCandles = toTrendCraftCandles(candles);
  const volMaSeries = tcVolumeMa(tcCandles, { period: Math.min(period, candles.length) });
  const latestAvg = volMaSeries[volMaSeries.length - 1]?.value;
  if (!latestAvg || latestAvg <= 0) {
    return 1;
  }
  return roundTo(candles[candles.length - 1].volume / latestAvg, 3);
}

export function computeIndicatorSnapshot(candles: Candle[]): IndicatorSnapshot {
  if (candles.length < 50) {
    throw new Error(`At least 50 candles are required to compute indicators (received ${candles.length})`);
  }

  const tcCandles = toTrendCraftCandles(candles);
  const lastIdx = tcCandles.length - 1;
  const price = candles[lastIdx].close;

  const ema9Arr = tcEma(tcCandles, { period: 9 });
  const ema21Arr = tcEma(tcCandles, { period: 21 });
  const ema50Arr = tcEma(tcCandles, { period: 50 });
  const ema200Arr = tcEma(tcCandles, { period: Math.min(200, tcCandles.length) });
  const rsiArr = tcRsi(tcCandles, { period: 14 });
  const atrArr = tcAtr(tcCandles, { period: 14 });
  const bbArr = tcBollingerBands(tcCandles, { period: 20, stdDev: 2 });
  const macdArr = tcMacd(tcCandles, { fastPeriod: 12, slowPeriod: 26, signalPeriod: 9 });
  const dmiArr = tcDmi(tcCandles, { period: 14 });
  const stArr = tcSupertrend(tcCandles, { period: 10, multiplier: 3 });
  const chopArr = tcChoppinessIndex(tcCandles, { period: 14 });
  const poArr = tcPerfectOrder(tcCandles, {});
  const volMaArr = tcVolumeMa(tcCandles, { period: 20 });

  const rsiVal = rsiArr[lastIdx]?.value ?? 50;
  const prevRsiVal = rsiArr[lastIdx - 1]?.value ?? rsiVal;
  const atrVal = atrArr[lastIdx]?.value ?? 0;
  const atrPct = price > 0 ? (atrVal / price) * 100 : 0;

  const bbVal = bbArr[lastIdx]?.value;
  const bollinger: BollingerBands = bbVal
    ? {
        upper: roundTo(bbVal.upper ?? price, 6),
        middle: roundTo(bbVal.middle ?? price, 6),
        lower: roundTo(bbVal.lower ?? price, 6),
        percentB: roundTo(bbVal.percentB ?? 0.5, 4),
        bandwidthPct: roundTo((bbVal.bandwidth ?? 0) * 100, 4),
      }
    : { upper: price, middle: price, lower: price, percentB: 0.5, bandwidthPct: 0 };

  const macdVal = macdArr[lastIdx]?.value;
  const prevMacdVal = macdArr[lastIdx - 1]?.value;
  const latestHist = macdVal?.histogram ?? 0;
  const macd: MacdSnapshot = macdVal
    ? {
        macdLine: roundTo(macdVal.macd ?? 0, 6),
        signalLine: roundTo(macdVal.signal ?? 0, 6),
        histogram: roundTo(latestHist, 6),
        prevHistogram: prevMacdVal ? roundTo(prevMacdVal.histogram ?? latestHist, 6) : roundTo(latestHist, 6),
      }
    : { macdLine: 0, signalLine: 0, histogram: 0, prevHistogram: 0 };

  const dmiVal = dmiArr[lastIdx]?.value;
  const adx: AdxSnapshot = dmiVal
    ? {
        adx: roundTo(dmiVal.adx ?? 0, 2),
        plusDI: roundTo(dmiVal.plusDi ?? 0, 2),
        minusDI: roundTo(dmiVal.minusDi ?? 0, 2),
      }
    : { adx: 0, plusDI: 0, minusDI: 0 };

  const stVal = stArr[lastIdx]?.value;
  const stDir: 1 | -1 = stVal && stVal.direction === -1 ? -1 : 1;
  const supertrend = stVal
    ? {
        value: roundTo(stVal.supertrend ?? price, 6),
        direction: stDir,
      }
    : { value: price, direction: 1 as const };

  const chopVal = chopArr[lastIdx]?.value ?? 50;
  const poVal = poArr[lastIdx]?.value;
  const perfectOrder = poVal
    ? { type: poVal.type, strength: roundTo(poVal.strength, 2) }
    : { type: 'none' as const, strength: 0 };

  const avgVol = volMaArr[lastIdx]?.value;
  const volumeRatio =
    avgVol && avgVol > 0 ? roundTo(candles[lastIdx].volume / avgVol, 3) : 1;

  const scoreRes = tcCalculateScore(tcCandles, lastIdx, BULLISH_SCORE_CONFIG);

  return {
    price: roundTo(price, 6),
    ema9: roundTo(ema9Arr[lastIdx]?.value ?? price, 6),
    ema21: roundTo(ema21Arr[lastIdx]?.value ?? price, 6),
    ema50: roundTo(ema50Arr[lastIdx]?.value ?? price, 6),
    ema200: roundTo(ema200Arr[lastIdx]?.value ?? price, 6),
    rsi: roundTo(rsiVal, 2),
    prevRsi: roundTo(prevRsiVal, 2),
    atr: roundTo(atrVal, 6),
    atrPct: roundTo(atrPct, 4),
    bollinger,
    macd,
    adx,
    supertrend,
    choppinessIndex: roundTo(chopVal, 2),
    perfectOrder,
    trendcraftScore: roundTo(scoreRes.normalizedScore, 2),
    volumeRatio,
  };
}
