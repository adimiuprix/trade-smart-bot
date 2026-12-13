import crypto from 'node:crypto';
import ccxt from 'ccxt';
import { toBitgetCcxtSymbol } from './marketData.ts';
import type { ExchangeMode, TradeSide } from './types.ts';

export interface ExchangeOrderResult {
  executed: boolean;
  mode: ExchangeMode;
  exchange: 'bitget-ccxt' | 'paper-simulator';
  orderId: string;
  message: string;
}

export function resolveExchangeMode(): ExchangeMode {
  const rawMode = (process.env.EXCHANGE_MODE || 'PAPER').toUpperCase();
  const hasKeys = Boolean(
    process.env.EXCHANGE_API_KEY &&
      process.env.EXCHANGE_API_SECRET &&
      process.env.EXCHANGE_PASSPHRASE,
  );

  if (!hasKeys) {
    return 'PAPER';
  }
  if (rawMode === 'LIVE' && process.env.EXCHANGE_TESTNET === 'false') {
    return 'LIVE';
  }
  if (rawMode === 'TESTNET' || rawMode === 'LIVE') {
    return 'TESTNET';
  }
  return 'PAPER';
}

export async function submitFuturesOrder(params: {
  symbol: string;
  side: TradeSide;
  quantity: number;
  leverage: number;
  stopLoss: number;
  takeProfit: number;
}): Promise<ExchangeOrderResult> {
  const mode = resolveExchangeMode();
  if (mode === 'PAPER') {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_${crypto.randomUUID().slice(0, 10)}`,
      message: 'Executed in paper futures engine (using Bitget CCXT market data)',
    };
  }

  const apiKey = process.env.EXCHANGE_API_KEY;
  const secret = process.env.EXCHANGE_API_SECRET;
  const password = process.env.EXCHANGE_PASSPHRASE;
  if (!apiKey || !secret || !password) {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_${crypto.randomUUID().slice(0, 10)}`,
      message: 'Fallback to PAPER mode (Bitget API key, secret, and passphrase required)',
    };
  }

  const bitget = new ccxt.bitget({
    apiKey,
    secret,
    password,
    enableRateLimit: true,
    timeout: 10000,
    options: {
      defaultType: 'swap',
    },
  });

  if (mode === 'TESTNET') {
    bitget.setSandboxMode(true);
  }

  const ccxtSymbol = toBitgetCcxtSymbol(params.symbol);
  const orderSide = params.side === 'LONG' ? 'buy' : 'sell';

  await bitget.setMarginMode('isolated', ccxtSymbol).catch(() => undefined);
  await bitget.setLeverage(params.leverage, ccxtSymbol);

  const order = await bitget.createMarketOrder(ccxtSymbol, orderSide, params.quantity, undefined, {
    stopLossPrice: params.stopLoss,
    takeProfitPrice: params.takeProfit,
  });

  return {
    executed: true,
    mode,
    exchange: 'bitget-ccxt',
    orderId: String(order.id ?? `bitget_${crypto.randomUUID().slice(0, 8)}`),
    message: `Submitted to Bitget Futures via CCXT (${mode})`,
  };
}
