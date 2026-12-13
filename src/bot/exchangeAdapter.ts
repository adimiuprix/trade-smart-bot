import crypto from 'node:crypto';
import ccxt from 'ccxt';
import { normalizeCanonicalSymbol, toBitgetCcxtSymbol } from './marketData.ts';
import type { ExchangeMode, TradeSide } from './types.ts';

export interface ExchangeOrderResult {
  executed: boolean;
  mode: ExchangeMode;
  exchange: 'bitget-ccxt' | 'paper-simulator';
  orderId: string;
  message: string;
}

export interface ExchangeSyncSnapshot {
  mode: ExchangeMode;
  usdtFree: number;
  usdtTotal: number;
  positions: Array<{
    symbol: string;
    ccxtSymbol: string;
    side: TradeSide;
    contracts: number;
    entryPrice: number;
    markPrice: number;
    unrealizedPnlUsd: number;
    leverage: number;
  }>;
  syncedAt: string;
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

function createAuthenticatedBitgetClient(mode: ExchangeMode) {
  const apiKey = process.env.EXCHANGE_API_KEY;
  const secret = process.env.EXCHANGE_API_SECRET;
  const password = process.env.EXCHANGE_PASSPHRASE;

  if (!apiKey || !secret || !password) {
    return null;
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

  return bitget;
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
      message: 'Executed in paper futures engine using live Bitget CCXT market data',
    };
  }

  const bitget = createAuthenticatedBitgetClient(mode);
  if (!bitget) {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_${crypto.randomUUID().slice(0, 10)}`,
      message: 'Fallback to PAPER mode (Bitget API key, secret, and passphrase required)',
    };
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
    message: `Submitted to Bitget Futures via CCXT (${mode}) with SL & TP attached`,
  };
}

export async function executeBitgetPartialClose(params: {
  symbol: string;
  side: TradeSide;
  quantity: number;
}): Promise<ExchangeOrderResult> {
  const mode = resolveExchangeMode();
  if (mode === 'PAPER') {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_tp1_${crypto.randomUUID().slice(0, 8)}`,
      message: 'Simulated TP1 partial close in PAPER mode',
    };
  }

  const bitget = createAuthenticatedBitgetClient(mode);
  if (!bitget) {
    throw new Error('Bitget credentials missing for live partial close');
  }

  const ccxtSymbol = toBitgetCcxtSymbol(params.symbol);
  const closeSide = params.side === 'LONG' ? 'sell' : 'buy';

  const order = await bitget.createMarketOrder(ccxtSymbol, closeSide, params.quantity, undefined, {
    reduceOnly: true,
  });

  return {
    executed: true,
    mode,
    exchange: 'bitget-ccxt',
    orderId: String(order.id ?? `bitget_tp1_${crypto.randomUUID().slice(0, 8)}`),
    message: `TP1 partial reduceOnly close executed on Bitget (${mode})`,
  };
}

export async function updateBitgetStopLoss(params: {
  symbol: string;
  side: TradeSide;
  quantity: number;
  stopLoss: number;
}): Promise<ExchangeOrderResult> {
  const mode = resolveExchangeMode();
  if (mode === 'PAPER') {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_sl_${crypto.randomUUID().slice(0, 8)}`,
      message: `Updated paper SL to ${params.stopLoss}`,
    };
  }

  const bitget = createAuthenticatedBitgetClient(mode);
  if (!bitget) {
    throw new Error('Bitget credentials missing for stop-loss update');
  }

  const ccxtSymbol = toBitgetCcxtSymbol(params.symbol);
  const closeSide = params.side === 'LONG' ? 'sell' : 'buy';

  // Cancel existing trigger/plan SL orders for this symbol before placing the updated one
  const openTriggerOrders = await bitget
    .fetchOpenOrders(ccxtSymbol, undefined, undefined, { trigger: true })
    .catch(() => []);
  for (const existing of openTriggerOrders) {
    if (existing.id) {
      await bitget.cancelOrder(existing.id, ccxtSymbol, { trigger: true }).catch(() => undefined);
    }
  }

  const slOrder = await bitget.createOrder(
    ccxtSymbol,
    'market',
    closeSide,
    params.quantity,
    undefined,
    {
      reduceOnly: true,
      stopLossPrice: params.stopLoss,
      triggerPrice: params.stopLoss,
    },
  );

  return {
    executed: true,
    mode,
    exchange: 'bitget-ccxt',
    orderId: String(slOrder.id ?? `bitget_sl_${crypto.randomUUID().slice(0, 8)}`),
    message: `Updated Bitget reduceOnly SL to ${params.stopLoss} (${mode})`,
  };
}

export async function closeBitgetPosition(params: {
  symbol: string;
  side: TradeSide;
  quantity: number;
}): Promise<ExchangeOrderResult> {
  const mode = resolveExchangeMode();
  if (mode === 'PAPER') {
    return {
      executed: true,
      mode: 'PAPER',
      exchange: 'paper-simulator',
      orderId: `paper_close_${crypto.randomUUID().slice(0, 8)}`,
      message: 'Closed paper position',
    };
  }

  const bitget = createAuthenticatedBitgetClient(mode);
  if (!bitget) {
    throw new Error('Bitget credentials missing for closing live position');
  }

  const ccxtSymbol = toBitgetCcxtSymbol(params.symbol);
  const closeSide = params.side === 'LONG' ? 'sell' : 'buy';

  const openTriggerOrders = await bitget
    .fetchOpenOrders(ccxtSymbol, undefined, undefined, { trigger: true })
    .catch(() => []);
  for (const existing of openTriggerOrders) {
    if (existing.id) {
      await bitget.cancelOrder(existing.id, ccxtSymbol, { trigger: true }).catch(() => undefined);
    }
  }

  const order = await bitget.createMarketOrder(ccxtSymbol, closeSide, params.quantity, undefined, {
    reduceOnly: true,
  });

  return {
    executed: true,
    mode,
    exchange: 'bitget-ccxt',
    orderId: String(order.id ?? `bitget_close_${crypto.randomUUID().slice(0, 8)}`),
    message: `Closed position on Bitget via reduceOnly market order (${mode})`,
  };
}

export async function fetchBitgetExchangeSnapshot(): Promise<ExchangeSyncSnapshot | null> {
  const mode = resolveExchangeMode();
  if (mode === 'PAPER') {
    return null;
  }

  const bitget = createAuthenticatedBitgetClient(mode);
  if (!bitget) {
    return null;
  }

  const [balance, rawPositions] = await Promise.all([
    bitget.fetchBalance({ type: 'swap' }),
    bitget.fetchPositions().catch(() => []),
  ]);

  const balanceMap = balance as unknown as Record<string, { free?: number; total?: number } | undefined>;
  const usdtInfo = balanceMap.USDT;
  const freeMap = balance.free as unknown as Record<string, number | undefined> | undefined;
  const totalMap = balance.total as unknown as Record<string, number | undefined> | undefined;
  const usdtFree = Number(usdtInfo?.free ?? freeMap?.USDT ?? 0);
  const usdtTotal = Number(usdtInfo?.total ?? totalMap?.USDT ?? 0);

  const positions = (Array.isArray(rawPositions) ? rawPositions : [])
    .filter((p) => Math.abs(Number(p.contracts ?? 0)) > 0)
    .map((p) => ({
      symbol: normalizeCanonicalSymbol(String(p.symbol)),
      ccxtSymbol: String(p.symbol),
      side: (String(p.side).toLowerCase() === 'short' ? 'SHORT' : 'LONG') as TradeSide,
      contracts: Math.abs(Number(p.contracts ?? 0)),
      entryPrice: Number(p.entryPrice ?? 0),
      markPrice: Number(p.markPrice ?? p.entryPrice ?? 0),
      unrealizedPnlUsd: Number(p.unrealizedPnl ?? 0),
      leverage: Number(p.leverage ?? 1),
    }));

  return {
    mode,
    usdtFree,
    usdtTotal,
    positions,
    syncedAt: new Date().toISOString(),
  };
}
