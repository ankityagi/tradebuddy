import type { GetJson } from './http.ts';
import { scoreStock, SETTINGS, type Score } from './score.ts';
import {
  alphaVantage,
  CASH_FLOW,
  cikFor,
  finnhub,
  freeCashFlow,
  sec,
  type Listing,
  type Metrics,
} from './sources.ts';
import { addDays } from './dates.ts';
import { tradier, type DailyBar } from './tradier.ts';

/** Sector funds, matched on words in Finnhub's industry names. The first match wins. */
const SECTOR_FUNDS: [RegExp, string][] = [
  [/semiconductor|software|technology|hardware|electronic|communications equip/i, 'XLK'],
  [/bank|insurance|financial/i, 'XLF'],
  [/pharma|biotech|health|life sciences/i, 'XLV'],
  [/energy|oil|gas/i, 'XLE'],
  [/utilit/i, 'XLU'],
  [/real estate/i, 'XLRE'],
  [/media|telecom|communication/i, 'XLC'],
  [/chemical|metal|mining|packaging|paper|building materials/i, 'XLB'],
  [/beverage|food|tobacco|consumer products/i, 'XLP'],
  [/retail|hotel|leisure|auto|textile|apparel|diversified consumer/i, 'XLY'],
  [/aerospace|machinery|airline|rail|road|logistic|construction|industrial|electrical/i, 'XLI'],
];
export const sectorFund = (industry: string) =>
  SECTOR_FUNDS.find(([words]) => words.test(industry))?.[1] ?? null;

/** Fund return minus market return over about 3, 6 and 12 months, in percentage points. */
export function sectorLead(fund: DailyBar[], market: DailyBar[]): number[] {
  const change = (bars: DailyBar[], days: number) =>
    bars[bars.length - 1].close / bars[bars.length - 1 - days].close - 1;
  return [63, 126, 251]
    .filter((days) => fund.length > days && market.length > days)
    .map((days) => (change(fund, days) - change(market, days)) * 100);
}

export interface Candidate {
  symbol: string;
  name: string;
  industry: string;
  price: number | null;
  screen: 'quality on sale' | 'strong business';
  score: Score;
}

export interface Clients {
  sec: ReturnType<typeof sec>;
  finnhub: ReturnType<typeof finnhub>;
  alphaVantage: ReturnType<typeof alphaVantage> | null;
  tradier: ReturnType<typeof tradier>;
}

export function clients(
  get: { slow: GetJson; plain: GetJson; alpha: GetJson },
  env: NodeJS.ProcessEnv
): Clients {
  const alphaKey = env.ALPHAVANTAGE_API_KEY;
  return {
    sec: sec(get.plain, env.SEC_USER_AGENT),
    finnhub: finnhub(get.slow, env.FINNHUB_API_KEY),
    alphaVantage: alphaKey ? alphaVantage(get.alpha, alphaKey) : null,
    tradier: tradier(get.plain, env.TRADIER_TOKEN),
  };
}

export interface ScreenOptions {
  today: string;
  companies: Listing[];
  /** Which part of the company list to look at. */
  offset: number;
  limit: number;
  /** Symbols to skip: already listed, sitting out, or in a wash-sale window. */
  exclude: string[];
  /** How many get the full score. Each one uses one of Alpha Vantage's 25 daily requests. */
  shortlist: number;
}

/** What a stock can earn from Finnhub's ratios alone, used to choose the shortlist. */
function firstPass(m: Metrics, today: string): number {
  return scoreStock(
    {
      metrics: m,
      price: null,
      peerPes: [],
      estimates: null,
      guidanceRaised: null,
      bars: [],
      sectorLead: [],
    },
    today
  ).total;
}

/** Scores a shortlist. One company's failed lookup lowers its score; it never stops the run. */
export async function screen(api: Clients, options: ScreenOptions) {
  const { today } = options;
  const problems: string[] = [];
  const attempt = async <T>(what: string, call: () => Promise<T>): Promise<T | null> => {
    try {
      return await call();
    } catch (error) {
      problems.push(`${what}: ${(error as Error).message}`);
      return null;
    }
  };

  const skip = new Set(options.exclude);
  const listings = options.companies
    .slice(options.offset, options.offset + options.limit)
    .filter((l) => !skip.has(l.symbol));

  const passed = [];
  for (const listing of listings) {
    const metrics = await attempt(`${listing.symbol} ratios`, () =>
      api.finnhub.metrics(listing.symbol)
    );
    if (!metrics || (metrics.marketCapMillions ?? 0) < SETTINGS.minMarketCapMillions) continue;
    passed.push({ ...listing, metrics, first: firstPass(metrics, today) });
  }
  passed.sort((a, b) => b.first - a.first);

  const yearAgo = addDays(today, -400);
  const history = (symbol: string) =>
    attempt(`${symbol} history`, () => api.tradier.history(symbol, yearAgo, today));
  const market = (await history('SPY')) ?? [];
  const funds = new Map<string, DailyBar[]>();

  const found: Candidate[] = [];
  for (const stock of passed) {
    if (found.length >= options.shortlist) break;
    const profile = await attempt(`${stock.symbol} profile`, () =>
      api.finnhub.profile(stock.symbol)
    );
    if (profile?.country !== 'US') continue;
    const price = await attempt(`${stock.symbol} price`, () => api.finnhub.price(stock.symbol));

    const fund = sectorFund(profile.industry);
    if (fund && !funds.has(fund)) funds.set(fund, (await history(fund)) ?? []);
    const lead = fund ? sectorLead(funds.get(fund)!, market) : [];

    const peers =
      (await attempt(`${stock.symbol} peers`, () => api.finnhub.peers(stock.symbol))) ?? [];
    const peerPes: number[] = [];
    for (const peer of peers.slice(0, 5)) {
      const pe = (await attempt(`${peer} ratios`, () => api.finnhub.metrics(peer)))?.pe;
      if (pe && pe > 0) peerPes.push(pe);
    }

    // Filings are the better source, but cost several requests, so only the shortlist gets them.
    const cik = cikFor(stock.symbol);
    const filed =
      cik &&
      (await attempt(`${stock.symbol} cash flow`, async () =>
        freeCashFlow(
          await api.sec.annualAny(cik, CASH_FLOW.operating),
          await api.sec.annualAny(cik, CASH_FLOW.spending)
        )
      ));
    const metrics = { ...stock.metrics, freeCashFlow: filed || stock.metrics.freeCashFlow };
    const onSale =
      price !== null &&
      metrics.high52 !== null &&
      price <= metrics.high52 * (1 - SETTINGS.pullbackFromHigh) &&
      (metrics.revenueGrowth ?? 0) > 0;
    const { alphaVantage: alpha } = api;
    found.push({
      symbol: stock.symbol,
      name: stock.name,
      industry: profile.industry,
      price,
      screen: onSale ? 'quality on sale' : 'strong business',
      score: scoreStock(
        {
          metrics,
          price,
          peerPes,
          estimates:
            alpha &&
            (await attempt(`${stock.symbol} estimates`, () => alpha.estimates(stock.symbol))),
          guidanceRaised: null,
          bars: (await history(stock.symbol)) ?? [],
          sectorLead: lead,
        },
        today
      ),
    });
  }
  found.sort((a, b) => b.score.total - a.score.total);
  return { looked: listings.length, largeEnough: passed.length, candidates: found, problems };
}
