import 'dotenv/config';
import express from 'express';
import { TradingBotEngine } from './src/bot/botEngine.ts';
import { securityHeaders } from './src/middleware/security.ts';
import { createBotRouter } from './src/routes/botRoutes.ts';

const PORT = Number(process.env.PORT || 3000);

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(securityHeaders);
  app.use(express.json({ limit: '100kb' }));

  const bot = new TradingBotEngine();

  app.get('/', (_req, res) => {
    res.json({
      service: 'SentinelFutures Bot API',
      architecture: 'pure-backend-json-api',
      marketDataProvider: 'bitget-ccxt',
      description:
        'High-winrate, minimal-risk crypto futures trading bot backend powered by Bitget (CCXT) market data, multi-indicator confluence, ATR partial take-profit + breakeven locking, and strict drawdown circuit breakers.',
      endpoints: [
        'GET  /api/health',
        'GET  /api/market/:symbol',
        'POST /api/market/:symbol/export',
        'GET  /api/bot/status',
        'GET  /api/bot/config',
        'PATCH /api/bot/config',
        'POST /api/bot/start',
        'POST /api/bot/stop',
        'POST /api/bot/tick',
        'POST /api/strategy/analyze',
        'POST /api/orders/evaluate',
        'POST /api/orders/execute',
        'GET  /api/positions',
        'POST /api/positions/:id/close',
        'GET  /api/trades',
        'POST /api/backtest',
      ],
    });
  });

  app.use('/api', createBotRouter(bot));

  app.use((_req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({ error: 'Malformed JSON request body' });
        return;
      }
      res.status(500).json({ error: 'Internal server error' });
    },
  );

  return { app, bot };
}

const entryArg = (process.argv[1] ?? '').replace(/\\/g, '/');
const isMainEntry =
  entryArg.endsWith('/server.ts') ||
  entryArg.endsWith('/server.js') ||
  entryArg === 'server.ts' ||
  entryArg === 'server.js';

if (isMainEntry) {
  const { app } = createApp();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SentinelFutures Bot API listening on http://0.0.0.0:${PORT}`);
  });
}
