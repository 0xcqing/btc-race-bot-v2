// Strategy: 2% drawdown entry from the 240-bar high, 1.2% trailing exit,
// 1.5% hard stop, 4h time stop, max four entries, long only.
import { runBars, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

interface SymbolState {
  closes: number[];
  entry: number | null;
  maxSinceEntry: number;
  cooldown: number;
  trades: number;
  barsHeld: number;
}

const SLIPPAGE_BPS = 150;

const symbolStates = new Map<string, SymbolState>();

function getSymbolState(sym: string): SymbolState {
  let s = symbolStates.get(sym);
  if (!s) {
    s = {
      closes: [],
      entry: null,
      maxSinceEntry: 0,
      cooldown: 0,
      trades: 0,
      barsHeld: 0,
    };
    symbolStates.set(sym, s);
  }
  return s;
}

await runBars({
  onBatch(state, batch) {
    const sells: SellInput[] = [];
    const markedSymbols: string[] = [];

    for (const bar of batch.bars) {
      const sym = bar.symbol;
      const c = Number(bar.c);
      const s = getSymbolState(sym);

      if (s.cooldown > 0) {
        s.cooldown -= 1;
      }

      s.closes.push(c);
      if (s.closes.length > 300) {
        s.closes.shift();
      }

      const n = s.closes.length;
      const r60 = n > 60 ? c / s.closes[n - 61]! - 1 : 0;

      let hi = 0;
      const startIdx = Math.max(0, n - 240);
      for (let i = startIdx; i < n; i++) {
        if (s.closes[i]! > hi) {
          hi = s.closes[i]!;
        }
      }
      const drawdown = hi > 0 ? 1 - c / hi : 0;

      const pos = state.positions.get(sym);
      if (pos !== undefined) {
        s.barsHeld += 1;
        if (c > s.maxSinceEntry) {
          s.maxSinceEntry = c;
        }
        const pnl = s.entry !== null ? c / s.entry - 1 : 0;
        const drop = s.maxSinceEntry > 0 ? (s.maxSinceEntry - c) / s.maxSinceEntry : 0;

        if (drop > 0.012 || pnl < -0.015 || (n > 60 && r60 < -0.02) || s.barsHeld > 600) {
          sells.push({
            side: 'sell',
            symbol: sym,
            qty: pos.qty,
            max_slippage_bps: 150,
          });
          s.entry = null;
          s.maxSinceEntry = 0;
          s.barsHeld = 0;
          s.cooldown = 30;
        }
      } else {
        s.entry = null;
        s.maxSinceEntry = 0;
        s.barsHeld = 0;

        if (s.cooldown > 0 || s.trades >= 4) {
          continue;
        }

        if (n > 250 && drawdown >= 0.020) {
          markedSymbols.push(sym);
          s.entry = c;
          s.maxSinceEntry = c;
          s.trades += 1;
        }
      }
    }

    const { caps, fees } = state.hello;
    const orders: OrderInput[] = [];

    for (const sell of sells) {
      if (orders.length >= caps.max_orders_per_bar) break;
      orders.push(sell);
    }

    let room = caps.max_open_positions - state.positions.size;
    let cash = state.cash;

    for (const symbol of markedSymbols) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;

      const equity98 = (state.equity * 98n) / 100n;
      const amount = equity98 < cash ? equity98 : cash;

      const minNotional = BigInt(fees.min_notional_quote_units);
      if (amount < minNotional) continue;

      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: 150,
      });

      cash -= amount;
      room -= 1;
    }

    return orders;
  },
});
