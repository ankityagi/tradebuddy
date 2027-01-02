/**
 * Command line for the daily picks job. Every command prints JSON.
 *
 *   npm run picks -- check
 *   npm run picks -- screen --offset 0 --limit 300 --shortlist 8 --exclude AAA,BBB
 *   npm run picks -- research SYMBOL
 *   npm run picks -- transcripts SYMBOL --last 2026Q3 --count 8 --out DIRECTORY
 *   npm run picks -- decide judged.json
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays, daysBetween } from './dates.ts';
import { getJson, paced } from './http.ts';
import { CASH_FLOW, cikFor, quartersBack, sp500 } from './sources.ts';
import { clients, screen, type Clients } from './screen.ts';
import {
  buildTrade,
  realizedVolatility,
  tradable,
  volatilityLevel,
  type Limits,
} from './trades.ts';
import type { OptionQuote } from './tradier.ts';
import { decide, type Case } from './verdict.ts';

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const [command, ...args] = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? (args[at + 1] ?? fallback) : fallback;
};
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

/** Chains for the expirations a trade could use: one to five months, and 12 to 18 months. */
async function usefulChains(api: Clients, symbol: string): Promise<OptionQuote[]> {
  const dates = (await api.tradier.expirations(symbol)).filter((date) => {
    const days = daysBetween(today, date);
    return (
      (days >= 30 && days <= 45) || (days >= 60 && days <= 150) || (days >= 365 && days <= 550)
    );
  });
  const chains = [];
  for (const date of dates) chains.push(...(await api.tradier.chain(symbol, date)));
  return chains;
}

async function optionsView(api: Clients, symbol: string) {
  const price = await api.tradier.price(symbol);
  const chain = await usefulChains(api, symbol);
  const bars = await api.tradier.history(symbol, addDays(today, -90), today);
  const nearMoney = chain.filter(
    (o) => daysBetween(today, o.expiration) <= 45 && o.iv !== null && o.type === 'call'
  );
  nearMoney.sort((a, b) => Math.abs(a.strike - price) - Math.abs(b.strike - price));
  const implied = nearMoney[0]?.iv ?? null;
  const realized = realizedVolatility(bars);
  return {
    price,
    chain,
    summary: {
      price,
      impliedVolatility: implied,
      realizedVolatility: realized,
      volatility: implied && realized ? volatilityLevel(implied, realized) : null,
      tradableContracts: chain.filter(tradable).length,
      greeksAsOf:
        chain
          .map((o) => o.greeksAsOf ?? '')
          .sort()
          .pop() || null,
      contracts: chain.length,
    },
  };
}

/** Tries one small request per source and says what came back, without showing any key. */
async function check(api: Clients) {
  const test = async (call: () => Promise<string>) => {
    try {
      return await call();
    } catch (error) {
      return `FAILED: ${(error as Error).message}`;
    }
  };
  return {
    sec: await test(async () => {
      const filings = await api.sec.filings(cikFor('AAPL')!, ['10-K']);
      return filings.length ? 'ok' : 'FAILED: no filings returned';
    }),
    finnhub: await test(async () => {
      const m = await api.finnhub.metrics('AAPL');
      return m.marketCapMillions ? 'ok' : 'FAILED: no ratios returned';
    }),
    alphaVantage: await test(async () => {
      if (!api.alphaVantage) return 'FAILED: ALPHAVANTAGE_API_KEY is not set';
      const estimates = await api.alphaVantage.estimates('IBM');
      return estimates.length ? `ok, ${estimates.length} estimates` : 'FAILED: no estimates';
    }),
    tradier: await test(async () => {
      const dates = await api.tradier.expirations('SPY');
      const date = dates.find((d) => daysBetween(today, d) >= 30);
      if (!date) return 'FAILED: no expirations returned';
      const chain = await api.tradier.chain('SPY', date);
      const priced = chain.filter((o) => o.bid > 0).length;
      const greeks = chain.filter((o) => o.delta !== null).length;
      const verdict = priced && greeks ? 'ok' : 'FAILED';
      return `${verdict}, ${chain.length} contracts, ${priced} with a bid, ${greeks} with Greeks`;
    }),
  };
}

async function research(api: Clients, symbol: string) {
  const cik = cikFor(symbol);
  if (!cik) throw new Error(`${symbol} is not in the SEC's list`);
  const missing: string[] = [];
  const attempt = async <T>(what: string, call: () => Promise<T>): Promise<T | null> => {
    try {
      return await call();
    } catch (error) {
      missing.push(`${what}: ${(error as Error).message}`);
      return null;
    }
  };
  const annual = async (label: string, concepts: string[]) => {
    const values = await attempt(label, () => api.sec.annualAny(cik, concepts));
    if (!values) return null;
    if (!values.length) missing.push(`${label}: not reported under a known name`);
    return values.length ? values : null;
  };
  const { finnhub } = api;
  return {
    symbol,
    asOf: today,
    financials: {
      revenue: await annual('revenue', [
        'RevenueFromContractWithCustomerExcludingAssessedTax',
        'RevenueFromContractWithCustomerIncludingAssessedTax',
        'Revenues',
        'SalesRevenueNet',
      ]),
      operatingIncome: await annual('operating income', ['OperatingIncomeLoss']),
      netIncome: await annual('net income', ['NetIncomeLoss']),
      operatingCashFlow: await annual('operating cash flow', CASH_FLOW.operating),
      capitalSpending: await annual('capital spending', CASH_FLOW.spending),
      longTermDebt: await annual('long-term debt', [
        'LongTermDebt',
        'LongTermDebtNoncurrent',
        'UnsecuredLongTermDebt',
      ]),
      dilutedShares: await annual('share count', [
        'WeightedAverageNumberOfDilutedSharesOutstanding',
      ]),
    },
    ratios: await attempt('ratios', () => finnhub.metrics(symbol)),
    peers: await attempt('peers', () => finnhub.peers(symbol)),
    news: await attempt('news', () => finnhub.news(symbol, addDays(today, -30), today)),
    nextEarnings: await attempt('earnings date', () =>
      finnhub.nextEarnings(symbol, today, addDays(today, 100))
    ),
    filings: await attempt('filings', () =>
      api.sec.filings(cik, ['8-K', 'DEF 14A', '10-K', '10-Q'], 40)
    ),
    insiderTrades: await attempt('insider trades', () =>
      finnhub.insiderTrades(symbol, addDays(today, -365), today)
    ),
    options: await attempt('options', async () => (await optionsView(api, symbol)).summary),
    missing,
  };
}

/** Saves earnings call transcripts as text files. Each quarter uses one Alpha Vantage request. */
async function transcripts(api: Clients, symbol: string) {
  const alpha = api.alphaVantage;
  if (!alpha) throw new Error('ALPHAVANTAGE_API_KEY is not set');
  const directory = option('out', '');
  const last = option('last', '');
  if (!directory || !/^\d{4}Q[1-4]$/.test(last)) throw new Error('Give --out and --last 2026Q3');
  mkdirSync(directory, { recursive: true });
  const saved: string[] = [];
  const missing: string[] = [];
  for (const quarter of quartersBack(last, Number(option('count', '8')))) {
    try {
      const text = await alpha.transcript(symbol, quarter);
      if (!text) {
        missing.push(`${quarter}: no transcript`);
        continue;
      }
      const file = join(directory, `${symbol}-${quarter}.txt`);
      writeFileSync(file, text);
      saved.push(file);
    } catch (error) {
      // A refusal after the retry means the day's requests are used up, so asking again is no help.
      missing.push(`${quarter} and earlier: ${(error as Error).message}`);
      break;
    }
  }
  return { symbol, saved, missing };
}

/** Reads {"symbol", "case", "limits"} from a file, applies the rules and prices a trade. */
async function decideFrom(api: Clients, path: string) {
  const input = JSON.parse(readFileSync(path, 'utf8')) as {
    symbol: string;
    case: Omit<Case, 'volatility' | 'optionsTradable' | 'daysToEarnings'>;
    limits: Limits;
  };
  const view = await optionsView(api, input.symbol);
  const { nextEarnings } = input.limits;
  const verdict = decide({
    ...input.case,
    daysToEarnings: nextEarnings ? daysBetween(today, nextEarnings) : null,
    volatility: view.summary.volatility ?? 'normal',
    optionsTradable: view.summary.volatility !== null && view.summary.tradableContracts > 0,
  });
  const trade = verdict.structure
    ? buildTrade(verdict.structure, view.chain, today, input.limits)
    : null;
  return { symbol: input.symbol, asOf: today, options: view.summary, verdict, trade };
}

// Finnhub's free plan allows 60 requests a minute.
// Alpha Vantage refuses bursts, so its requests are spread out.
const api = clients(
  { slow: paced(getJson, 1_050), plain: paced(getJson, 250), alpha: paced(getJson, 3_000) },
  process.env
);

try {
  if (command === 'check') {
    const result = await check(api);
    print(result);
    if (JSON.stringify(result).includes('FAILED')) process.exitCode = 1;
  } else if (command === 'screen') {
    print(
      await screen(api, {
        today,
        companies: sp500(),
        offset: Number(option('offset', '0')),
        limit: Number(option('limit', '300')),
        shortlist: Number(option('shortlist', '8')),
        exclude: option('exclude', '').split(',').filter(Boolean),
      })
    );
  } else if (command === 'research' && args[0]) {
    print(await research(api, args[0].toUpperCase()));
  } else if (command === 'transcripts' && args[0]) {
    print(await transcripts(api, args[0].toUpperCase()));
  } else if (command === 'decide' && args[0]) {
    print(await decideFrom(api, args[0]));
  } else {
    console.error('Use: check | screen | research SYMBOL | transcripts SYMBOL | decide FILE');
    process.exitCode = 2;
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
