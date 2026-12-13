import crypto from 'node:crypto';
import type {
  BotConfig,
  Candle,
  ClosedTrade,
  ExchangeMode,
  FuturesPosition,
  PerformanceStats,
  RiskEvaluation,
  TradeSide,
} from './types.ts';

function roundUsd(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function roundPrice(value: number): number {
  if (value >= 1000) return Math.round(value * 100) / 100;
  if (value >= 1) return Math.round(value * 10000) / 10000;
  return Math.round(value * 1000000) / 1000000;
}

export function createPositionFromRisk(params: {
  symbol: string;
  side: TradeSide;
  mode: ExchangeMode;
  entryPrice: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  atr: number;
  confidence: number;
  risk: RiskEvaluation;
  config: BotConfig;
  timestampIso: string;
  exchangeOrderId?: string;
}): { position: FuturesPosition; entryFeeUsd: number } {
  const {
    symbol,
    side,
    mode,
    entryPrice,
    stopLoss,
    takeProfit1,
    takeProfit2,
    atr,
    confidence,
    risk,
    config,
    timestampIso,
    exchangeOrderId,
  } = params;

  const entryFeeUsd = roundUsd(risk.quantity * entryPrice * config.takerFeeRate);

  const position: FuturesPosition = {
    id: `pos_${crypto.randomUUID().slice(0, 8)}`,
    symbol,
    side,
    mode,
    entryPrice,
    currentPrice: entryPrice,
    initialQuantity: risk.quantity,
    remainingQuantity: risk.quantity,
    leverage: risk.leverage,
    marginUsed: risk.requiredMargin,
    stopLoss,
    initialStopLoss: stopLoss,
    takeProfit1,
    takeProfit2,
    tp1Hit: false,
    breakevenActive: false,
    trailingStopPrice: null,
    highestPrice: entryPrice,
    lowestPrice: entryPrice,
    atrAtEntry: atr,
    realizedPnlUsd: -entryFeeUsd,
    unrealizedPnlUsd: 0,
    feesPaidUsd: entryFeeUsd,
    confidenceAtEntry: confidence,
    openedAt: timestampIso,
    exchangeOrderId,
  };

  return { position, entryFeeUsd };
}

export function computeUnrealizedPnl(position: FuturesPosition, markPrice: number): number {
  const diff =
    position.side === 'LONG'
      ? markPrice - position.entryPrice
      : position.entryPrice - markPrice;
  return roundUsd(diff * position.remainingQuantity);
}

export function closePositionAtPrice(params: {
  position: FuturesPosition;
  exitPrice: number;
  exitReason: ClosedTrade['exitReason'];
  feeRate: number;
  closedAtIso: string;
}): { closedTrade: ClosedTrade; cashDeltaUsd: number } {
  const { position, exitPrice, exitReason, feeRate, closedAtIso } = params;

  const priceDiff =
    position.side === 'LONG'
      ? exitPrice - position.entryPrice
      : position.entryPrice - exitPrice;
  const remainingGrossPnl = priceDiff * position.remainingQuantity;
  const exitFee = position.remainingQuantity * exitPrice * feeRate;

  const totalFees = roundUsd(position.feesPaidUsd + exitFee);
  // position.realizedPnlUsd already tracks (TP1 gross - entry fee - TP1 fee)
  const netPnlUsd = roundUsd(position.realizedPnlUsd + remainingGrossPnl - exitFee);
  const grossPnlUsd = roundUsd(netPnlUsd + totalFees);
  const cashDeltaUsd = roundUsd(remainingGrossPnl - exitFee);
  const returnOnMarginPct =
    position.marginUsed > 0 ? roundUsd((netPnlUsd / position.marginUsed) * 100) : 0;

  const closedTrade: ClosedTrade = {
    id: position.id,
    symbol: position.symbol,
    side: position.side,
    mode: position.mode,
    entryPrice: position.entryPrice,
    exitPrice: roundPrice(exitPrice),
    quantity: position.initialQuantity,
    leverage: position.leverage,
    grossPnlUsd,
    feesPaidUsd: totalFees,
    netPnlUsd,
    returnOnMarginPct,
    returnOnEquityPct: 0,
    tp1Hit: position.tp1Hit,
    exitReason,
    confidenceAtEntry: position.confidenceAtEntry,
    openedAt: position.openedAt,
    closedAt: closedAtIso,
  };

  return { closedTrade, cashDeltaUsd };
}

export function stepPositionWithCandle(params: {
  position: FuturesPosition;
  candle: Candle;
  config: BotConfig;
}): {
  updatedPosition: FuturesPosition | null;
  closedTrade: ClosedTrade | null;
  realizedDeltaUsd: number;
} {
  const { position, candle, config } = params;
  const pos: FuturesPosition = { ...position };
  const barIso = new Date(candle.timestamp).toISOString();

  pos.highestPrice = Math.max(pos.highestPrice, candle.high);
  pos.lowestPrice = Math.min(pos.lowestPrice, candle.low);
  pos.currentPrice = candle.close;

  let realizedDeltaUsd = 0;

  if (pos.side === 'LONG') {
    // 1. Check stop loss hit first (conservative execution)
    if (candle.low <= pos.stopLoss) {
      const reason: ClosedTrade['exitReason'] = !pos.tp1Hit
        ? 'STOP_LOSS'
        : pos.trailingStopPrice !== null && pos.stopLoss >= pos.trailingStopPrice
          ? 'TRAILING_STOP'
          : 'BREAKEVEN_STOP';

      const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
        position: pos,
        exitPrice: pos.stopLoss,
        exitReason: reason,
        feeRate: config.takerFeeRate,
        closedAtIso: barIso,
      });
      return {
        updatedPosition: null,
        closedTrade,
        realizedDeltaUsd: roundUsd(realizedDeltaUsd + cashDeltaUsd),
      };
    }

    // 2. Check TP1 partial take-profit + breakeven SL shift
    if (!pos.tp1Hit && candle.high >= pos.takeProfit1) {
      const closeQty = Math.round(pos.initialQuantity * config.tp1CloseRatio * 1_000_000) / 1_000_000;
      const tp1Gross = (pos.takeProfit1 - pos.entryPrice) * closeQty;
      const tp1Fee = closeQty * pos.takeProfit1 * config.makerFeeRate;
      const tp1Net = tp1Gross - tp1Fee;

      pos.remainingQuantity = Math.max(0, Math.round((pos.remainingQuantity - closeQty) * 1_000_000) / 1_000_000);
      pos.realizedPnlUsd = roundUsd(pos.realizedPnlUsd + tp1Net);
      pos.feesPaidUsd = roundUsd(pos.feesPaidUsd + tp1Fee);
      pos.tp1Hit = true;
      pos.breakevenActive = true;
      // Lock in small fee-adjusted breakeven buffer
      pos.stopLoss = roundPrice(pos.entryPrice * (1 + config.takerFeeRate * 2.5));
      realizedDeltaUsd = roundUsd(realizedDeltaUsd + tp1Net);
    }

    // 3. Check TP2 full target
    if (pos.remainingQuantity > 0 && candle.high >= pos.takeProfit2) {
      const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
        position: pos,
        exitPrice: pos.takeProfit2,
        exitReason: 'TP2_FULL',
        feeRate: config.makerFeeRate,
        closedAtIso: barIso,
      });
      return {
        updatedPosition: null,
        closedTrade,
        realizedDeltaUsd: roundUsd(realizedDeltaUsd + cashDeltaUsd),
      };
    }

    // 4. Advance trailing stop once TP1 is hit
    if (pos.tp1Hit) {
      const trailCandidate = roundPrice(
        pos.highestPrice - pos.atrAtEntry * config.trailingAtrMultiplier,
      );
      if (trailCandidate > pos.stopLoss) {
        pos.stopLoss = trailCandidate;
        pos.trailingStopPrice = trailCandidate;
      }
    }
  } else {
    // SHORT position management
    if (candle.high >= pos.stopLoss) {
      const reason: ClosedTrade['exitReason'] = !pos.tp1Hit
        ? 'STOP_LOSS'
        : pos.trailingStopPrice !== null && pos.stopLoss <= pos.trailingStopPrice
          ? 'TRAILING_STOP'
          : 'BREAKEVEN_STOP';

      const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
        position: pos,
        exitPrice: pos.stopLoss,
        exitReason: reason,
        feeRate: config.takerFeeRate,
        closedAtIso: barIso,
      });
      return {
        updatedPosition: null,
        closedTrade,
        realizedDeltaUsd: roundUsd(realizedDeltaUsd + cashDeltaUsd),
      };
    }

    if (!pos.tp1Hit && candle.low <= pos.takeProfit1) {
      const closeQty = Math.round(pos.initialQuantity * config.tp1CloseRatio * 1_000_000) / 1_000_000;
      const tp1Gross = (pos.entryPrice - pos.takeProfit1) * closeQty;
      const tp1Fee = closeQty * pos.takeProfit1 * config.makerFeeRate;
      const tp1Net = tp1Gross - tp1Fee;

      pos.remainingQuantity = Math.max(0, Math.round((pos.remainingQuantity - closeQty) * 1_000_000) / 1_000_000);
      pos.realizedPnlUsd = roundUsd(pos.realizedPnlUsd + tp1Net);
      pos.feesPaidUsd = roundUsd(pos.feesPaidUsd + tp1Fee);
      pos.tp1Hit = true;
      pos.breakevenActive = true;
      pos.stopLoss = roundPrice(pos.entryPrice * (1 - config.takerFeeRate * 2.5));
      realizedDeltaUsd = roundUsd(realizedDeltaUsd + tp1Net);
    }

    if (pos.remainingQuantity > 0 && candle.low <= pos.takeProfit2) {
      const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
        position: pos,
        exitPrice: pos.takeProfit2,
        exitReason: 'TP2_FULL',
        feeRate: config.makerFeeRate,
        closedAtIso: barIso,
      });
      return {
        updatedPosition: null,
        closedTrade,
        realizedDeltaUsd: roundUsd(realizedDeltaUsd + cashDeltaUsd),
      };
    }

    if (pos.tp1Hit) {
      const trailCandidate = roundPrice(
        pos.lowestPrice + pos.atrAtEntry * config.trailingAtrMultiplier,
      );
      if (trailCandidate < pos.stopLoss) {
        pos.stopLoss = trailCandidate;
        pos.trailingStopPrice = trailCandidate;
      }
    }
  }

  pos.unrealizedPnlUsd = computeUnrealizedPnl(pos, candle.close);
  return {
    updatedPosition: pos,
    closedTrade: null,
    realizedDeltaUsd,
  };
}

export function computePerformanceStats(
  trades: ClosedTrade[],
  initialBalance: number,
  maxDrawdownPct = 0,
): PerformanceStats {
  const totalTrades = trades.length;
  if (totalTrades === 0) {
    return {
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      breakevenOrTp1Trades: 0,
      winRatePct: 0,
      profitFactor: 0,
      totalNetPnlUsd: 0,
      totalFeesUsd: 0,
      maxDrawdownPct: roundUsd(maxDrawdownPct),
      expectancyUsd: 0,
      avgWinUsd: 0,
      avgLossUsd: 0,
    };
  }

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd <= 0);
  const tp1Protected = trades.filter((t) => t.tp1Hit);

  const grossProfit = wins.reduce((sum, t) => sum + t.netPnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.netPnlUsd, 0));
  const totalNetPnlUsd = roundUsd(trades.reduce((sum, t) => sum + t.netPnlUsd, 0));
  const totalFeesUsd = roundUsd(trades.reduce((sum, t) => sum + t.feesPaidUsd, 0));

  let peak = initialBalance;
  let running = initialBalance;
  let computedMaxDd = maxDrawdownPct;
  for (const t of trades) {
    running += t.netPnlUsd;
    if (running > peak) peak = running;
    const dd = peak > 0 ? ((peak - running) / peak) * 100 : 0;
    if (dd > computedMaxDd) computedMaxDd = dd;
  }

  const winRatePct = roundUsd((wins.length / totalTrades) * 100);
  const profitFactor =
    grossLoss > 0 ? roundUsd(grossProfit / grossLoss) : grossProfit > 0 ? 99.99 : 0;

  return {
    totalTrades,
    winningTrades: wins.length,
    losingTrades: losses.length,
    breakevenOrTp1Trades: tp1Protected.length,
    winRatePct,
    profitFactor,
    totalNetPnlUsd,
    totalFeesUsd,
    maxDrawdownPct: roundUsd(computedMaxDd),
    expectancyUsd: roundUsd(totalNetPnlUsd / totalTrades),
    avgWinUsd: wins.length > 0 ? roundUsd(grossProfit / wins.length) : 0,
    avgLossUsd: losses.length > 0 ? roundUsd(grossLoss / losses.length) : 0,
  };
}
