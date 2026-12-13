import { Router } from 'express';
import { runBacktest } from '../bot/backtester.ts';
import type { TradingBotEngine } from '../bot/botEngine.ts';
import {
  fetchBitgetHistoricalCandles,
  generateSyntheticCandles,
  type SyntheticRegimeMode,
} from '../bot/marketData.ts';
import type { Timeframe } from '../bot/types.ts';
import {
  assertPositiveNumber,
  assertValidCandles,
  assertValidSymbol,
  requireBotAuth,
} from '../middleware/security.ts';

export function createBotRouter(bot: TradingBotEngine): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const status = bot.getStatus();
    res.json({
      ok: true,
      service: 'SentinelFutures Bot API',
      marketDataProvider: 'bitget-ccxt',
      botStatus: status.status,
      mode: status.mode,
      polling: status.polling,
      timestamp: new Date().toISOString(),
    });
  });

  router.get('/market/:symbol', async (req, res) => {
    try {
      const symbol = assertValidSymbol(req.params.symbol);
      const rawTf = String(req.query.timeframe ?? bot.getConfig().timeframe);
      const allowedTf: Timeframe[] = ['5m', '15m', '1h', '4h'];
      const timeframe: Timeframe = allowedTf.includes(rawTf as Timeframe)
        ? (rawTf as Timeframe)
        : bot.getConfig().timeframe;
      const limitRaw = Number(req.query.limit ?? 260);
      const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(60, Math.floor(limitRaw))) : 260;

      const snapshot = await bot.getBitgetMarketSnapshot({
        symbol,
        timeframe,
        limit,
      });
      res.json(snapshot);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch Bitget market data';
      const status = msg.includes('Failed to fetch real Bitget') ? 502 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.get('/bot/status', (_req, res) => {
    res.json(bot.getStatus());
  });

  router.get('/bot/config', (_req, res) => {
    res.json({ config: bot.getConfig() });
  });

  router.patch('/bot/config', requireBotAuth, (req, res) => {
    try {
      const updated = bot.updateConfig(req.body ?? {});
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid config' });
    }
  });

  router.post('/bot/start', requireBotAuth, (req, res) => {
    try {
      const resetCircuitBreaker = Boolean(req.body?.resetCircuitBreaker);
      const autoPoll = req.body?.autoPoll !== false;
      const pollIntervalMs =
        req.body?.pollIntervalMs !== undefined
          ? assertPositiveNumber(req.body.pollIntervalMs, 'pollIntervalMs')
          : undefined;

      res.json(
        bot.start({
          resetCircuitBreaker,
          autoPoll,
          pollIntervalMs,
        }),
      );
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start bot' });
    }
  });

  router.post('/bot/stop', requireBotAuth, (_req, res) => {
    res.json(bot.stop());
  });

  router.post('/bot/tick', requireBotAuth, async (req, res) => {
    try {
      const priceOverrides =
        req.body?.prices && typeof req.body.prices === 'object'
          ? (req.body.prices as Record<string, number>)
          : undefined;
      const useLiveFeed =
        req.body?.useLiveFeed !== undefined ? Boolean(req.body.useLiveFeed) : undefined;
      const result = await bot.runTick({
        priceOverrides,
        useLiveFeed,
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Tick failed';
      const status = msg.includes('Bitget market polling failed') || msg.includes('Failed to fetch') ? 502 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/strategy/analyze', async (req, res) => {
    try {
      const symbol = assertValidSymbol(req.body?.symbol ?? 'BTCUSDT');
      const candles = req.body?.candles ? assertValidCandles(req.body.candles) : undefined;
      const fundingRatePct =
        req.body?.fundingRatePct !== undefined ? Number(req.body.fundingRatePct) : undefined;
      if (fundingRatePct !== undefined && !Number.isFinite(fundingRatePct)) {
        res.status(400).json({ error: 'fundingRatePct must be finite' });
        return;
      }
      const useLiveFeed = req.body?.useLiveFeed !== false;

      const analysis = await bot.analyzeSymbol({
        symbol,
        candles,
        fundingRatePct,
        useLiveFeed,
      });
      res.json(analysis);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Analysis failed';
      const status = msg.includes('Failed to fetch real Bitget') ? 502 : 400;
      res.status(status).json({ error: msg });
    }
  });

  router.post('/orders/evaluate', (req, res) => {
    try {
      const symbol = assertValidSymbol(req.body?.symbol);
      const side = req.body?.side;
      if (side !== 'LONG' && side !== 'SHORT') {
        res.status(400).json({ error: 'side must be LONG or SHORT' });
        return;
      }
      const entryPrice = assertPositiveNumber(req.body?.entryPrice, 'entryPrice');
      const stopLoss = assertPositiveNumber(req.body?.stopLoss, 'stopLoss');
      const confidence =
        req.body?.confidence !== undefined
          ? assertPositiveNumber(req.body.confidence, 'confidence')
          : undefined;

      const evaluation = bot.evaluateOrderRisk({
        symbol,
        side,
        entryPrice,
        stopLoss,
        confidence,
      });
      res.json(evaluation);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Evaluation failed' });
    }
  });

  router.post('/orders/execute', requireBotAuth, async (req, res) => {
    try {
      const symbol = assertValidSymbol(req.body?.symbol);
      const side = req.body?.side;
      if (side !== 'LONG' && side !== 'SHORT') {
        res.status(400).json({ error: 'side must be LONG or SHORT' });
        return;
      }

      const entryPrice =
        req.body?.entryPrice !== undefined
          ? assertPositiveNumber(req.body.entryPrice, 'entryPrice')
          : undefined;
      const stopLoss =
        req.body?.stopLoss !== undefined
          ? assertPositiveNumber(req.body.stopLoss, 'stopLoss')
          : undefined;
      const takeProfit1 =
        req.body?.takeProfit1 !== undefined
          ? assertPositiveNumber(req.body.takeProfit1, 'takeProfit1')
          : undefined;
      const takeProfit2 =
        req.body?.takeProfit2 !== undefined
          ? assertPositiveNumber(req.body.takeProfit2, 'takeProfit2')
          : undefined;
      const confidence =
        req.body?.confidence !== undefined
          ? assertPositiveNumber(req.body.confidence, 'confidence')
          : undefined;

      const result = await bot.executeOrder({
        symbol,
        side,
        entryPrice,
        stopLoss,
        takeProfit1,
        takeProfit2,
        confidence,
      });

      if (!result.accepted) {
        res.status(422).json(result);
        return;
      }
      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Order failed' });
    }
  });

  router.get('/positions', (_req, res) => {
    const positions = bot.getOpenPositions();
    res.json({ count: positions.length, positions });
  });

  router.post('/positions/:id/close', requireBotAuth, async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!/^pos_[a-zA-Z0-9-]{4,20}$/.test(id)) {
        res.status(400).json({ error: 'Invalid position id format' });
        return;
      }
      const exitPrice =
        req.body?.exitPrice !== undefined
          ? assertPositiveNumber(req.body.exitPrice, 'exitPrice')
          : undefined;

      const closedTrade = await bot.closePosition(id, exitPrice);
      res.json({ ok: true, closedTrade });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to close position';
      const statusCode = message.includes('not found') ? 404 : 400;
      res.status(statusCode).json({ error: message });
    }
  });

  router.get('/trades', (_req, res) => {
    const trades = bot.getClosedTrades();
    const status = bot.getStatus();
    res.json({
      count: trades.length,
      performance: status.performance,
      trades,
    });
  });

  router.post('/backtest', async (req, res) => {
    try {
      const symbol = assertValidSymbol(req.body?.symbol ?? 'BTCUSDT');
      const allowedTf: Timeframe[] = ['5m', '15m', '1h', '4h'];
      const rawTf = String(req.body?.timeframe ?? bot.getConfig().timeframe);
      const timeframe: Timeframe = allowedTf.includes(rawTf as Timeframe)
        ? (rawTf as Timeframe)
        : bot.getConfig().timeframe;

      const allowedRegimes: SyntheticRegimeMode[] = [
        'UPTREND_PULLBACK',
        'DOWNTREND_PULLBACK',
        'RANGING_CHOP',
        'MIXED_REALISTIC',
      ];
      const regime: SyntheticRegimeMode = allowedRegimes.includes(req.body?.regime)
        ? req.body.regime
        : 'MIXED_REALISTIC';

      const countRaw = Number(req.body?.candlesCount ?? 600);
      const count = Math.min(2000, Math.max(240, Number.isFinite(countRaw) ? Math.floor(countRaw) : 600));
      const seed = Number.isFinite(Number(req.body?.seed)) ? Number(req.body.seed) : 42;
      const daysRaw = Number(req.body?.days ?? 7);
      const days = Number.isFinite(daysRaw) ? Math.min(30, Math.max(3, Math.floor(daysRaw))) : 7;
      const useLiveFeed = req.body?.useLiveFeed !== false;

      let dataSource: 'custom-candles' | 'bitget-ccxt' | 'synthetic-test' = 'synthetic-test';
      let candles = req.body?.candles ? assertValidCandles(req.body.candles) : undefined;
      let periodMetadata: { days: number; timeframe: Timeframe; from: string; to: string } | undefined;

      if (candles) {
        dataSource = 'custom-candles';
      } else if (useLiveFeed) {
        const hist = await fetchBitgetHistoricalCandles({
          symbol,
          timeframe,
          days,
        });
        candles = hist.candles;
        dataSource = 'bitget-ccxt';
        periodMetadata = {
          days: hist.days,
          timeframe: hist.timeframe,
          from: new Date(candles[0].timestamp).toISOString(),
          to: new Date(candles[candles.length - 1].timestamp).toISOString(),
        };
      } else {
        candles = generateSyntheticCandles({
          symbol,
          count,
          timeframe,
          regime,
          seed,
        });
      }

      const report = runBacktest({
        symbol,
        candles,
        config: bot.getConfig(),
      });
      res.json({
        dataSource,
        ...(periodMetadata ?? {}),
        ...report,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Backtest failed';
      const status = msg.includes('Bitget') ? 502 : 400;
      res.status(status).json({ error: msg });
    }
  });

  return router;
}
