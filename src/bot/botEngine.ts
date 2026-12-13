import { resolveExchangeMode, submitFuturesOrder } from './exchangeAdapter.ts';
import {
  ALLOWED_SYMBOL_REGEX,
  DEFAULT_BOT_CONFIG,
  fetchBitgetMarketData,
  generateSyntheticCandles,
  normalizeCanonicalSymbol,
  toBitgetCcxtSymbol,
} from './marketData.ts';
import {
  closePositionAtPrice,
  computePerformanceStats,
  createPositionFromRisk,
  stepPositionWithCandle,
} from './positionManager.ts';
import { evaluateTradeRisk } from './riskManager.ts';
import { analyzeConfluenceSignal } from './strategy.ts';
import type {
  BotConfig,
  Candle,
  ClosedTrade,
  ConfluenceSignal,
  FuturesPosition,
  RiskEvaluation,
  Timeframe,
  TradeSide,
} from './types.ts';

function roundUsd(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export class TradingBotEngine {
  private config: BotConfig;
  private running = false;
  private equityUsd: number;
  private dailyStartEquityUsd: number;
  private dailyRealizedPnlUsd = 0;
  private peakEquityUsd: number;
  private maxDrawdownPct = 0;
  private consecutiveLosses = 0;
  private cooldownTicksRemaining = 0;
  private tickCounter = 0;
  private openPositions: FuturesPosition[] = [];
  private closedTrades: ClosedTrade[] = [];
  private lastSignals: Record<string, ConfluenceSignal> = {};
  private candlesBySymbol = new Map<string, Candle[]>();
  private lastUpdatedAt = new Date().toISOString();

  constructor(initialConfig: Partial<BotConfig> = {}) {
    this.config = { ...DEFAULT_BOT_CONFIG, ...initialConfig };
    this.equityUsd = this.config.initialBalance;
    this.dailyStartEquityUsd = this.config.initialBalance;
    this.peakEquityUsd = this.config.initialBalance;

    for (const symbol of this.config.symbols) {
      this.candlesBySymbol.set(
        symbol,
        generateSyntheticCandles({
          symbol,
          count: 280,
          timeframe: this.config.timeframe,
          regime: 'UPTREND_PULLBACK',
        }),
      );
    }
  }

  private getOrCreateCandles(symbol: string): Candle[] {
    const existing = this.candlesBySymbol.get(symbol);
    if (existing && existing.length >= 60) {
      return existing;
    }
    const created = generateSyntheticCandles({
      symbol,
      count: 280,
      timeframe: this.config.timeframe,
      regime: 'MIXED_REALISTIC',
    });
    this.candlesBySymbol.set(symbol, created);
    return created;
  }

  private getRiskContext() {
    return {
      equityUsd: this.equityUsd,
      dailyStartEquityUsd: this.dailyStartEquityUsd,
      dailyRealizedPnlUsd: this.dailyRealizedPnlUsd,
      openPositions: this.openPositions,
      consecutiveLosses: this.consecutiveLosses,
      cooldownTicksRemaining: this.cooldownTicksRemaining,
      config: this.config,
    };
  }

  private updateDrawdownMetrics(): void {
    const unrealized = this.openPositions.reduce((sum, p) => sum + p.unrealizedPnlUsd, 0);
    const totalEquity = this.equityUsd + unrealized;
    if (totalEquity > this.peakEquityUsd) {
      this.peakEquityUsd = totalEquity;
    }
    if (this.peakEquityUsd > 0) {
      const dd = ((this.peakEquityUsd - totalEquity) / this.peakEquityUsd) * 100;
      if (dd > this.maxDrawdownPct) {
        this.maxDrawdownPct = Math.round(dd * 100) / 100;
      }
    }
  }

  public getConfig(): BotConfig {
    return { ...this.config, symbols: [...this.config.symbols] };
  }

  public updateConfig(patch: Partial<BotConfig>): BotConfig {
    const next = { ...this.config };

    if (patch.symbols !== undefined) {
      if (!Array.isArray(patch.symbols) || patch.symbols.length === 0 || patch.symbols.length > 10) {
        throw new Error('symbols must be a non-empty array of up to 10 USDT futures pairs');
      }
      const cleaned = patch.symbols.map((s) => normalizeCanonicalSymbol(String(s)));
      next.symbols = Array.from(new Set(cleaned));
    }

    if (patch.timeframe !== undefined) {
      const allowedTf: Timeframe[] = ['5m', '15m', '1h', '4h'];
      if (!allowedTf.includes(patch.timeframe)) {
        throw new Error(`Invalid timeframe: ${patch.timeframe}`);
      }
      next.timeframe = patch.timeframe;
    }

    if (patch.fixedTradeMarginUsd !== undefined) {
      if (
        typeof patch.fixedTradeMarginUsd !== 'number' ||
        !Number.isFinite(patch.fixedTradeMarginUsd) ||
        patch.fixedTradeMarginUsd < 0 ||
        patch.fixedTradeMarginUsd > this.equityUsd * 0.5
      ) {
        throw new Error('fixedTradeMarginUsd must be between 0 and 50% of current equity');
      }
      next.fixedTradeMarginUsd = patch.fixedTradeMarginUsd;
    }

    if (patch.initialBalance !== undefined) {
      if (
        typeof patch.initialBalance !== 'number' ||
        !Number.isFinite(patch.initialBalance) ||
        patch.initialBalance < 5
      ) {
        throw new Error('initialBalance must be at least 5 USDT');
      }
      if (this.openPositions.length > 0) {
        throw new Error('Close all open positions before resetting initialBalance');
      }
      next.initialBalance = patch.initialBalance;
      this.equityUsd = patch.initialBalance;
      this.dailyStartEquityUsd = patch.initialBalance;
      this.peakEquityUsd = patch.initialBalance;
      this.dailyRealizedPnlUsd = 0;
      this.maxDrawdownPct = 0;
    }

    if (patch.maxRiskPerTradePct !== undefined) {
      if (patch.maxRiskPerTradePct < 0.1 || patch.maxRiskPerTradePct > 3.0) {
        throw new Error('maxRiskPerTradePct must be between 0.1 and 3.0 for minimal risk');
      }
      next.maxRiskPerTradePct = patch.maxRiskPerTradePct;
    }

    if (patch.maxDailyDrawdownPct !== undefined) {
      if (patch.maxDailyDrawdownPct < 0.5 || patch.maxDailyDrawdownPct > 5.0) {
        throw new Error('maxDailyDrawdownPct must be between 0.5 and 5.0');
      }
      next.maxDailyDrawdownPct = patch.maxDailyDrawdownPct;
    }

    if (patch.maxLeverage !== undefined) {
      if (patch.maxLeverage < 1 || patch.maxLeverage > 10) {
        throw new Error('maxLeverage must be between 1 and 10');
      }
      next.maxLeverage = Math.floor(patch.maxLeverage);
    }

    if (patch.maxConcurrentPositions !== undefined) {
      if (patch.maxConcurrentPositions < 1 || patch.maxConcurrentPositions > 5) {
        throw new Error('maxConcurrentPositions must be between 1 and 5');
      }
      next.maxConcurrentPositions = Math.floor(patch.maxConcurrentPositions);
    }

    if (patch.maxMarginUtilizationPct !== undefined) {
      if (patch.maxMarginUtilizationPct < 5 || patch.maxMarginUtilizationPct > 50) {
        throw new Error('maxMarginUtilizationPct must be between 5 and 50');
      }
      next.maxMarginUtilizationPct = patch.maxMarginUtilizationPct;
    }

    if (patch.minConfidenceScore !== undefined) {
      if (patch.minConfidenceScore < 65 || patch.minConfidenceScore > 95) {
        throw new Error('minConfidenceScore must be between 65 and 95');
      }
      next.minConfidenceScore = patch.minConfidenceScore;
    }

    if (patch.adxTrendThreshold !== undefined) {
      if (patch.adxTrendThreshold < 12 || patch.adxTrendThreshold > 35) {
        throw new Error('adxTrendThreshold must be between 12 and 35');
      }
      next.adxTrendThreshold = patch.adxTrendThreshold;
    }

    if (patch.maxVolatilityPct !== undefined) {
      if (patch.maxVolatilityPct < 0.5 || patch.maxVolatilityPct > 6.0) {
        throw new Error('maxVolatilityPct must be between 0.5 and 6.0');
      }
      next.maxVolatilityPct = patch.maxVolatilityPct;
    }

    this.config = next;
    for (const sym of this.config.symbols) {
      this.getOrCreateCandles(sym);
    }
    this.lastUpdatedAt = new Date().toISOString();
    return this.getConfig();
  }

  public start(resetCircuitBreaker = false): { running: boolean; message: string } {
    if (resetCircuitBreaker) {
      this.dailyStartEquityUsd = this.equityUsd;
      this.dailyRealizedPnlUsd = 0;
      this.consecutiveLosses = 0;
      this.cooldownTicksRemaining = 0;
    }
    this.running = true;
    this.lastUpdatedAt = new Date().toISOString();
    return {
      running: this.running,
      message: resetCircuitBreaker
        ? 'Autonomous trading bot started and daily risk counters reset'
        : 'Autonomous trading bot started',
    };
  }

  public stop(): { running: boolean; message: string } {
    this.running = false;
    this.lastUpdatedAt = new Date().toISOString();
    return { running: this.running, message: 'Autonomous trading bot paused' };
  }

  public getStatus() {
    const unrealizedPnlUsd = roundUsd(
      this.openPositions.reduce((sum, p) => sum + p.unrealizedPnlUsd, 0),
    );
    const usedMarginUsd = roundUsd(
      this.openPositions.reduce((sum, p) => sum + p.marginUsed, 0),
    );
    const totalEquityUsd = roundUsd(this.equityUsd + unrealizedPnlUsd);
    const dailyNetPnlUsd = roundUsd(this.dailyRealizedPnlUsd + unrealizedPnlUsd);
    const dailyDrawdownPct =
      this.dailyStartEquityUsd > 0
        ? Math.max(0, Math.round((-dailyNetPnlUsd / this.dailyStartEquityUsd) * 10000) / 100)
        : 0;
    const circuitBreakerActive =
      dailyDrawdownPct >= this.config.maxDailyDrawdownPct ||
      this.consecutiveLosses >= this.config.consecutiveLossCooldownLimit ||
      this.cooldownTicksRemaining > 0;

    return {
      status: this.running ? 'RUNNING' : 'PAUSED',
      mode: resolveExchangeMode(),
      marketDataProvider: 'bitget-ccxt',
      tickCounter: this.tickCounter,
      account: {
        realizedBalanceUsd: roundUsd(this.equityUsd),
        unrealizedPnlUsd,
        totalEquityUsd,
        usedMarginUsd,
        freeMarginUsd: roundUsd(Math.max(0, totalEquityUsd - usedMarginUsd)),
        dailyNetPnlUsd,
        dailyDrawdownPct,
        maxDrawdownPct: this.maxDrawdownPct,
      },
      riskGuards: {
        circuitBreakerActive,
        consecutiveLosses: this.consecutiveLosses,
        cooldownTicksRemaining: this.cooldownTicksRemaining,
        fixedTradeMarginUsd: this.config.fixedTradeMarginUsd,
        maxRiskPerTradePct: this.config.maxRiskPerTradePct,
        maxDailyDrawdownPct: this.config.maxDailyDrawdownPct,
        maxLeverage: this.config.maxLeverage,
        maxConcurrentPositions: this.config.maxConcurrentPositions,
        minConfidenceScore: this.config.minConfidenceScore,
      },
      openPositionsCount: this.openPositions.length,
      openPositions: this.openPositions,
      performance: computePerformanceStats(
        this.closedTrades,
        this.config.initialBalance,
        this.maxDrawdownPct,
      ),
      watchlist: this.config.symbols,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  public getOpenPositions(): FuturesPosition[] {
    return this.openPositions.map((p) => ({ ...p }));
  }

  public getClosedTrades(): ClosedTrade[] {
    return [...this.closedTrades];
  }

  public async getBitgetMarketSnapshot(params: {
    symbol: string;
    timeframe?: Timeframe;
    limit?: number;
  }) {
    const symbol = normalizeCanonicalSymbol(params.symbol);
    const timeframe = params.timeframe ?? this.config.timeframe;
    const live = await fetchBitgetMarketData({
      symbol,
      timeframe,
      limit: params.limit ?? 260,
    });

    if (live) {
      this.candlesBySymbol.set(symbol, live.candles);
      return {
        ...live,
        candlesCount: live.candles.length,
        latestCandle: live.candles[live.candles.length - 1],
      };
    }

    const fallbackCandles = this.getOrCreateCandles(symbol);
    return {
      source: 'synthetic-fallback' as const,
      symbol,
      ccxtSymbol: toBitgetCcxtSymbol(symbol),
      timeframe,
      candles: fallbackCandles,
      candlesCount: fallbackCandles.length,
      latestCandle: fallbackCandles[fallbackCandles.length - 1],
      fundingRatePct: 0.01,
      lastPrice: fallbackCandles[fallbackCandles.length - 1].close,
      fetchedAt: new Date().toISOString(),
    };
  }

  public async analyzeSymbol(params: {
    symbol: string;
    candles?: Candle[];
    fundingRatePct?: number;
    useLiveFeed?: boolean;
  }): Promise<{
    dataSource: 'bitget-ccxt' | 'custom-candles' | 'synthetic-fallback';
    ccxtSymbol: string;
    signal: ConfluenceSignal;
    riskPreview: RiskEvaluation | null;
  }> {
    const symbol = normalizeCanonicalSymbol(params.symbol);
    const ccxtSymbol = toBitgetCcxtSymbol(symbol);
    const useLiveFeed = params.useLiveFeed ?? true;

    let candles = params.candles;
    let fundingRatePct = params.fundingRatePct;
    let dataSource: 'bitget-ccxt' | 'custom-candles' | 'synthetic-fallback' = 'custom-candles';

    if (!candles) {
      if (useLiveFeed) {
        const live = await fetchBitgetMarketData({
          symbol,
          timeframe: this.config.timeframe,
          limit: 260,
        });
        if (live) {
          this.candlesBySymbol.set(symbol, live.candles);
          candles = live.candles;
          fundingRatePct = fundingRatePct ?? live.fundingRatePct;
          dataSource = 'bitget-ccxt';
        }
      }
      if (!candles) {
        candles = this.getOrCreateCandles(symbol);
        dataSource = 'synthetic-fallback';
      }
    }

    const signal = analyzeConfluenceSignal({
      symbol,
      candles,
      config: this.config,
      fundingRatePct: fundingRatePct ?? 0.01,
    });
    this.lastSignals[symbol] = signal;

    let riskPreview: RiskEvaluation | null = null;
    if (signal.action !== 'HOLD' && signal.stopLoss !== null) {
      riskPreview = evaluateTradeRisk({
        symbol,
        side: signal.action,
        entryPrice: signal.entryPrice,
        stopLoss: signal.stopLoss,
        confidence: signal.confidence,
        context: this.getRiskContext(),
      });
    }

    return { dataSource, ccxtSymbol, signal, riskPreview };
  }

  public evaluateOrderRisk(params: {
    symbol: string;
    side: TradeSide;
    entryPrice: number;
    stopLoss: number;
    confidence?: number;
  }): RiskEvaluation {
    return evaluateTradeRisk({
      symbol: normalizeCanonicalSymbol(params.symbol),
      side: params.side,
      entryPrice: params.entryPrice,
      stopLoss: params.stopLoss,
      confidence: params.confidence ?? this.config.minConfidenceScore,
      context: this.getRiskContext(),
    });
  }

  public async executeOrder(params: {
    symbol: string;
    side: TradeSide;
    entryPrice?: number;
    stopLoss?: number;
    takeProfit1?: number;
    takeProfit2?: number;
    confidence?: number;
  }): Promise<{
    accepted: boolean;
    position?: FuturesPosition;
    risk: RiskEvaluation;
    exchangeMessage?: string;
  }> {
    const symbol = normalizeCanonicalSymbol(params.symbol);

    const candles = this.getOrCreateCandles(symbol);
    const analysis = analyzeConfluenceSignal({
      symbol,
      candles,
      config: this.config,
    });

    const entryPrice = params.entryPrice ?? analysis.entryPrice;
    const atr = Math.max(entryPrice * 0.004, analysis.atr);
    const defaultStopDist = atr * this.config.stopLossAtrMultiplier;
    const stopLoss =
      params.stopLoss ??
      (params.side === 'LONG' ? entryPrice - defaultStopDist : entryPrice + defaultStopDist);
    const takeProfit1 =
      params.takeProfit1 ??
      (params.side === 'LONG'
        ? entryPrice + atr * this.config.tp1AtrMultiplier
        : entryPrice - atr * this.config.tp1AtrMultiplier);
    const takeProfit2 =
      params.takeProfit2 ??
      (params.side === 'LONG'
        ? entryPrice + atr * this.config.tp2AtrMultiplier
        : entryPrice - atr * this.config.tp2AtrMultiplier);
    const confidence = params.confidence ?? analysis.confidence;

    const risk = evaluateTradeRisk({
      symbol,
      side: params.side,
      entryPrice,
      stopLoss,
      confidence,
      context: this.getRiskContext(),
    });

    if (!risk.approved) {
      return { accepted: false, risk };
    }

    const exchangeRes = await submitFuturesOrder({
      symbol,
      side: params.side,
      quantity: risk.quantity,
      leverage: risk.leverage,
      stopLoss,
      takeProfit: takeProfit2,
    });

    const { position, entryFeeUsd } = createPositionFromRisk({
      symbol,
      side: params.side,
      mode: exchangeRes.mode,
      entryPrice,
      stopLoss,
      takeProfit1,
      takeProfit2,
      atr,
      confidence,
      risk,
      config: this.config,
      timestampIso: new Date().toISOString(),
      exchangeOrderId: exchangeRes.orderId,
    });

    this.equityUsd = roundUsd(this.equityUsd - entryFeeUsd);
    this.dailyRealizedPnlUsd = roundUsd(this.dailyRealizedPnlUsd - entryFeeUsd);
    this.openPositions.push(position);
    this.updateDrawdownMetrics();
    this.lastUpdatedAt = new Date().toISOString();

    return {
      accepted: true,
      position,
      risk,
      exchangeMessage: exchangeRes.message,
    };
  }

  public closePosition(positionId: string, overrideExitPrice?: number): ClosedTrade {
    const idx = this.openPositions.findIndex((p) => p.id === positionId);
    if (idx === -1) {
      throw new Error(`Open position not found: ${positionId}`);
    }

    const pos = this.openPositions[idx];
    const exitPrice = overrideExitPrice ?? pos.currentPrice;
    const { closedTrade, cashDeltaUsd } = closePositionAtPrice({
      position: pos,
      exitPrice,
      exitReason: 'MANUAL_CLOSE',
      feeRate: this.config.takerFeeRate,
      closedAtIso: new Date().toISOString(),
    });

    this.equityUsd = roundUsd(this.equityUsd + cashDeltaUsd);
    this.dailyRealizedPnlUsd = roundUsd(this.dailyRealizedPnlUsd + cashDeltaUsd);
    closedTrade.returnOnEquityPct =
      this.equityUsd > 0 ? roundUsd((closedTrade.netPnlUsd / this.equityUsd) * 100) : 0;

    if (closedTrade.netPnlUsd <= 0) {
      this.consecutiveLosses += 1;
      if (this.consecutiveLosses >= this.config.consecutiveLossCooldownLimit) {
        this.cooldownTicksRemaining = 4;
      }
    } else {
      this.consecutiveLosses = 0;
    }

    this.openPositions.splice(idx, 1);
    this.closedTrades.unshift(closedTrade);
    this.updateDrawdownMetrics();
    this.lastUpdatedAt = new Date().toISOString();
    return closedTrade;
  }

  private advanceSymbolCandle(symbol: string, customPrice?: number): Candle {
    const series = this.getOrCreateCandles(symbol);
    const last = series[series.length - 1];
    const nextTs = last.timestamp + 15 * 60_000;

    // Gentle deterministic wave continuation for simulation ticks
    const stepIdx = series.length + this.tickCounter;
    const drift =
      customPrice !== undefined
        ? 0
        : Math.sin(stepIdx * 0.28) * 0.0022 + 0.0008;
    const open = last.close;
    const close = customPrice !== undefined ? customPrice : Math.max(0.01, open * (1 + drift));
    const spread = Math.abs(close - open) + open * 0.0018;
    const candle: Candle = {
      timestamp: nextTs,
      open: Number(open.toFixed(4)),
      high: Number((Math.max(open, close) + spread * 0.45).toFixed(4)),
      low: Number((Math.min(open, close) - spread * 0.45).toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: Number((1450 + (stepIdx % 5) * 180).toFixed(2)),
    };

    const updated = [...series.slice(-279), candle];
    this.candlesBySymbol.set(symbol, updated);
    return candle;
  }

  public async runTick(priceOverrides?: Record<string, number>) {
    this.tickCounter += 1;
    if (this.cooldownTicksRemaining > 0) {
      this.cooldownTicksRemaining -= 1;
    }

    const latestCandles = new Map<string, Candle>();
    for (const symbol of this.config.symbols) {
      const override = priceOverrides?.[symbol];
      latestCandles.set(symbol, this.advanceSymbolCandle(symbol, override));
    }

    // 1. Step open positions (SL, TP1 partial + breakeven, trailing stop, TP2)
    const closedThisTick: ClosedTrade[] = [];
    const remainingOpen: FuturesPosition[] = [];

    for (const pos of this.openPositions) {
      const candle = latestCandles.get(pos.symbol) ?? this.advanceSymbolCandle(pos.symbol, priceOverrides?.[pos.symbol]);
      const step = stepPositionWithCandle({
        position: pos,
        candle,
        config: this.config,
      });

      this.equityUsd = roundUsd(this.equityUsd + step.realizedDeltaUsd);
      this.dailyRealizedPnlUsd = roundUsd(this.dailyRealizedPnlUsd + step.realizedDeltaUsd);

      if (step.closedTrade) {
        step.closedTrade.returnOnEquityPct =
          this.equityUsd > 0 ? roundUsd((step.closedTrade.netPnlUsd / this.equityUsd) * 100) : 0;
        closedThisTick.push(step.closedTrade);
        this.closedTrades.unshift(step.closedTrade);
        if (step.closedTrade.netPnlUsd <= 0) {
          this.consecutiveLosses += 1;
          if (this.consecutiveLosses >= this.config.consecutiveLossCooldownLimit) {
            this.cooldownTicksRemaining = 4;
          }
        } else {
          this.consecutiveLosses = 0;
        }
      } else if (step.updatedPosition) {
        remainingOpen.push(step.updatedPosition);
      }
    }
    this.openPositions = remainingOpen;

    // 2. Scan watchlist for new high-confluence entries if bot is RUNNING
    const openedThisTick: FuturesPosition[] = [];
    const signals: Record<string, { action: string; confidence: number; regime: string }> = {};

    for (const symbol of this.config.symbols) {
      const candles = this.getOrCreateCandles(symbol);
      const signal = analyzeConfluenceSignal({
        symbol,
        candles,
        config: this.config,
      });
      this.lastSignals[symbol] = signal;
      signals[symbol] = {
        action: signal.action,
        confidence: signal.confidence,
        regime: signal.regime,
      };

      if (
        this.running &&
        signal.action !== 'HOLD' &&
        signal.stopLoss !== null &&
        signal.takeProfit1 !== null &&
        signal.takeProfit2 !== null
      ) {
        const res = await this.executeOrder({
          symbol,
          side: signal.action,
          entryPrice: signal.entryPrice,
          stopLoss: signal.stopLoss,
          takeProfit1: signal.takeProfit1,
          takeProfit2: signal.takeProfit2,
          confidence: signal.confidence,
        });
        if (res.accepted && res.position) {
          openedThisTick.push(res.position);
        }
      }
    }

    this.updateDrawdownMetrics();
    this.lastUpdatedAt = new Date().toISOString();

    return {
      tick: this.tickCounter,
      running: this.running,
      signals,
      openedPositions: openedThisTick,
      closedTrades: closedThisTick,
      equityUsd: roundUsd(this.equityUsd),
      openPositionsCount: this.openPositions.length,
    };
  }
}
