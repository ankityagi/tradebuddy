export type Structure =
  | 'cash-secured put'
  | 'LEAPS call or PMCC'
  | 'call spread'
  | 'long call'
  | 'covered call'
  | 'put spread'
  | 'long put';

export interface Case {
  /** The judge's points for each side, out of 100. */
  bull: number;
  bear: number;
  /** Research items the judge needed and did not have. */
  missingKeyResearch: string[];
  daysToEarnings: number | null;
  volatility: 'low' | 'normal' | 'high';
  peak: 'already peaked' | 'within a year' | 'years away';
  gladToOwnLower: boolean;
  sharesOwned: number;
  upsideLimited: boolean;
  /** False when option prices are too wide or too thin to trade. */
  optionsTradable: boolean;
}

export interface Verdict {
  action: 'leave alone' | 'wait' | 'stock' | 'options' | 'hold';
  structure: Structure | null;
  reason: string;
}

/** Turns the judge's scores into an action. The first rule that fits wins. */
export function decide(c: Case): Verdict {
  const say = (
    action: Verdict['action'],
    reason: string,
    structure: Structure | null = null
  ): Verdict => ({ action, structure, reason });

  if (c.missingKeyResearch.length) {
    return say('leave alone', `Missing key research: ${c.missingKeyResearch.join(', ')}`);
  }
  const lead = c.bull - c.bear;
  if (Math.abs(lead) < 10) return say('leave alone', 'Neither side leads by 10 points');
  if (c.daysToEarnings !== null && c.daysToEarnings >= 0 && c.daysToEarnings <= 7) {
    return say('wait', 'Earnings are within seven days; judge again after the report');
  }

  if (lead < 0) {
    if (lead > -20) {
      const review = c.sharesOwned > 0 ? '; review the shares you own' : '';
      return say('leave alone', `The bear case wins by less than 20 points${review}`);
    }
    if (!c.optionsTradable) {
      return say('leave alone', 'The bear case wins clearly, but option prices are poor');
    }
    return say(
      'options',
      'The bear case wins by 20 points or more',
      c.volatility === 'low' ? 'long put' : 'put spread'
    );
  }

  if (c.optionsTradable) {
    if (c.volatility === 'high' && c.gladToOwnLower) {
      return say(
        'options',
        'Bull wins, volatility is high, and owning it lower is fine',
        'cash-secured put'
      );
    }
    if (c.peak === 'years away' && c.volatility !== 'high') {
      return say('options', 'Bull wins and the peak is years away', 'LEAPS call or PMCC');
    }
    if (c.peak === 'within a year') {
      return say(
        'options',
        'Bull wins and the peak is within a year',
        c.volatility === 'low' ? 'long call' : 'call spread'
      );
    }
  }
  if (c.sharesOwned >= 100) {
    return c.upsideLimited && c.optionsTradable
      ? say('options', 'You own the shares and the upside looks limited for now', 'covered call')
      : say('hold', 'Bull wins and you already own the shares');
  }
  return say('stock', 'Bull wins and no options trade fits; use a limit price');
}
