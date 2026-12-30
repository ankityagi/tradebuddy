import { DataError, type GetJson } from './http.ts';

const BASE = 'https://api.tradier.com/v1/markets';

export interface OptionQuote {
  symbol: string;
  type: 'call' | 'put';
  strike: number;
  expiration: string;
  bid: number;
  ask: number;
  openInterest: number;
  delta: number | null;
  iv: number | null;
}

export interface DailyBar {
  date: string;
  close: number;
}

type Row = Record<string, unknown>;

/** Tradier returns null for no rows and a bare object for one row. */
export function rows(value: unknown): Row[] {
  if (value === null || value === undefined || value === 'null') return [];
  return (Array.isArray(value) ? value : [value]) as Row[];
}

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function parseChain(body: unknown): OptionQuote[] {
  const options = (body as { options?: { option?: unknown } | null })?.options;
  return rows(options?.option).map((o) => {
    const greeks = (o.greeks ?? {}) as Row;
    return {
      symbol: String(o.symbol),
      type: o.option_type === 'put' ? 'put' : 'call',
      strike: num(o.strike) ?? 0,
      expiration: String(o.expiration_date),
      bid: num(o.bid) ?? 0,
      ask: num(o.ask) ?? 0,
      openInterest: num(o.open_interest) ?? 0,
      delta: num(greeks.delta),
      // Tradier reports 0 when it has no volatility for a contract.
      iv: num(greeks.mid_iv) || num(greeks.smv_vol) || null,
    };
  });
}

export function tradier(get: GetJson, token?: string) {
  // In the cloud the token is added outside this process; locally it can come from the environment.
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  return {
    async price(symbol: string): Promise<number> {
      const body = (await get(`${BASE}/quotes`, { symbols: symbol }, headers)) as {
        quotes?: { quote?: unknown };
      };
      const last = num(rows(body.quotes?.quote)[0]?.last);
      if (last === null) throw new DataError(`Tradier has no price for ${symbol}`);
      return last;
    },
    async expirations(symbol: string): Promise<string[]> {
      const body = (await get(`${BASE}/options/expirations`, { symbol }, headers)) as {
        expirations?: { date?: string | string[] } | null;
      };
      return ([] as string[]).concat(body.expirations?.date ?? []);
    },
    async chain(symbol: string, expiration: string): Promise<OptionQuote[]> {
      return parseChain(
        await get(`${BASE}/options/chains`, { symbol, expiration, greeks: true }, headers)
      );
    },
    async history(symbol: string, start: string, end: string): Promise<DailyBar[]> {
      const body = (await get(
        `${BASE}/history`,
        { symbol, interval: 'daily', start, end },
        headers
      )) as { history?: { day?: unknown } | null };
      return rows(body.history?.day).flatMap((d) => {
        const close = num(d.close);
        return close === null ? [] : [{ date: String(d.date), close }];
      });
    },
  };
}
