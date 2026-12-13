export type TradeSide = 'LONG' | 'SHORT';
export type SignalAction = 'LONG' | 'SHORT' | 'HOLD';
export type ExchangeMode = 'PAPER' | 'TESTNET' | 'LIVE';
export type Timeframe = '5m' | '15m' | '1h' | '4h';
export type MarketRegime = 'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'HIGH_VOLATILITY';

export interface Candle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface BotConfig {
  symbols: string[];
  timeframe: Timeframe;
  pollIntervalMs: number;
  initialBalance: number;
  fixedTradeMarginUsd: number;
  maxRiskPerTradePct: number;
  maxDailyDrawdownPct: number;
  maxLeverage: number;
  maxConcurrentPositions: number;
  maxMarginUtilizationPct: number;
  minConfidenceScore: number;
  adxTrendThreshold: number;
  maxVolatilityPct: number;
  stopLossAtrMultiplier: number;
  tp1AtrMultiplier: number;
  tp2AtrMultiplier: number;
  tp1CloseRatio: number;
  trailingAtrMultiplier: number;
  consecutiveLossCooldownLimit: number;
  takerFeeRate: number;
  makerFeeRate: number;
  fundingRateLimitPct: number;
}

export interface BollingerBands {
  upper: number;
  middle: number;
  lower: number;
  percentB: number;
  bandwidthPct: number;
}

export interface MacdSnapshot {
  macdLine: number;
  signalLine: number;
  histogram: number;
  prevHistogram: number;
}

export interface AdxSnapshot {
  adx: number;
  plusDI: number;
  minusDI: number;
}

export interface SupertrendSnapshot {
  value: number;
  direction: 1 | -1;
}

export interface PerfectOrderSnapshot {
  type: 'bullish' | 'bearish' | 'none';
  strength: number;
}

export interface IndicatorSnapshot {
  price: number;
  ema9: number;
  ema21: number;
  ema50: number;
  ema200: number;
  rsi: number;
  prevRsi: number;
  atr: number;
  atrPct: number;
  bollinger: BollingerBands;
  macd: MacdSnapshot;
  adx: AdxSnapshot;
  supertrend: SupertrendSnapshot;
  choppinessIndex: number;
  perfectOrder: PerfectOrderSnapshot;
  trendcraftScore: number;
  volumeRatio: number;
}

export interface ConfluenceFactor {
  name: string;
  passed: boolean;
  score: number;
  maxScore: number;
  detail: string;
}

export interface ConfluenceSignal {
  symbol: string;
  strategyEngine: 'trendcraft-confluence';
  action: SignalAction;
  confidence: number;
  regime: MarketRegime;
  entryPrice: number;
  stopLoss: number | null;
  takeProfit1: number | null;
  takeProfit2: number | null;
  riskRewardRatio: number;
  atr: number;
  fundingRatePct: number;
  reasons: string[];
  rejectedReasons: string[];
  factors: ConfluenceFactor[];
  indicators: IndicatorSnapshot;
  generatedAt: string;
}

export interface RiskEvaluation {
  approved: boolean;
  reason: string;
  quantity: number;
  notionalValue: number;
  requiredMargin: number;
  leverage: number;
  riskAmountUsd: number;
  riskPctOfEquity: number;
  estimatedLiquidationPrice: number;
  liquidationSafetyMultiple: number;
}

export interface FuturesPosition {
  id: string;
  symbol: string;
  side: TradeSide;
  mode: ExchangeMode;
  entryPrice: number;
  currentPrice: number;
  initialQuantity: number;
  remainingQuantity: number;
  leverage: number;
  marginUsed: number;
  stopLoss: number;
  initialStopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  tp1Hit: boolean;
  breakevenActive: boolean;
  trailingStopPrice: number | null;
  highestPrice: number;
  lowestPrice: number;
  atrAtEntry: number;
  realizedPnlUsd: number;
  unrealizedPnlUsd: number;
  feesPaidUsd: number;
  confidenceAtEntry: number;
  openedAt: string;
  exchangeOrderId?: string;
}

export interface ClosedTrade {
  id: string;
  symbol: string;
  side: TradeSide;
  mode: ExchangeMode;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  leverage: number;
  grossPnlUsd: number;
  feesPaidUsd: number;
  netPnlUsd: number;
  returnOnMarginPct: number;
  returnOnEquityPct: number;
  tp1Hit: boolean;
  exitReason: 'TP2_FULL' | 'TRAILING_STOP' | 'BREAKEVEN_STOP' | 'STOP_LOSS' | 'MANUAL_CLOSE';
  confidenceAtEntry: number;
  openedAt: string;
  closedAt: string;
}

export interface PerformanceStats {
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  breakevenOrTp1Trades: number;
  winRatePct: number;
  profitFactor: number;
  totalNetPnlUsd: number;
  totalFeesUsd: number;
  maxDrawdownPct: number;
  expectancyUsd: number;
  avgWinUsd: number;
  avgLossUsd: number;
}

export interface TrendCraftBenchmarkSummary {
  trades: number;
  winRatePct: number;
  profitFactor: number;
  robustnessGrade: string;
  robustnessScore: number;
}

export interface BacktestReport {
  symbol: string;
  strategyEngine: 'trendcraft-confluence';
  candlesTested: number;
  initialBalance: number;
  finalBalance: number;
  totalReturnPct: number;
  stats: PerformanceStats;
  signalsEvaluated: number;
  signalsTaken: number;
  selectivityPct: number;
  trendcraftBenchmark: TrendCraftBenchmarkSummary | null;
  trades: ClosedTrade[];
}
