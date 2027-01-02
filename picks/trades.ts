import { addDays, daysBetween } from './dates.ts';
import type { DailyBar, OptionQuote } from './tradier.ts';
import type { Structure } from './verdict.ts';

/** Limits that belong to the person trading. They are passed in on each run, never stored here. */
export interface Limits {
  freeCash: number;
  /** Adjusted cost basis per share, for covered calls. */
  costBasis: number | null;
  nextEarnings: string | null;
  exDividend: string | null;
  /** Short options are 30 to 45 days out. If none can be traded, look this many days out instead. */
  shortFallbackDays?: number;
}

export interface Leg {
  side: 'buy' | 'sell';
  symbol: string;
  type: 'call' | 'put';
  strike: number;
  expiration: string;
  price: number;
}

export interface Trade {
  structure: Structure | 'LEAPS call' | 'PMCC';
  legs: Leg[];
  /** Cash paid (positive) or received (negative) for one contract. */
  cost: number;
  /** The most one contract can lose if held to the end. Null for a covered call. */
  maxLoss: number | null;
  /** Close the trade when it has lost this much. Null when no loss limit applies. */
  stopAtLoss: number | null;
  exitBy: string;
  notes: string[];
}

const mid = (o: OptionQuote) => (o.bid + o.ask) / 2;
const cents = (value: number) => Math.round(value * 100) / 100;

/** A contract can be traded if it has a recent quote, a bid, open interest and a bid-ask gap of 10% or less. */
export const tradable = (o: OptionQuote) =>
  !o.stale && o.bid > 0 && o.openInterest >= 100 && (o.ask - o.bid) / mid(o) <= 0.1;

/**
 * Annual volatility of daily closes, as a fraction. The two biggest moves are left out,
 * because one jump and its rebound would make options look cheap for weeks.
 */
export function realizedVolatility(bars: DailyBar[], days = 30): number | null {
  const closes = bars.slice(-(days + 1)).map((b) => b.close);
  if (closes.length < days + 1) return null;
  const moves = closes
    .slice(1)
    .map((c, i) => Math.log(c / closes[i]))
    .sort((a, b) => Math.abs(a) - Math.abs(b))
    .slice(0, -2);
  const avg = moves.reduce((s, v) => s + v, 0) / moves.length;
  const variance = moves.reduce((s, v) => s + (v - avg) ** 2, 0) / (moves.length - 1);
  return Math.sqrt(variance * 252);
}

/**
 * Compares what options price in with how much the stock has really moved. This stands in for a
 * volatility history until enough daily readings have been saved.
 */
export function volatilityLevel(implied: number, realized: number): 'low' | 'normal' | 'high' {
  const ratio = implied / realized;
  if (ratio >= 1.3) return 'high';
  return ratio <= 0.9 ? 'low' : 'normal';
}

interface Search {
  type: 'call' | 'put';
  minDays: number;
  maxDays: number;
  /** Size of the target delta, ignoring its sign. */
  delta: number;
  /** How far from the target delta is still acceptable. */
  within?: number;
  where?: (o: OptionQuote) => boolean;
}

function find(chain: OptionQuote[], today: string, s: Search): OptionQuote | null {
  const fits = chain.filter((o) => {
    const days = daysBetween(today, o.expiration);
    return (
      o.type === s.type &&
      o.delta !== null &&
      days >= s.minDays &&
      days <= s.maxDays &&
      tradable(o) &&
      (s.where?.(o) ?? true)
    );
  });
  const miss = (o: OptionQuote) => Math.abs(Math.abs(o.delta!) - s.delta);
  // Contracts far from the target delta are a different trade, so none is better than a bad fit.
  const best = fits.sort((a, b) => miss(a) - miss(b))[0];
  return best && miss(best) <= (s.within ?? 0.12) ? best : null;
}

const leg = (side: Leg['side'], o: OptionQuote): Leg => ({
  side,
  symbol: o.symbol,
  type: o.type,
  strike: o.strike,
  expiration: o.expiration,
  price: cents(mid(o)),
});

/**
 * Finds a real trade for a structure from live option prices, or explains why there is none.
 * Exit dates follow the written options rules: short options by 21 days left, long options by 7
 * days left, LEAPS by 90 days left.
 */
export function buildTrade(
  structure: Structure,
  chain: OptionQuote[],
  today: string,
  limits: Limits
): Trade | { none: string } {
  const none = (why: string) => ({ none: why });
  // A short option much closer to the price than planned is a riskier trade, so the fit is tighter.
  const findShort = (s: Pick<Search, 'type' | 'delta' | 'where'>) =>
    find(chain, today, { ...s, minDays: 30, maxDays: 45, within: 0.08 }) ??
    find(chain, today, {
      ...s,
      minDays: 46,
      maxDays: limits.shortFallbackDays ?? 45,
      within: 0.08,
    });
  const window = `30 to ${limits.shortFallbackDays ?? 45} days out`;
  const directional = { minDays: 60, maxDays: 150 };
  const long = (o: OptionQuote, name: Trade['structure'], daysLeft: number): Trade => {
    const cost = cents(mid(o) * 100);
    return {
      structure: name,
      legs: [leg('buy', o)],
      cost,
      maxLoss: cost,
      stopAtLoss: cents(cost / 2),
      exitBy: addDays(o.expiration, -daysLeft),
      notes: [],
    };
  };
  const finish = (trade: Trade): Trade | { none: string } => {
    if (trade.exitBy <= today) return none('The exit date would already have passed');
    const needed = trade.structure === 'cash-secured put' ? trade.legs[0].strike * 100 : trade.cost;
    if (needed > limits.freeCash) return none(`Needs $${needed} of free cash`);
    if (trade.legs.length > 1) trade.notes.push('Open both legs as one combined order');
    if (needed > 0 && limits.freeCash > 0) {
      trade.notes.push(`Uses ${Math.round((needed / limits.freeCash) * 100)}% of your free cash`);
    }
    const short = trade.legs.find((l) => l.side === 'sell');
    if (short) {
      const { nextEarnings, exDividend } = limits;
      if (nextEarnings && nextEarnings >= today && nextEarnings <= short.expiration) {
        trade.notes.push(
          `If it is still open, review the short ${short.type} before earnings on ${nextEarnings}`
        );
      }
      if (
        short.type === 'call' &&
        exDividend &&
        exDividend > today &&
        exDividend <= short.expiration
      ) {
        trade.notes.push(`Check the short call on ${addDays(exDividend, -1)}, before ex-dividend`);
      }
      trade.notes.push(
        trade.structure.endsWith('spread')
          ? 'Close both legs together by 21 days left'
          : `At 21 days left, close the short ${short.type} if 50% of its premium is captured; roll it if the stock is close to the strike`
      );
    }
    return trade;
  };

  if (structure === 'cash-secured put') {
    const put = findShort({ type: 'put', delta: 0.28 });
    if (!put) return none(`No liquid put ${window}`);
    if (mid(put) / put.strike < 0.02)
      return none('The put pays less than 2% of the cash set aside');
    return finish({
      structure,
      legs: [leg('sell', put)],
      cost: cents(-mid(put) * 100),
      maxLoss: cents((put.strike - mid(put)) * 100),
      stopAtLoss: null,
      exitBy: addDays(put.expiration, -21),
      notes: ['If assigned, you buy 100 shares at the strike'],
    });
  }

  if (structure === 'covered call') {
    if (limits.costBasis === null) return none('The adjusted cost basis is not known');
    const basis = limits.costBasis;
    const call = findShort({
      type: 'call',
      delta: 0.25,
      where: (o) => o.strike > basis,
    });
    if (!call) return none(`No liquid call above your cost basis ${window}`);
    return finish({
      structure,
      legs: [leg('sell', call)],
      cost: cents(-mid(call) * 100),
      maxLoss: null,
      stopAtLoss: null,
      exitBy: addDays(call.expiration, -21),
      notes: [],
    });
  }

  if (structure === 'LEAPS call or PMCC') {
    const leaps = find(chain, today, { type: 'call', minDays: 365, maxDays: 550, delta: 0.8 });
    if (!leaps) return none('No liquid call 12 to 18 months out');
    const single = long(leaps, 'LEAPS call', 90);
    const short = findShort({
      type: 'call',
      delta: 0.25,
      // Being assigned must never lock in a loss.
      where: (o) => o.strike - leaps.strike > mid(leaps) - mid(o),
    });
    if (!short) return finish(single);
    const cost = cents((mid(leaps) - mid(short)) * 100);
    const pmcc = finish({
      ...single,
      structure: 'PMCC',
      legs: [leg('buy', leaps), leg('sell', short)],
      cost,
      maxLoss: cost,
      stopAtLoss: cents(cost / 2),
      notes: [`Decide on the short call by ${addDays(short.expiration, -21)}`],
    });
    return pmcc;
  }

  if (structure === 'long call' || structure === 'long put') {
    const type = structure === 'long call' ? 'call' : 'put';
    const option = find(chain, today, { type, ...directional, delta: 0.6 });
    return option
      ? finish(long(option, structure, 7))
      : none(`No liquid ${type} two to five months out`);
  }

  const type = structure === 'call spread' ? 'call' : 'put';
  const buy = find(chain, today, { type, ...directional, delta: 0.55 });
  const sell =
    buy &&
    find(chain, today, {
      type,
      ...directional,
      delta: 0.3,
      where: (o) =>
        o.expiration === buy.expiration &&
        (type === 'call' ? o.strike > buy.strike : o.strike < buy.strike),
    });
  if (!buy || !sell) return none(`No liquid ${structure} two to five months out`);
  const cost = cents((mid(buy) - mid(sell)) * 100);
  if (cost <= 0 || cost >= Math.abs(buy.strike - sell.strike) * 100) {
    return none('The spread prices do not make sense right now');
  }
  return finish({
    structure,
    legs: [leg('buy', buy), leg('sell', sell)],
    cost,
    maxLoss: cost,
    stopAtLoss: cents(cost / 2),
    // It holds a short option, so the 21-day rule applies.
    exitBy: addDays(buy.expiration, -21),
    notes: [],
  });
}
