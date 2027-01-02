import type { Estimate, Metrics } from './sources.ts';
import type { DailyBar } from './tradier.ts';

/** Starting settings from the approved method. Change them here. */
export const SETTINGS = {
  minMarketCapMillions: 10_000,
  joinScore: 70,
  maxNewPerDay: 3,
  maxList: 20,
  pullbackFromHigh: 0.25,
};

export interface ScoreInput {
  metrics: Metrics;
  price: number | null;
  peerPes: number[];
  estimates: Estimate[] | null;
  /** From the latest earnings report; null when it has not been checked. */
  guidanceRaised: boolean | null;
  /** Daily closes, oldest first. */
  bars: DailyBar[];
  /** Sector fund return minus the S&P 500's over 3, 6 and 12 months, in percentage points. */
  sectorLead: number[];
}

export interface Score {
  total: number;
  parts: Record<'quality' | 'expectations' | 'valuation' | 'price' | 'theme', number>;
  /** Items that had no data. They earn no points. */
  missing: string[];
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Points rise in a straight line from 0 at `low` to `max` at `high`; `low` may exceed `high`. */
export function ramp(value: number, low: number, high: number, max: number): number {
  return max * Math.min(1, Math.max(0, (value - low) / (high - low)));
}

/**
 * Middle change in the consensus EPS over 90 days across upcoming periods, as a fraction. Periods
 * with fewer than three analysts are ignored, and the middle value keeps one odd row from deciding
 * the score. Both happen in the real data.
 */
export function estimateChange(estimates: Estimate[], today: string): number | null {
  const changes = estimates
    .filter((e) => e.date >= today && e.analysts >= 3 && e.eps !== null && e.eps90DaysAgo)
    .map((e) => (e.eps! - e.eps90DaysAgo!) / Math.abs(e.eps90DaysAgo!));
  return changes.length ? median(changes) : null;
}

/** True when the price is above its 20-day average and made no new 60-day low in the last 20 days. */
export function pullbackHolding(bars: DailyBar[]): boolean | null {
  if (bars.length < 60) return null;
  const closes = bars.slice(-60).map((b) => b.close);
  const recent = closes.slice(-20);
  return closes[59] > mean(recent) && Math.min(...recent) > Math.min(...closes.slice(0, 40));
}

export function scoreStock(input: ScoreInput, today: string): Score {
  const { metrics: m, price } = input;
  const missing: string[] = [];
  const points = <T>(name: string, value: T | null, score: (v: T) => number): number => {
    if (value === null) {
      missing.push(name);
      return 0;
    }
    return score(value);
  };

  const quality =
    points('revenue growth', m.revenueGrowth, (v) => ramp(v, 0, 20, 10)) +
    points('operating margin', m.operatingMargin, (v) => ramp(v, 0, 25, 8)) +
    points('free cash flow', m.freeCashFlow, (v) => (v > 0 ? 6 : 0)) +
    points('debt', m.debtToEquity, (v) => ramp(v, 2, 0.5, 6));

  const change = input.estimates && estimateChange(input.estimates, today);
  const expectations =
    points('estimate changes', change, (v) => ramp(v, 0, 0.05, 15)) +
    points('guidance change', input.guidanceRaised, (v) => (v ? 10 : 0));

  // A company with losses has no meaningful P/E, so it is treated as missing.
  const pe = m.pe !== null && m.pe > 0 ? m.pe : null;
  const against = (others: number[]) =>
    pe !== null && others.length >= 3 ? pe / median(others) : null;
  const valuation =
    points('valuation against own history', against(m.peHistory), (v) => ramp(v, 1.2, 0.8, 8)) +
    points('valuation against peers', against(input.peerPes), (v) => ramp(v, 1.2, 0.8, 7));

  const drop = price !== null && m.high52 ? 1 - price / m.high52 : null;
  const holding = pullbackHolding(input.bars);
  const setup =
    points('distance from 52-week high', drop, (v) => ramp(v, 0.05, SETTINGS.pullbackFromHigh, 5)) +
    points('price trend', holding, (v) => (v ? 10 : 0));

  const theme = points('sector trend', input.sectorLead.length ? input.sectorLead : null, (leads) =>
    ramp(leads.filter((lead) => lead > 0).length, 0, leads.length, 15)
  );

  const parts = { quality, expectations, valuation, price: setup, theme };
  const total = Math.round(Object.values(parts).reduce((sum, v) => sum + v, 0));
  return { total, parts, missing };
}

export interface GuidedQuarter {
  quarter: string;
  low: number;
  high: number;
  actual: number;
}

export interface GuidanceRecord {
  quarters: number;
  metOrBeat: number | null;
  averageGapFromMidpoint: number | null;
  note: string;
}

/** Scores up to eight quarters of guidance for one measure, such as revenue. */
export function guidanceRecord(all: GuidedQuarter[]): GuidanceRecord {
  const used = [...all].sort((a, b) => b.quarter.localeCompare(a.quarter)).slice(0, 8);
  if (used.length < 4) {
    return {
      quarters: used.length,
      metOrBeat: null,
      averageGapFromMidpoint: null,
      note: 'not enough data',
    };
  }
  const gaps = used.map((q) => {
    const mid = (q.low + q.high) / 2;
    return (q.actual - mid) / Math.abs(mid);
  });
  const metOrBeat = used.filter((q) => q.actual >= q.low).length / used.length;
  const alwaysWide = used.every((q) => q.actual > q.high) && Math.min(...gaps) > 0.05;
  return {
    quarters: used.length,
    metOrBeat,
    averageGapFromMidpoint: mean(gaps),
    note: alwaysWide ? 'beats widely every time, so guidance may be cautious' : '',
  };
}
