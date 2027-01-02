import { describe, expect, it, vi } from 'vitest';
import { addDays } from '../../picks/dates.ts';
import { buildUrl, DataError, paced } from '../../picks/http.ts';
import {
  estimateChange,
  guidanceRecord,
  pullbackHolding,
  scoreStock,
  type ScoreInput,
} from '../../picks/score.ts';
import { screen, sectorFund, sectorLead, type Clients } from '../../picks/screen.ts';
import {
  alphaVantage,
  annualValues,
  cikFor,
  finnhub,
  freeCashFlow,
  parseMetrics,
  quartersBack,
  sec,
  sp500,
} from '../../picks/sources.ts';
import {
  buildTrade,
  realizedVolatility,
  volatilityLevel,
  type Limits,
  type Trade,
} from '../../picks/trades.ts';
import { parseChain, type OptionQuote } from '../../picks/tradier.ts';
import { decide, type Case } from '../../picks/verdict.ts';

const TODAY = '2026-12-30';

describe('network guard', () => {
  it('allows market data and blocks accounts, orders and other hosts', () => {
    expect(buildUrl('https://api.tradier.com/v1/markets/quotes', { symbols: 'A' }).search).toBe(
      '?symbols=A'
    );
    for (const url of [
      'https://api.tradier.com/v1/accounts/1/orders',
      'https://api.tradier.com/v1/markets/../accounts/1/orders',
      'https://api.tradier.com/v1/user/profile',
      'http://api.tradier.com/v1/markets/quotes',
      'https://example.com/v1/markets/quotes',
    ]) {
      expect(() => buildUrl(url), url).toThrow('Blocked');
    }
  });

  it('keeps pacing after a failed call', async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce(1);
    const slow = paced(get, 1);
    await expect(slow('a')).rejects.toThrow('no');
    await expect(slow('b')).resolves.toBe(1);
  });
});

describe('sources', () => {
  it('reads chains with one, many or no contracts', () => {
    const row = {
      symbol: 'X',
      option_type: 'put',
      strike: 50,
      expiration_date: '2027-02-05',
      bid: 1,
      ask: 1.1,
      open_interest: 500,
      greeks: { delta: -0.3, mid_iv: 0, smv_vol: 0.4 },
    };
    expect(parseChain({ options: null })).toEqual([]);
    expect(parseChain({ options: { option: row } })).toMatchObject([{ type: 'put', iv: 0.4 }]);
    expect(
      parseChain({ options: { option: [row, { ...row, greeks: null }] } })[1].delta
    ).toBeNull();
  });

  it('marks old quotes and empty Greeks', () => {
    const now = Date.parse('2026-12-31T19:00:00Z');
    const row = (age: number, delta: number) => ({
      bid_date: now - age,
      ask_date: now,
      greeks: { delta, updated_at: '2026-12-31 18:59:58' },
    });
    const chain = parseChain({ options: { option: [row(0, 0.5), row(7_200_000, 0)] } });
    expect(chain.map((o) => o.stale)).toEqual([false, true]);
    expect(chain.map((o) => o.delta)).toEqual([0.5, null]);
    expect(chain[0].greeksAsOf).toBe('2026-12-31 18:59:58');
  });

  it('knows the S&P 500 and the SEC number of every company in it', () => {
    const symbols = sp500().map((c) => c.symbol);
    expect(symbols.length).toBeGreaterThan(480);
    expect(new Set(symbols.map(cikFor)).size).toBe(symbols.length);
    expect(symbols.every(cikFor)).toBe(true);
    expect(cikFor('AAPL')).toBe('0000320193');
    expect(cikFor('BRK-B')).toBe(cikFor('BRK.B'));
    expect(cikFor('NOTREAL')).toBeNull();
  });

  it('treats absent ratios as missing, not zero', () => {
    const m = parseMetrics({ metric: { peTTM: null, revenueGrowthTTMYoy: 0 } });
    expect(m.pe).toBeNull();
    expect(m.revenueGrowth).toBe(0);
  });

  it('keeps five real years of P/E even when some are empty', () => {
    const pe = [null, 20, -3, 21, 22, 23, 24, 25].map((v) => ({ v }));
    expect(parseMetrics({ series: { annual: { pe } } }).peHistory).toEqual([20, 21, 22, 23, 24]);
  });

  it('asks for news in short slices and drops repeats', async () => {
    const asked: string[] = [];
    const api = finnhub(async (_url, params) => {
      asked.push(`${params?.from} ${params?.to}`);
      const at = Date.parse(String(params?.from)) / 1000;
      return [
        { url: 'same', datetime: at, headline: 'a', source: 's' },
        { url: `only ${params?.from}`, datetime: at, headline: 'b', source: 's' },
      ];
    });
    const news = await api.news('A', '2026-12-20', '2026-12-30');
    expect(asked).toEqual([
      '2026-12-20 2026-12-24',
      '2026-12-25 2026-12-29',
      '2026-12-30 2026-12-30',
    ]);
    expect(news).toHaveLength(4);
    expect(news[0].date).toBe('2026-12-30');
  });

  it('works out free cash flow only when the newest year has both halves', () => {
    const year = (end: string, value: number) => ({ end, value });
    expect(freeCashFlow([year('2025', 100), year('2024', 9)], [year('2025', 130)])).toBe(-30);
    expect(freeCashFlow([year('2025', 100), year('2022', 9)], [year('2022', 1)])).toBeNull();
    expect(freeCashFlow([], [])).toBeNull();
  });

  it('ignores cash flow figures that disagree', () => {
    const flow = (ttm: number | null, year: number | null) =>
      parseMetrics({ metric: { pfcfShareTTM: ttm, cashFlowPerShareAnnual: year } }).freeCashFlow;
    expect([flow(5, 4), flow(-5, -4), flow(5, null)]).toEqual([5, -5, 5]);
    expect([flow(5, -4), flow(-5, 4), flow(null, 4)]).toEqual([null, null, null]);
  });

  it('asks for busy news slices again one day at a time', async () => {
    const asked: string[] = [];
    const api = finnhub(async (_url, params) => {
      const { from, to } = params as { from: string; to: string };
      asked.push(`${from} ${to}`);
      return Array.from({ length: from === to ? 110 : 249 }, (_, i) => ({
        url: `${from} ${to} ${i}`,
        datetime: Date.parse(from) / 1000,
      }));
    });
    expect(await api.news('A', '2026-12-01', '2026-12-05')).toHaveLength(550);
    expect(asked).toHaveLength(6);
  });

  it('reports an Alpha Vantage limit without leaking the key', async () => {
    const api = alphaVantage(
      async () => ({ Information: 'key SECRET is over the limit' }),
      'SECRET',
      1
    );
    const error = await api.estimates('A').catch((e: Error) => e);
    expect((error as Error).message).toContain('refused');
    expect((error as Error).message).not.toContain('SECRET');
  });

  it('tries a refused Alpha Vantage request once more', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ Information: 'slow down' })
      .mockResolvedValueOnce({ transcript: [{ speaker: 'CEO', content: 'Hello' }] });
    expect(await alphaVantage(get, 'k', 1).transcript('A', '2026Q3')).toContain('Hello');
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('counts quarters back across years', () => {
    expect(quartersBack('2026Q2', 4)).toEqual(['2026Q2', '2026Q1', '2025Q4', '2025Q3']);
  });

  it('keeps only real insider buys and sales', async () => {
    const trade = { name: 'X', change: -5, transactionDate: '2026-12-01', transactionPrice: 9 };
    const api = finnhub(async () => ({
      data: [
        { ...trade, transactionCode: 'S' },
        { ...trade, transactionCode: 'A' },
      ],
    }));
    expect(await api.insiderTrades('A', '2026-01-01', '2026-12-31')).toEqual([
      { name: 'X', date: '2026-12-01', type: 'sale', shares: 5, price: 9 },
    ]);
  });

  it('treats an unused filing name as empty but reports a real failure', async () => {
    const failing = (status: number) =>
      sec(async () => {
        throw new DataError('no', status);
      }).annualAny('1', ['X']);
    expect(await failing(404)).toEqual([]);
    await expect(failing(403)).rejects.toThrow('no');
  });

  it('keeps full years and the latest filing for each', () => {
    const fact = {
      form: '10-K',
      start: '2025-01-01',
      end: '2025-12-31',
      val: 1,
      filed: '2026-02-01',
    };
    expect(
      annualValues([
        fact,
        { ...fact, val: 2, filed: '2027-02-01' },
        { ...fact, start: '2025-10-01', val: 9, filed: '2028-01-01' },
        { ...fact, form: '10-Q', val: 9, filed: '2028-01-01' },
      ])
    ).toMatchObject([{ value: 2 }]);
  });
});

const bars = (closes: number[]) =>
  closes.map((close, i) => ({ date: addDays('2026-01-01', i), close }));
const fell = bars([...Array(40).keys()].map((i) => 100 - i));
const strong: ScoreInput = {
  metrics: {
    marketCapMillions: 50_000,
    high52: 100,
    revenueGrowth: 25,
    operatingMargin: 30,
    freeCashFlow: 4,
    debtToEquity: 0.2,
    pe: 15,
    peHistory: [30, 28, 26],
  },
  price: 70,
  peerPes: [25, 30, 35],
  estimates: [{ date: '2027-12-31', horizon: 'year', eps: 11, eps90DaysAgo: 10, analysts: 20 }],
  guidanceRaised: true,
  bars: [...fell, ...bars([...Array(20).keys()].map((i) => 65 + i * 0.5))],
  sectorLead: [1, 2, 3],
};

describe('scoring', () => {
  it('gives a stock that is strong everywhere 100 points', () => {
    expect(scoreStock(strong, TODAY)).toMatchObject({ total: 100, missing: [] });
  });

  it('gives missing data no points and names it', () => {
    const score = scoreStock({ ...strong, estimates: null, sectorLead: [] }, TODAY);
    expect(score.total).toBe(70);
    expect(score.missing).toEqual(['estimate changes', 'sector trend']);
  });

  it('does not count a loss as a cheap valuation', () => {
    const score = scoreStock({ ...strong, metrics: { ...strong.metrics, pe: -5 } }, TODAY);
    expect(score.parts.valuation).toBe(0);
  });

  it('ignores past periods and handles negative estimates', () => {
    const e = { horizon: 'year', eps: -1, eps90DaysAgo: -2, analysts: 5 };
    expect(estimateChange([{ ...e, date: '2027-12-31' }], TODAY)).toBe(0.5);
    expect(estimateChange([{ ...e, date: '2025-12-31' }], TODAY)).toBeNull();
  });

  it('is not swayed by rows without analysts or by one odd row', () => {
    const row = (eps: number, analysts = 20) => ({
      date: '2027-12-31',
      horizon: 'year',
      eps,
      eps90DaysAgo: 100,
      analysts,
    });
    expect(estimateChange([row(150, 0)], TODAY)).toBeNull();
    expect(estimateChange([row(115, 0), row(99), row(101), row(140)], TODAY)).toBeCloseTo(0.01);
  });

  it('tells a pullback that is holding from a continuing slide', () => {
    expect(pullbackHolding(strong.bars)).toBe(true);
    expect(pullbackHolding(bars([...Array(60).keys()].map((i) => 100 - i)))).toBe(false);
    expect(pullbackHolding(bars([1, 2]))).toBeNull();
  });

  it('scores guidance, and refuses with under four quarters', () => {
    const q = (quarter: string, actual: number) => ({ quarter, low: 90, high: 110, actual });
    expect(guidanceRecord([q('2026Q1', 1)]).note).toBe('not enough data');
    const record = guidanceRecord([
      q('2026Q1', 100),
      q('2026Q2', 120),
      q('2026Q3', 80),
      q('2025Q4', 100),
    ]);
    expect(record.metOrBeat).toBe(0.75);
    expect(record.averageGapFromMidpoint).toBeCloseTo(0);
    const wide = ['1', '2', '3', '4'].map((n) => q(`2026Q${n}`, 130));
    expect(guidanceRecord(wide).note).toContain('cautious');
  });
});

describe('screen', () => {
  it('matches sectors and measures their lead', () => {
    expect(sectorFund('Semiconductors')).toBe('XLK');
    expect(sectorFund('Something else')).toBeNull();
    const flat = bars(Array(260).fill(100));
    const up = bars([...Array(259).fill(100), 110]);
    expect(sectorLead(up, flat).map(Math.round)).toEqual([10, 10, 10]);
    expect(sectorLead([], flat)).toEqual([]);
  });

  it('drops small and foreign companies and survives a failed lookup', async () => {
    const api = {
      sec: { annualAny: async () => [] },
      finnhub: {
        metrics: async (symbol: string) => {
          if (symbol === 'BROKEN') throw new Error('down');
          return { ...strong.metrics, marketCapMillions: symbol === 'SMALL' ? 5 : 50_000 };
        },
        profile: async (symbol: string) => ({
          name: symbol,
          country: symbol === 'ABROAD' ? 'CH' : 'US',
          industry: 'Software',
        }),
        price: async () => 70,
        peers: async () => ['P1', 'P2', 'P3'],
      },
      alphaVantage: null,
      tradier: { history: async () => strong.bars },
    } as unknown as Clients;
    const result = await screen(api, {
      today: TODAY,
      companies: ['BIG', 'SMALL', 'ABROAD', 'BROKEN', 'SKIP'].map((symbol) => ({
        symbol,
        name: symbol,
      })),
      offset: 0,
      limit: 10,
      exclude: ['SKIP'],
      shortlist: 5,
    });
    expect(result.candidates.map((c) => c.symbol)).toEqual(['BIG']);
    expect(result.candidates[0].screen).toBe('quality on sale');
    expect(result.candidates[0].score.missing).toContain('estimate changes');
    expect(result.problems).toEqual(['BROKEN ratios: down']);
  });
});

describe('verdict rules', () => {
  const base: Case = {
    bull: 75,
    bear: 50,
    missingKeyResearch: [],
    daysToEarnings: 40,
    volatility: 'normal',
    peak: 'years away',
    gladToOwnLower: true,
    sharesOwned: 0,
    upsideLimited: false,
    optionsTradable: true,
  };
  const cases: [string, Partial<Case>, string, string | null][] = [
    ['missing research', { missingKeyResearch: ['financials'] }, 'leave alone', null],
    ['a close call', { bear: 66 }, 'leave alone', null],
    ['a lead of exactly 10', { bear: 65 }, 'options', 'LEAPS call or PMCC'],
    ['earnings in seven days', { daysToEarnings: 7 }, 'wait', null],
    ['earnings already past', { daysToEarnings: -1 }, 'options', 'LEAPS call or PMCC'],
    ['high volatility', { volatility: 'high' }, 'options', 'cash-secured put'],
    ['peak within a year', { peak: 'within a year' }, 'options', 'call spread'],
    [
      'peak within a year, low volatility',
      { peak: 'within a year', volatility: 'low' },
      'options',
      'long call',
    ],
    [
      'owned with limited upside',
      { peak: 'already peaked', sharesOwned: 100, upsideLimited: true },
      'options',
      'covered call',
    ],
    ['owned', { peak: 'already peaked', sharesOwned: 100 }, 'hold', null],
    ['poor option prices', { optionsTradable: false }, 'stock', null],
    ['a small bear win', { bull: 50, bear: 69 }, 'leave alone', null],
    ['a bear win of exactly 20', { bull: 50, bear: 70 }, 'options', 'put spread'],
    [
      'a clear bear win, low volatility',
      { bull: 40, bear: 70, volatility: 'low' },
      'options',
      'long put',
    ],
    [
      'a clear bear win, poor prices',
      { bull: 40, bear: 70, optionsTradable: false },
      'leave alone',
      null,
    ],
  ];
  it.each(cases)('handles %s', (_name, change, action, structure) => {
    expect(decide({ ...base, ...change })).toMatchObject({ action, structure });
  });
});

describe('trades', () => {
  const limits: Limits = { freeCash: 20_000, costBasis: 95, nextEarnings: null, exDividend: null };
  const quote = (
    type: 'call' | 'put',
    strike: number,
    days: number,
    delta: number,
    price: number
  ): OptionQuote => ({
    symbol: `${type}${strike}-${days}`,
    type,
    strike,
    expiration: addDays(TODAY, days),
    bid: price - 0.05,
    ask: price + 0.05,
    openInterest: 1000,
    delta,
    iv: 0.4,
    greeksAsOf: null,
    stale: false,
  });
  const chain = [
    quote('put', 95, 37, -0.28, 2.5),
    quote('call', 110, 37, 0.25, 2),
    quote('call', 80, 400, 0.8, 28),
    quote('call', 100, 100, 0.55, 8),
    quote('call', 115, 100, 0.3, 3),
    quote('put', 100, 100, -0.55, 8),
    quote('put', 85, 100, -0.3, 3),
  ];
  const build = (structure: Parameters<typeof buildTrade>[0], change: Partial<Limits> = {}) =>
    buildTrade(structure, chain, TODAY, { ...limits, ...change }) as Trade & { none?: string };

  it('prices a cash-secured put and leaves by 21 days before expiry', () => {
    expect(build('cash-secured put')).toMatchObject({
      cost: -250,
      maxLoss: 9250,
      exitBy: addDays(TODAY, 16),
    });
    expect(build('cash-secured put', { freeCash: 9000 }).none).toContain('$9500');
  });

  it('looks further out for a short put only when told to', () => {
    const later = [quote('put', 95, 49, -0.28, 2.5)];
    expect(buildTrade('cash-secured put', later, TODAY, limits)).toHaveProperty('none');
    expect(
      buildTrade('cash-secured put', later, TODAY, { ...limits, shortFallbackDays: 60 })
    ).toMatchObject({ exitBy: addDays(TODAY, 28) });
  });

  it('flags earnings before a short put expires and refuses one too close to the price', () => {
    const nextEarnings = addDays(TODAY, 10);
    expect(build('cash-secured put', { nextEarnings }).notes.join()).toContain(nextEarnings);
    const close = [quote('put', 98, 37, -0.37, 3)];
    expect(buildTrade('cash-secured put', close, TODAY, limits)).toHaveProperty('none');
  });

  it('refuses a put that pays under 2%', () => {
    const cheap = [quote('put', 95, 37, -0.28, 1.5)];
    expect(buildTrade('cash-secured put', cheap, TODAY, limits)).toHaveProperty('none');
  });

  it('builds a PMCC whose short strike covers its cost', () => {
    const pmcc = build('LEAPS call or PMCC');
    expect(pmcc).toMatchObject({ structure: 'PMCC', cost: 2600, maxLoss: 2600, stopAtLoss: 1300 });
    expect(pmcc.exitBy).toBe(addDays(TODAY, 310));
    expect(pmcc.notes).toContain('Open both legs as one combined order');
  });

  it('falls back to a LEAPS call when the short strike would lock in a loss', () => {
    const dear = [quote('call', 80, 400, 0.8, 40), quote('call', 110, 37, 0.25, 2)];
    expect(buildTrade('LEAPS call or PMCC', dear, TODAY, limits)).toMatchObject({
      structure: 'LEAPS call',
    });
  });

  it('builds call and put spreads with a capped loss', () => {
    expect(build('call spread')).toMatchObject({ cost: 500, maxLoss: 500 });
    expect(build('put spread').legs.map((l) => l.strike)).toEqual([100, 85]);
  });

  it('sells covered calls only above cost basis, and flags earnings and dividends', () => {
    expect(build('covered call', { costBasis: 120 })).toHaveProperty('none');
    expect(build('covered call', { costBasis: null })).toHaveProperty('none');
    const notes = build('covered call', {
      nextEarnings: addDays(TODAY, 20),
      exDividend: addDays(TODAY, 10),
    }).notes.join(' ');
    expect(notes).toContain(addDays(TODAY, 20));
    expect(notes).toContain(addDays(TODAY, 9));
  });

  it('will not trade thin, wide or badly matched contracts', () => {
    const only = (change: Partial<OptionQuote>) =>
      buildTrade('long put', [{ ...quote('put', 100, 100, -0.6, 8), ...change }], TODAY, limits);
    expect(only({})).toMatchObject({ structure: 'long put', exitBy: addDays(TODAY, 93) });
    expect(only({ openInterest: 5 })).toHaveProperty('none');
    expect(only({ stale: true })).toHaveProperty('none');
    expect(only({ bid: 6 })).toHaveProperty('none');
    expect(only({ delta: -0.1 })).toHaveProperty('none');
  });

  it('compares implied with realized volatility', () => {
    expect(realizedVolatility(bars(Array(31).fill(100)))).toBe(0);
    expect(realizedVolatility(bars([1, 2]))).toBeNull();
    // One jump and its rebound do not count.
    expect(realizedVolatility(bars([...Array(10).fill(100), 86, ...Array(20).fill(100)]))).toBe(0);
    expect([0.5, 0.33, 0.25].map((iv) => volatilityLevel(iv, 0.3))).toEqual([
      'high',
      'normal',
      'low',
    ]);
  });
});
