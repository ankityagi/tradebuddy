import { describe, it, expect } from 'vitest';
import {
  campaignContracts,
  campaignPremiumCollected,
  inferTradeRole,
  isRoleCompatibleWithCampaign,
  pmccACB,
  wheelACB,
} from '../src/domain/campaigns';
import type { Campaign, LegSide, LegType, Trade, TradeRole } from '../src/domain/types';

const wheel: Campaign = {
  id: 'wheel-1',
  ticker: 'AAPL',
  type: 'wheel',
  status: 'active',
  phase: 'assigned',
  tradeIds: [],
  assignedStrike: 185,
  startedAt: '2026-01-02',
};

const pmcc: Campaign = {
  id: 'pmcc-1',
  ticker: 'TSLA',
  type: 'pmcc',
  status: 'active',
  phase: 'selling_calls',
  tradeIds: [],
  leapsCost: 45,
  startedAt: '2026-01-02',
};

const LEGS: Record<TradeRole, [LegType, LegSide]> = {
  csp: ['put', 'sell'],
  cc: ['call', 'sell'],
  roll: ['call', 'sell'],
  assignment: ['stock', 'buy'],
  leaps: ['call', 'buy'],
  short_call: ['call', 'sell'],
};

function trade(
  campaign: Campaign,
  tradeRole: TradeRole,
  entryPrice: number,
  overrides: Partial<Trade> = {}
): Trade {
  const [type, side] = LEGS[tradeRole];
  const quantity = overrides.quantity ?? 1;
  return {
    id: `${campaign.ticker}-2`,
    ticker: campaign.ticker,
    strategy: type === 'stock' ? 'stock' : 'singleOption',
    legs: [{ type, side, quantity }],
    entryPrice,
    quantity,
    status: 'open',
    metrics: {},
    createdAt: '2026-01-02',
    updatedAt: '2026-01-02',
    campaignId: campaign.id,
    tradeRole,
    ...overrides,
  };
}

describe('wheelACB', () => {
  it('subtracts put and call premium from the assigned strike', () => {
    // Example from STRATEGY_CAMPAIGNS.md: $185 - ($4.20 + $2.10) = $178.70
    const trades = [trade(wheel, 'csp', 4.2), trade(wheel, 'cc', 2.1)];

    expect(wheelACB(wheel, trades)).toBeCloseTo(178.7);
  });

  it('adds fees back to the basis', () => {
    const trades = [trade(wheel, 'csp', 4.2, { fee: 1 }), trade(wheel, 'cc', 2.1, { fee: 1 })];

    expect(wheelACB(wheel, trades)).toBeCloseTo(178.72);
  });

  it('spreads premium and fees over every contract', () => {
    const trades = [
      trade(wheel, 'csp', 4, { quantity: 3, fee: 3 }),
      trade(wheel, 'cc', 2, { quantity: 3, fee: 3 }),
    ];

    expect(wheelACB(wheel, trades)).toBeCloseTo(179.02);
  });

  it('includes net roll credits and debits', () => {
    const csp = trade(wheel, 'csp', 4);

    expect(wheelACB(wheel, [csp, trade(wheel, 'roll', 0.5)])).toBeCloseTo(180.5);
    expect(wheelACB(wheel, [csp, trade(wheel, 'roll', -0.5)])).toBeCloseTo(181.5);
  });

  it('ignores the assigned shares and trades outside the campaign', () => {
    const trades = [
      trade(wheel, 'csp', 4),
      trade(wheel, 'assignment', 185, { quantity: 100 }),
      trade(wheel, 'cc', 9, { campaignId: 'another-wheel' }),
      trade(wheel, 'cc', 9, { campaignId: undefined }),
    ];

    expect(wheelACB(wheel, trades)).toBeCloseTo(181);
  });

  it('equals the assigned strike when no premium was collected', () => {
    expect(wheelACB(wheel, [])).toBe(185);
  });

  it('is null before assignment and for PMCC campaigns', () => {
    const trades = [trade(wheel, 'csp', 4)];

    expect(wheelACB({ ...wheel, assignedStrike: undefined }, trades)).toBeNull();
    expect(wheelACB(pmcc, trades)).toBeNull();
  });
});

describe('pmccACB', () => {
  it('subtracts short call premium from the LEAPS cost', () => {
    const trades = [
      trade(pmcc, 'leaps', 45),
      trade(pmcc, 'short_call', 3),
      trade(pmcc, 'short_call', 2.5),
    ];

    expect(pmccACB(pmcc, trades)).toBeCloseTo(39.5);
  });

  it('spreads premium and fees over every contract', () => {
    const trades = [
      trade(pmcc, 'leaps', 45, { quantity: 2 }),
      trade(pmcc, 'short_call', 3, { quantity: 2, fee: 2 }),
    ];

    expect(pmccACB(pmcc, trades)).toBeCloseTo(42.01);
  });

  it('ignores trades outside the campaign', () => {
    const trades = [
      trade(pmcc, 'leaps', 45),
      trade(pmcc, 'short_call', 3),
      trade(pmcc, 'short_call', 9, { campaignId: 'another-pmcc' }),
    ];

    expect(pmccACB(pmcc, trades)).toBeCloseTo(42);
  });

  it('is null without a LEAPS cost and for wheel campaigns', () => {
    expect(pmccACB({ ...pmcc, leapsCost: undefined }, [])).toBeNull();
    expect(pmccACB(wheel, [])).toBeNull();
  });

  it('includes net roll credits', () => {
    const trades = [trade(pmcc, 'leaps', 45), trade(pmcc, 'short_call', 3), trade(pmcc, 'roll', 1)];

    expect(campaignPremiumCollected(pmcc, trades)).toBeCloseTo(400);
    expect(pmccACB(pmcc, trades)).toBeCloseTo(41);
  });
});

describe('campaignContracts', () => {
  it('uses the opening put or LEAPS quantity, not the short calls', () => {
    const trades = [trade(pmcc, 'short_call', 3), trade(pmcc, 'leaps', 45, { quantity: 4 })];

    expect(campaignContracts(pmcc, trades)).toBe(4);
  });

  it('defaults to one contract', () => {
    expect(campaignContracts(wheel, [])).toBe(1);
  });
});

describe('inferTradeRole', () => {
  it('recognises puts sold, calls sold and long-dated calls bought', () => {
    expect(inferTradeRole('put', 'sell', 30)).toBe('csp');
    expect(inferTradeRole('call', 'sell', 30)).toBe('cc');
    expect(inferTradeRole('call', 'buy', 400)).toBe('leaps');
  });

  it('does not label a bought call as a short call', () => {
    expect(inferTradeRole('call', 'buy', 30)).toBeUndefined();
  });

  it('labels a call sold against a PMCC as a short call', () => {
    expect(inferTradeRole('call', 'sell', 30, 'pmcc')).toBe('short_call');
    expect(inferTradeRole('call', 'sell', 30, 'wheel')).toBe('cc');
  });
});

describe('isRoleCompatibleWithCampaign', () => {
  it('accepts short calls in a PMCC from the first one until it closes', () => {
    const accepts = (phase: Campaign['phase']) =>
      isRoleCompatibleWithCampaign('short_call', { ...pmcc, phase });

    expect(accepts('leaps_open')).toBe(true);
    expect(accepts('selling_calls')).toBe(true);
    expect(accepts('closed')).toBe(false);
  });

  it('keeps Wheel and PMCC roles apart', () => {
    expect(isRoleCompatibleWithCampaign('cc', wheel)).toBe(true);
    expect(isRoleCompatibleWithCampaign('cc', pmcc)).toBe(false);
    expect(isRoleCompatibleWithCampaign('short_call', wheel)).toBe(false);
  });
});
