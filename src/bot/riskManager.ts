import type {
  BotConfig,
  FuturesPosition,
  RiskEvaluation,
  TradeSide,
} from './types.ts';

function roundNum(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

const MIN_TRADABLE_NOTIONAL_USD = 1.0;
const MIN_MARGIN_CAPACITY_USD = 0.5;

export interface RiskContext {
  equityUsd: number;
  dailyStartEquityUsd: number;
  dailyRealizedPnlUsd: number;
  openPositions: FuturesPosition[];
  consecutiveLosses: number;
  cooldownTicksRemaining: number;
  config: BotConfig;
}

export function evaluateTradeRisk(params: {
  symbol: string;
  side: TradeSide;
  entryPrice: number;
  stopLoss: number;
  confidence: number;
  context: RiskContext;
}): RiskEvaluation {
  const { symbol, side, entryPrice, stopLoss, confidence, context } = params;
  const {
    equityUsd,
    dailyStartEquityUsd,
    dailyRealizedPnlUsd,
    openPositions,
    consecutiveLosses,
    cooldownTicksRemaining,
    config,
  } = context;

  const reject = (reason: string): RiskEvaluation => ({
    approved: false,
    reason,
    quantity: 0,
    notionalValue: 0,
    requiredMargin: 0,
    leverage: 1,
    riskAmountUsd: 0,
    riskPctOfEquity: 0,
    estimatedLiquidationPrice: 0,
    liquidationSafetyMultiple: 0,
  });

  if (equityUsd <= 0 || entryPrice <= 0 || stopLoss <= 0) {
    return reject('Invalid equity, entry price, or stop-loss price');
  }

  if (confidence < config.minConfidenceScore) {
    return reject(
      `Signal confidence ${confidence} is below minimum threshold ${config.minConfidenceScore}`,
    );
  }

  if (cooldownTicksRemaining > 0) {
    return reject(
      `Cooldown active for ${cooldownTicksRemaining} more cycles after consecutive losses`,
    );
  }

  if (consecutiveLosses >= config.consecutiveLossCooldownLimit) {
    return reject(
      `Consecutive loss guard triggered (${consecutiveLosses} losses >= limit ${config.consecutiveLossCooldownLimit})`,
    );
  }

  // Daily drawdown circuit breaker (includes unrealized PnL of open positions)
  const totalUnrealizedPnl = openPositions.reduce((acc, p) => acc + p.unrealizedPnlUsd, 0);
  const dailyNetPnl = dailyRealizedPnlUsd + totalUnrealizedPnl;
  const dailyDrawdownPct =
    dailyStartEquityUsd > 0 ? (-dailyNetPnl / dailyStartEquityUsd) * 100 : 0;

  if (dailyDrawdownPct >= config.maxDailyDrawdownPct) {
    return reject(
      `Daily drawdown circuit breaker active (${dailyDrawdownPct.toFixed(2)}% >= max ${config.maxDailyDrawdownPct.toFixed(2)}%)`,
    );
  }

  if (openPositions.length >= config.maxConcurrentPositions) {
    return reject(
      `Max concurrent positions reached (${openPositions.length}/${config.maxConcurrentPositions})`,
    );
  }

  if (openPositions.some((p) => p.symbol === symbol)) {
    return reject(`Position already open for ${symbol}; pyramiding disabled for minimal risk`);
  }

  // Validate stop loss direction
  if (side === 'LONG' && stopLoss >= entryPrice) {
    return reject('LONG stop loss must be strictly below entry price');
  }
  if (side === 'SHORT' && stopLoss <= entryPrice) {
    return reject('SHORT stop loss must be strictly above entry price');
  }

  const stopDistance = Math.abs(entryPrice - stopLoss);
  const stopDistancePct = (stopDistance / entryPrice) * 100;
  if (stopDistancePct < 0.15) {
    return reject('Stop loss too tight (< 0.15%), vulnerable to spread/wick noise');
  }
  if (stopDistancePct > 5.0) {
    return reject('Stop loss too wide (> 5.0%), violates minimal-risk policy');
  }

  // Margin utilization cap check
  const usedMargin = openPositions.reduce((acc, p) => acc + p.marginUsed, 0);
  const maxAllowedTotalMargin = equityUsd * (config.maxMarginUtilizationPct / 100);
  const remainingMarginCapacity = Math.max(0, maxAllowedTotalMargin - usedMargin);

  if (remainingMarginCapacity < MIN_MARGIN_CAPACITY_USD) {
    return reject('Margin utilization limit reached; insufficient free margin budget');
  }

  // Risk & margin sizing
  const riskPct = Math.min(3.0, Math.max(0.1, config.maxRiskPerTradePct));
  const maxRiskBudgetUsd = equityUsd * (riskPct / 100);
  const roundTripFeePerUnit = entryPrice * config.takerFeeRate * 2;
  const effectiveRiskPerUnit = stopDistance + roundTripFeePerUnit;
  const effectiveRiskRatio = effectiveRiskPerUnit / entryPrice;
  const maxNotionalByRisk = maxRiskBudgetUsd / effectiveRiskRatio;
  const hardMaxLeverage = Math.min(10, Math.max(1, config.maxLeverage));

  let quantity = 0;
  let notionalValue = 0;
  let leverage = 1;
  let requiredMargin = 0;

  if (config.fixedTradeMarginUsd > 0) {
    // Fixed margin per trade (e.g. 1 USDT per trade on 10 USDT account)
    const targetMargin = Math.min(config.fixedTradeMarginUsd, remainingMarginCapacity);
    const desiredNotionalAtMaxLev = targetMargin * hardMaxLeverage;

    if (desiredNotionalAtMaxLev <= maxNotionalByRisk) {
      notionalValue = roundNum(desiredNotionalAtMaxLev, 4);
      leverage = hardMaxLeverage;
      requiredMargin = roundNum(targetMargin, 4);
    } else if (maxNotionalByRisk >= targetMargin) {
      // Keep exact 1 USDT margin and reduce leverage so risk stays <= maxRiskPerTradePct
      const safeLeverage = Math.max(1, Math.floor((maxNotionalByRisk / targetMargin) * 10) / 10);
      leverage = Math.min(hardMaxLeverage, safeLeverage);
      notionalValue = roundNum(targetMargin * leverage, 4);
      requiredMargin = roundNum(targetMargin, 4);
    } else {
      // Wide SL: scale notional down below targetMargin at 1x leverage to cap risk strictly
      leverage = 1;
      notionalValue = roundNum(maxNotionalByRisk, 4);
      requiredMargin = roundNum(notionalValue, 4);
    }
    quantity = roundNum(notionalValue / entryPrice, 6);
  } else {
    const rawQuantity = maxRiskBudgetUsd / effectiveRiskPerUnit;
    quantity = roundNum(rawQuantity, 6);
    notionalValue = roundNum(quantity * entryPrice, 4);

    const minLeverageNeeded = Math.ceil(notionalValue / remainingMarginCapacity);
    leverage = Math.min(hardMaxLeverage, Math.max(1, minLeverageNeeded));
    requiredMargin = roundNum(notionalValue / leverage, 4);

    if (requiredMargin > remainingMarginCapacity) {
      const scaledNotional = remainingMarginCapacity * leverage;
      quantity = roundNum(scaledNotional / entryPrice, 6);
      notionalValue = roundNum(scaledNotional, 4);
      requiredMargin = roundNum(scaledNotional / leverage, 4);
    }
  }

  if (quantity <= 0 || notionalValue < MIN_TRADABLE_NOTIONAL_USD) {
    return reject(
      `Computed position size ($${notionalValue.toFixed(2)}) below minimum tradable notional ($${MIN_TRADABLE_NOTIONAL_USD})`,
    );
  }

  return finalizeRiskCheck({
    side,
    entryPrice,
    stopDistance,
    quantity,
    notionalValue,
    requiredMargin,
    leverage,
    equityUsd,
    effectiveRiskPerUnit,
  });
}

function finalizeRiskCheck(params: {
  side: TradeSide;
  entryPrice: number;
  stopDistance: number;
  quantity: number;
  notionalValue: number;
  requiredMargin: number;
  leverage: number;
  equityUsd: number;
  effectiveRiskPerUnit: number;
}): RiskEvaluation {
  const {
    side,
    entryPrice,
    stopDistance,
    quantity,
    notionalValue,
    requiredMargin,
    leverage,
    equityUsd,
    effectiveRiskPerUnit,
  } = params;

  // Isolated margin liquidation approximation (~0.5% maintenance margin buffer)
  const maintenanceRate = 0.005;
  const liqMoveRatio = Math.max(0.01, 1 / leverage - maintenanceRate);
  const estimatedLiquidationPrice =
    side === 'LONG'
      ? roundNum(entryPrice * (1 - liqMoveRatio), 6)
      : roundNum(entryPrice * (1 + liqMoveRatio), 6);

  const liqDistance = Math.abs(entryPrice - estimatedLiquidationPrice);
  const liquidationSafetyMultiple = roundNum(liqDistance / stopDistance, 2);

  // Reject if liquidation is dangerously close to stop loss (< 2.0x stop distance)
  if (liquidationSafetyMultiple < 2.0) {
    return {
      approved: false,
      reason: `Liquidation buffer too small (${liquidationSafetyMultiple}x stop distance < 2.0x minimum)`,
      quantity: 0,
      notionalValue: 0,
      requiredMargin: 0,
      leverage,
      riskAmountUsd: 0,
      riskPctOfEquity: 0,
      estimatedLiquidationPrice,
      liquidationSafetyMultiple,
    };
  }

  const riskAmountUsd = roundNum(quantity * effectiveRiskPerUnit, 4);
  const riskPctOfEquity = roundNum((riskAmountUsd / equityUsd) * 100, 3);

  return {
    approved: true,
    reason: 'Approved by minimal-risk guardrails',
    quantity,
    notionalValue,
    requiredMargin,
    leverage,
    riskAmountUsd,
    riskPctOfEquity,
    estimatedLiquidationPrice,
    liquidationSafetyMultiple,
  };
}
