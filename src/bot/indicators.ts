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

export function calculateSMA(values: number[], period: number): number[] {
  if (period <= 0) {
    throw new Error('SMA period must be positive');
  }
  const result = new Array<number>(values.length).fill(Number.NaN);
  if (values.length < period) {
    return result;
  }

  let runningSum = 0;
  for (let i = 0; i < values.length; i += 1) {
    runningSum += values[i];
    if (i >= period) {
      runningSum -= values[i - period];
    }
    if (i >= period - 1) {
      result[i] = runningSum / period;
    }
  }
  return result;
}

export function calculateEMA(values: number[], period: number): number[] {
  if (period <= 0) {
    throw new Error('EMA period must be positive');
  }
  const result = new Array<number>(values.length).fill(Number.NaN);
  if (values.length === 0) {
    return result;
  }

  const effectivePeriod = Math.min(period, values.length);
  const multiplier = 2 / (effectivePeriod + 1);

  let initialSum = 0;
  for (let i = 0; i < effectivePeriod; i += 1) {
    initialSum += values[i];
  }
  let ema = initialSum / effectivePeriod;
  result[effectivePeriod - 1] = ema;

  for (let i = effectivePeriod; i < values.length; i += 1) {
    ema = (values[i] - ema) * multiplier + ema;
    result[i] = ema;
  }
  return result;
}

export function calculateRSISeries(closes: number[], period = 14): number[] {
  const result = new Array<number>(closes.length).fill(Number.NaN);
  if (closes.length <= period) {
    return result;
  }

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = closes[i] - closes[i - 1];
    if (change >= 0) {
      gainSum += change;
    } else {
      lossSum += Math.abs(change);
    }
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i += 1) {
    const change = closes[i] - closes[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;

    if (avgLoss === 0) {
      result[i] = 100;
    } else if (avgGain === 0) {
      result[i] = 0;
    } else {
      const rs = avgGain / avgLoss;
      result[i] = 100 - 100 / (1 + rs);
    }
  }
  return result;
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

  const slice = closes.slice(closes.length - period);
  const middle = slice.reduce((acc, v) => acc + v, 0) / period;
  const variance = slice.reduce((acc, v) => acc + (v - middle) ** 2, 0) / period;
  const stdDev = Math.sqrt(variance);

  const upper = middle + stdDev * stdDevMultiplier;
  const lower = middle - stdDev * stdDevMultiplier;
  const current = closes[closes.length - 1];
  const bandRange = upper - lower;
  const percentB = bandRange > 0 ? (current - lower) / bandRange : 0.5;
  const bandwidthPct = middle > 0 ? (bandRange / middle) * 100 : 0;

  return {
    upper: roundTo(upper, 6),
    middle: roundTo(middle, 6),
    lower: roundTo(lower, 6),
    percentB: roundTo(percentB, 4),
    bandwidthPct: roundTo(bandwidthPct, 4),
  };
}

export function calculateATR(candles: Candle[], period = 14): number {
  if (candles.length < 2) {
    return 0;
  }

  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i += 1) {
    const curr = candles[i];
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prevClose),
      Math.abs(curr.low - prevClose),
    );
    trueRanges.push(tr);
  }

  if (trueRanges.length < period) {
    return trueRanges.reduce((acc, v) => acc + v, 0) / trueRanges.length;
  }

  let atr = 0;
  for (let i = 0; i < period; i += 1) {
    atr += trueRanges[i];
  }
  atr /= period;

  for (let i = period; i < trueRanges.length; i += 1) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
  }

  return roundTo(atr, 6);
}

export function calculateADX(candles: Candle[], period = 14): AdxSnapshot {
  if (candles.length < period * 2 + 1) {
    return { adx: 0, plusDI: 0, minusDI: 0 };
  }

  const trList: number[] = [];
  const plusDMList: number[] = [];
  const minusDMList: number[] = [];

  for (let i = 1; i < candles.length; i += 1) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;

    const plusDM = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDM = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close),
    );

    trList.push(tr);
    plusDMList.push(plusDM);
    minusDMList.push(minusDM);
  }

  let smoothedTR = 0;
  let smoothedPlusDM = 0;
  let smoothedMinusDM = 0;

  for (let i = 0; i < period; i += 1) {
    smoothedTR += trList[i];
    smoothedPlusDM += plusDMList[i];
    smoothedMinusDM += minusDMList[i];
  }

  const dxValues: number[] = [];
  let lastPlusDI = 0;
  let lastMinusDI = 0;

  for (let i = period; i < trList.length; i += 1) {
    if (i > period) {
      smoothedTR = smoothedTR - smoothedTR / period + trList[i];
      smoothedPlusDM = smoothedPlusDM - smoothedPlusDM / period + plusDMList[i];
      smoothedMinusDM = smoothedMinusDM - smoothedMinusDM / period + minusDMList[i];
    }

    const plusDI = smoothedTR > 0 ? (smoothedPlusDM / smoothedTR) * 100 : 0;
    const minusDI = smoothedTR > 0 ? (smoothedMinusDM / smoothedTR) * 100 : 0;
    const diSum = plusDI + minusDI;
    const dx = diSum > 0 ? (Math.abs(plusDI - minusDI) / diSum) * 100 : 0;

    dxValues.push(dx);
    lastPlusDI = plusDI;
    lastMinusDI = minusDI;
  }

  if (dxValues.length < period) {
    const avgDx = dxValues.length > 0 ? dxValues.reduce((a, b) => a + b, 0) / dxValues.length : 0;
    return {
      adx: roundTo(avgDx, 2),
      plusDI: roundTo(lastPlusDI, 2),
      minusDI: roundTo(lastMinusDI, 2),
    };
  }

  let adx = 0;
  for (let i = 0; i < period; i += 1) {
    adx += dxValues[i];
  }
  adx /= period;

  for (let i = period; i < dxValues.length; i += 1) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  return {
    adx: roundTo(adx, 2),
    plusDI: roundTo(lastPlusDI, 2),
    minusDI: roundTo(lastMinusDI, 2),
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

  const fastEma = calculateEMA(closes, fastPeriod);
  const slowEma = calculateEMA(closes, slowPeriod);

  const macdSeries: number[] = [];
  for (let i = 0; i < closes.length; i += 1) {
    if (!Number.isNaN(fastEma[i]) && !Number.isNaN(slowEma[i])) {
      macdSeries.push(fastEma[i] - slowEma[i]);
    }
  }

  if (macdSeries.length < signalPeriod + 1) {
    const lastMacd = macdSeries[macdSeries.length - 1] ?? 0;
    return { macdLine: lastMacd, signalLine: lastMacd, histogram: 0, prevHistogram: 0 };
  }

  const signalEma = calculateEMA(macdSeries, signalPeriod);
  const lastIdx = macdSeries.length - 1;
  const prevIdx = lastIdx - 1;

  const macdLine = macdSeries[lastIdx];
  const signalLine = signalEma[lastIdx];
  const prevSignalLine = signalEma[prevIdx];
  const histogram = macdLine - signalLine;
  const prevHistogram = macdSeries[prevIdx] - prevSignalLine;

  return {
    macdLine: roundTo(macdLine, 6),
    signalLine: roundTo(signalLine, 6),
    histogram: roundTo(histogram, 6),
    prevHistogram: roundTo(prevHistogram, 6),
  };
}

export function calculateVolumeRatio(candles: Candle[], period = 20): number {
  if (candles.length < 2) {
    return 1;
  }
  const historyEnd = candles.length - 1;
  const historyStart = Math.max(0, historyEnd - period);
  const slice = candles.slice(historyStart, historyEnd);
  if (slice.length === 0) {
    return 1;
  }
  const avgVol = slice.reduce((sum, c) => sum + c.volume, 0) / slice.length;
  if (avgVol <= 0) {
    return 1;
  }
  return roundTo(candles[candles.length - 1].volume / avgVol, 3);
}

export function computeIndicatorSnapshot(candles: Candle[]): IndicatorSnapshot {
  if (candles.length < 50) {
    throw new Error(`At least 50 candles are required to compute indicators (received ${candles.length})`);
  }

  const closes = candles.map((c) => c.close);
  const lastIdx = closes.length - 1;
  const price = closes[lastIdx];

  const ema9Arr = calculateEMA(closes, 9);
  const ema21Arr = calculateEMA(closes, 21);
  const ema50Arr = calculateEMA(closes, 50);
  const ema200Arr = calculateEMA(closes, Math.min(200, closes.length));
  const rsiArr = calculateRSISeries(closes, 14);
  const atr = calculateATR(candles, 14);
  const bollinger = calculateBollingerBands(closes, 20, 2);
  const macd = calculateMACD(closes, 12, 26, 9);
  const adx = calculateADX(candles, 14);
  const volumeRatio = calculateVolumeRatio(candles, 20);

  const rsi = Number.isNaN(rsiArr[lastIdx]) ? 50 : rsiArr[lastIdx];
  const prevRsi = Number.isNaN(rsiArr[lastIdx - 1]) ? rsi : rsiArr[lastIdx - 1];
  const atrPct = price > 0 ? (atr / price) * 100 : 0;

  return {
    price: roundTo(price, 6),
    ema9: roundTo(ema9Arr[lastIdx], 6),
    ema21: roundTo(ema21Arr[lastIdx], 6),
    ema50: roundTo(ema50Arr[lastIdx], 6),
    ema200: roundTo(ema200Arr[lastIdx], 6),
    rsi: roundTo(rsi, 2),
    prevRsi: roundTo(prevRsi, 2),
    atr: roundTo(atr, 6),
    atrPct: roundTo(atrPct, 4),
    bollinger,
    macd,
    adx,
    volumeRatio,
  };
}
