import {
  closePositionAtPrice,
  computePerformanceStats,
  createPositionFromRisk,
  stepPositionWithCandle,
} from './positionManager.ts';
import { evaluateTradeRisk } from './riskManager.ts';
import { analyzeConfluenceSignal } from './strategy.ts';
import type {
  BacktestReport,
  BotConfig,
  Candle,
  ClosedTrade,
  FuturesPosition,
} from './types.ts';

export function runBacktest(params: {
  symbol: string;
  candles: Candle[];
  config: BotConfig;
}): BacktestReport {
  const { symbol, candles, config } = params;
  if (candles.length < 220) {
    throw new Error(`Backtest requires at least 220 candles (received ${candles.length})`);
  }

  let equity = config.initialBalance;
  let peakEquity = equity;
  let maxDrawdownPct = 0;

  let dailyBucket = '';
  let dailyStartEquity = equity;
  let dailyRealizedPnl = 0;
  let consecutiveLosses = 0;
  let cooldownTicks = 0;

  let openPosition: FuturesPosition | null = null;
  const trades: ClosedTrade[] = [];
  let signalsEvaluated = 0;
  let signalsTaken = 0;

  const warmup = 200;

  for (let i = warmup; i < candles.length; i += 1) {
    const candle = candles[i];
    const dayKey = new Date(candle.timestamp).toISOString().slice(0, 10);
    if (dayKey !== dailyBucket) {
      dailyBucket = dayKey;
      dailyStartEquity = equity;
      dailyRealizedPnl = 0;
    }

    // 1. Update open position with current candle
    if (openPosition) {
      const step = stepPositionWithCandle({
        position: openPosition,
        candle,
        config,
      });
      equity += step.realizedDeltaUsd;
      dailyRealizedPnl += step.realizedDeltaUsd;

      if (step.closedTrade) {
        const closed = {
          ...step.closedTrade,
          returnOnEquityPct:
            equity > 0 ? Math.round((step.closedTrade.netPnlUsd / equity) * 10000) / 100 : 0,
        };
        trades.push(closed);
        if (closed.netPnlUsd <= 0) {
          consecutiveLosses += 1;
          if (consecutiveLosses >= config.consecutiveLossCooldownLimit) {
            cooldownTicks = 4;
          }
        } else {
          consecutiveLosses = 0;
        }
        openPosition = null;
      } else {
        openPosition = step.updatedPosition;
      }
    }

    // Track equity & drawdown including unrealized PnL
    const currentTotalEquity = equity + (openPosition?.unrealizedPnlUsd ?? 0);
    if (currentTotalEquity > peakEquity) {
      peakEquity = currentTotalEquity;
    }
    const dd = peakEquity > 0 ? ((peakEquity - currentTotalEquity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) {
      maxDrawdownPct = dd;
    }

    if (cooldownTicks > 0) {
      cooldownTicks -= 1;
    }

    // 2. Evaluate new signal only if flat
    if (!openPosition && i < candles.length - 1) {
      const windowSlice = candles.slice(Math.max(0, i - 240), i + 1);
      const signal = analyzeConfluenceSignal({
        symbol,
        candles: windowSlice,
        config,
      });
      signalsEvaluated += 1;

      if (
        signal.action !== 'HOLD' &&
        signal.stopLoss !== null &&
        signal.takeProfit1 !== null &&
        signal.takeProfit2 !== null
      ) {
        const risk = evaluateTradeRisk({
          symbol,
          side: signal.action,
          entryPrice: signal.entryPrice,
          stopLoss: signal.stopLoss,
          confidence: signal.confidence,
          context: {
            equityUsd: equity,
            dailyStartEquityUsd: dailyStartEquity,
            dailyRealizedPnlUsd: dailyRealizedPnl,
            openPositions: [],
            consecutiveLosses,
            cooldownTicksRemaining: cooldownTicks,
            config,
          },
        });

        if (risk.approved) {
          const { position, entryFeeUsd } = createPositionFromRisk({
            symbol,
            side: signal.action,
            mode: 'PAPER',
            entryPrice: signal.entryPrice,
            stopLoss: signal.stopLoss,
            takeProfit1: signal.takeProfit1,
            takeProfit2: signal.takeProfit2,
            atr: signal.atr,
            confidence: signal.confidence,
            risk,
            config,
            timestampIso: new Date(candle.timestamp).toISOString(),
          });
          equity -= entryFeeUsd;
          dailyRealizedPnl -= entryFeeUsd;
          openPosition = position;
          signalsTaken += 1;
        }
      }
    }
  }

  // Close any open position at final candle close
  if (openPosition) {
    const lastCandle = candles[candles.length - 1];
    const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
      position: openPosition,
      exitPrice: lastCandle.close,
      exitReason: 'MANUAL_CLOSE',
      feeRate: config.takerFeeRate,
      closedAtIso: new Date(lastCandle.timestamp).toISOString(),
    });
    equity += cashDeltaUsd;
    trades.push({
      ...closedTrade,
      returnOnEquityPct:
        equity > 0 ? Math.round((closedTrade.netPnlUsd / equity) * 10000) / 100 : 0,
    });
  }

  const finalBalance = Math.round(equity * 10000) / 10000;
  const totalReturnPct =
    config.initialBalance > 0
      ? Math.round(((finalBalance - config.initialBalance) / config.initialBalance) * 10000) / 100
      : 0;
  const stats = computePerformanceStats(trades, config.initialBalance, maxDrawdownPct);

  return {
    symbol,
    candlesTested: candles.length - warmup,
    initialBalance: config.initialBalance,
    finalBalance,
    totalReturnPct,
    stats,
    signalsEvaluated,
    signalsTaken,
    selectivityPct:
      signalsEvaluated > 0
        ? Math.round((signalsTaken / signalsEvaluated) * 10000) / 100
        : 0,
    trades,
  };
}
