import { readFileSync } from 'node:fs';
import { addDays } from './dates.ts';
import { DataError, type GetJson } from './http.ts';

type Row = Record<string, unknown>;
const num = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Yearly ratios and prices from Finnhub's basic financials. Growth and margin are in percent. */
export interface Metrics {
  marketCapMillions: number | null;
  high52: number | null;
  revenueGrowth: number | null;
  operatingMargin: number | null;
  /**
   * Positive when the business makes free cash. Only the sign is used. Null when Finnhub's own
   * figures disagree on the sign, which they do for some utilities.
   */
  freeCashFlow: number | null;
  /** A ratio, so 0.7 means debt is 70% of equity. */
  debtToEquity: number | null;
  pe: number | null;
  peHistory: number[];
}

/** The first figure, unless the second has the opposite sign. */
const agreed = (a: number | null, b: number | null) =>
  a !== null && b !== null && a > 0 !== b > 0 ? null : a;

export function parseMetrics(body: unknown): Metrics {
  const { metric = {}, series } = (body ?? {}) as {
    metric?: Row;
    series?: { annual?: { pe?: { v?: unknown }[] } };
  };
  return {
    marketCapMillions: num(metric.marketCapitalization),
    high52: num(metric['52WeekHigh']),
    revenueGrowth: num(metric.revenueGrowthTTMYoy),
    operatingMargin: num(metric.operatingMarginTTM),
    freeCashFlow: agreed(num(metric.pfcfShareTTM), num(metric.cashFlowPerShareAnnual)),
    debtToEquity: num(metric['totalDebt/totalEquityQuarterly']),
    pe: num(metric.peTTM),
    peHistory: (series?.annual?.pe ?? [])
      .map((p) => num(p.v))
      .filter((v): v is number => v !== null && v > 0)
      .slice(0, 5),
  };
}

/** Splits a date range into slices of up to `days` days that do not overlap. */
export function dateSlices(from: string, to: string, days: number): [string, string][] {
  const slices: [string, string][] = [];
  for (let start = from; start <= to; start = addDays(start, days)) {
    const end = addDays(start, days - 1);
    slices.push([start, end < to ? end : to]);
  }
  return slices;
}

export function finnhub(get: GetJson, key?: string) {
  const base = 'https://finnhub.io/api/v1';
  const headers: Record<string, string> = key ? { 'X-Finnhub-Token': key } : {};
  return {
    price: async (symbol: string) =>
      num(((await get(`${base}/quote`, { symbol }, headers)) as Row).c) || null,
    profile: async (symbol: string) => {
      const p = (await get(`${base}/stock/profile2`, { symbol }, headers)) as Row;
      return {
        name: String(p.name ?? symbol),
        country: String(p.country ?? ''),
        industry: String(p.finnhubIndustry ?? ''),
      };
    },
    metrics: async (symbol: string) =>
      parseMetrics(await get(`${base}/stock/metric`, { symbol, metric: 'all' }, headers)),
    peers: async (symbol: string) =>
      ((await get(`${base}/stock/peers`, { symbol }, headers)) as string[]).filter(
        (peer) => peer !== symbol
      ),
    /**
     * Finnhub returns only the newest 250 or so items per request, so a busy company needs the
     * window in short slices. Newest first.
     */
    news: async (symbol: string, from: string, to: string) => {
      const found = new Map<
        string,
        { date: string; headline: string; source: string; url: string }
      >();
      const ask = async (start: string, end: string) =>
        (await get(`${base}/company-news`, { symbol, from: start, to: end }, headers)) as Row[];
      for (const [start, end] of dateSlices(from, to, 5)) {
        let items = await ask(start, end);
        // This close to the cap, some items were probably cut, so ask again a day at a time.
        if (items.length >= 200 && start < end) {
          items = [];
          for (const [day] of dateSlices(start, end, 1)) items.push(...(await ask(day, day)));
        }
        for (const n of items) {
          found.set(String(n.url), {
            date: new Date(Number(n.datetime) * 1000).toISOString().slice(0, 10),
            headline: String(n.headline),
            source: String(n.source),
            url: String(n.url),
          });
        }
      }
      return [...found.values()].sort((a, b) => b.date.localeCompare(a.date));
    },
    /** Open-market buys and sales by insiders, newest first. Grants and tax sales are left out. */
    insiderTrades: async (symbol: string, from: string, to: string) => {
      const body = (await get(
        `${base}/stock/insider-transactions`,
        { symbol, from, to },
        headers
      )) as { data?: Row[] };
      return (body.data ?? [])
        .filter((t) => t.transactionCode === 'P' || t.transactionCode === 'S')
        .map((t) => ({
          name: String(t.name),
          date: String(t.transactionDate),
          type: t.transactionCode === 'P' ? 'buy' : 'sale',
          shares: Math.abs(num(t.change) ?? 0),
          price: num(t.transactionPrice),
        }))
        .sort((a, b) => b.date.localeCompare(a.date));
    },
    /** The next report date in the window, or null if none is listed. */
    nextEarnings: async (symbol: string, from: string, to: string) => {
      const body = (await get(`${base}/calendar/earnings`, { symbol, from, to }, headers)) as {
        earningsCalendar?: { date: string }[];
      };
      return (body.earningsCalendar ?? []).map((e) => e.date).sort()[0] ?? null;
    },
  };
}

export interface Estimate {
  date: string;
  horizon: string;
  eps: number | null;
  eps90DaysAgo: number | null;
  analysts: number;
}

/**
 * Alpha Vantage sends its daily-limit message for bursts as well, so a refusal is tried once more
 * after a pause.
 */
export function alphaVantage(get: GetJson, key: string, pauseMs = 20_000) {
  const query = async (params: Record<string, string>, again = true): Promise<Row> => {
    const body = (await get('https://www.alphavantage.co/query', {
      ...params,
      apikey: key,
    })) as Row;
    // Limits and bad keys come back as a normal answer holding only a message, which can repeat
    // the key.
    const refusal = body.Information ?? body.Note ?? body['Error Message'];
    if (refusal) {
      if (again) {
        await new Promise((done) => setTimeout(done, pauseMs));
        return query(params, false);
      }
      throw new DataError(
        `Alpha Vantage refused ${params.function}: ${String(refusal).split(key).join('[key]')}`
      );
    }
    return body;
  };
  return {
    estimates: async (symbol: string): Promise<Estimate[]> => {
      const body = await query({ function: 'EARNINGS_ESTIMATES', symbol });
      return ((body.estimates ?? []) as Row[]).map((e) => ({
        date: String(e.date),
        horizon: String(e.horizon),
        eps: num(e.eps_estimate_average),
        eps90DaysAgo: num(e.eps_estimate_average_90_days_ago),
        analysts: num(e.eps_estimate_analyst_count) ?? 0,
      }));
    },
    /** `quarter` looks like 2026Q3. Returns an empty string when there is no transcript. */
    transcript: async (symbol: string, quarter: string): Promise<string> => {
      const body = await query({ function: 'EARNINGS_CALL_TRANSCRIPT', symbol, quarter });
      return ((body.transcript ?? []) as Row[])
        .map((part) => `${String(part.speaker)}: ${String(part.content)}`)
        .join('\n');
    },
  };
}

/** The `count` quarters ending with `last`, newest first, such as 2026Q3, 2026Q2. */
export function quartersBack(last: string, count: number): string[] {
  const [year, quarter] = last.split('Q').map(Number);
  return Array.from({ length: count }, (_, i) => {
    const n = year * 4 + quarter - 1 - i;
    return `${Math.floor(n / 4)}Q${(n % 4) + 1}`;
  });
}

export interface Listing {
  symbol: string;
  name: string;
}

/**
 * The SEC refuses automated downloads of its own ticker file from the cloud, so the S&P 500 and the
 * SEC's company numbers are kept in `data/`. See the README for how to refresh them.
 */
const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`./data/${name}.json`, import.meta.url), 'utf8'));

/** Every S&P 500 company, one share class each. */
export const sp500 = (): Listing[] => load('sp500');

/** Finds the SEC's number for any US-listed symbol, or null. */
export function cikFor(symbol: string): string | null {
  const cik = (load('ciks') as Record<string, number>)[symbol.replace(/[-/]/, '.')];
  return cik ? String(cik).padStart(10, '0') : null;
}

/** The names companies use in their filings for the two halves of free cash flow. */
export const CASH_FLOW = {
  operating: ['NetCashProvidedByUsedInOperatingActivities'],
  // PaymentsToAcquireProductiveAssets is left out: some utilities use it for only part of the total.
  spending: ['PaymentsToAcquirePropertyPlantAndEquipment'],
};

type Year = { end: string; value: number };

/** Operating cash flow minus capital spending, or null unless the newest year has both. */
export function freeCashFlow(operating: Year[], spending: Year[]): number | null {
  const [year] = operating;
  const spent = year && spending.find((s) => s.end === year.end);
  return spent ? year.value - spent.value : null;
}

export function sec(get: GetJson, userAgent = 'tradebuddy-picks') {
  const headers = { 'User-Agent': userAgent };
  return {
    /** Values of one reported item from annual reports, newest first. */
    annual: async (cik: string, concept: string): Promise<Year[]> => {
      const body = (await get(
        `https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/us-gaap/${concept}.json`,
        {},
        headers
      )) as { units?: Record<string, Row[]> };
      return annualValues(Object.values(body.units ?? {})[0] ?? []);
    },
    /** The same item under any of several names; takes the name with the newest year. */
    async annualAny(cik: string, concepts: string[]): Promise<Year[]> {
      const found: Year[][] = [];
      for (const concept of concepts) {
        const values = await this.annual(cik, concept).catch((error: DataError) => {
          // 404 means the company does not use this name. Anything else is a real failure.
          if (error.status === 404) return [];
          throw error;
        });
        if (values.length) found.push(values);
      }
      return found.sort((a, b) => b[0].end.localeCompare(a[0].end))[0] ?? [];
    },
    /** Recent filings of the given forms, newest first, with links. */
    filings: async (cik: string, forms: string[], limit = 12) => {
      const body = (await get(`https://data.sec.gov/submissions/CIK${cik}.json`, {}, headers)) as {
        filings: { recent: Record<string, string[]> };
      };
      const r = body.filings.recent;
      return r.form
        .map((form, i) => ({
          form,
          date: r.filingDate[i],
          items: r.items?.[i] ?? '',
          url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${r.accessionNumber[i].replace(/-/g, '')}/${r.primaryDocument[i]}`,
        }))
        .filter((f) => forms.includes(f.form))
        .slice(0, limit);
    },
  };
}

/** Keeps full-year (or year-end) values from 10-K filings, using the latest filing for each year. */
export function annualValues(facts: Row[]) {
  const byEnd = new Map<string, { end: string; value: number; filed: string }>();
  for (const f of facts) {
    if (!String(f.form).startsWith('10-K')) continue;
    if (f.start) {
      const days = (Date.parse(String(f.end)) - Date.parse(String(f.start))) / 86_400_000;
      if (days < 340 || days > 380) continue;
    }
    const entry = { end: String(f.end), value: Number(f.val), filed: String(f.filed) };
    const known = byEnd.get(entry.end);
    if (!known || known.filed < entry.filed) byEnd.set(entry.end, entry);
  }
  return [...byEnd.values()].sort((a, b) => b.end.localeCompare(a.end)).slice(0, 5);
}
