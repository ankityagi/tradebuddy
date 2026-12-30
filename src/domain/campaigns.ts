/**
 * Campaign calculation utilities for Wheel and PMCC strategies.
 * All functions are pure — no side effects, no API calls.
 */

import type { Campaign, Trade, WheelPhase, PMCCPhase } from './types';

/**
 * Total net premium collected for a campaign (across CSPs, CCs, rolls, short calls)
 * net of fees. Returns dollar amount (not per-share).
 */
export function campaignPremiumCollected(campaign: Campaign, trades: Trade[]): number {
  return trades
    .filter(
      (t) =>
        t.campaignId === campaign.id &&
        t.tradeRole &&
        ['csp', 'cc', 'roll', 'short_call'].includes(t.tradeRole)
    )
    .reduce((sum, t) => {
      const leg = t.legs[0];
      const isStock = leg?.type === 'stock' || t.strategy.toLowerCase() === 'stock';
      if (isStock) return sum;
      const gross = t.entryPrice * t.quantity * 100;
      const fee = t.fee ?? 0;
      return sum + gross - fee;
    }, 0);
}

/**
 * Number of contracts in the campaign (derived from the first CSP or LEAPS trade).
 */
export function campaignContracts(campaign: Campaign, trades: Trade[]): number {
  const anchor = trades.find(
    (t) => t.campaignId === campaign.id && (t.tradeRole === 'csp' || t.tradeRole === 'leaps')
  );
  return anchor?.quantity ?? 1;
}

/**
 * Wheel Adjusted Cost Basis per share.
 * ACB = assignedStrike − (totalNetPremium / (contracts × 100))
 * Returns null if the wheel hasn't been assigned yet.
 */
export function wheelACB(campaign: Campaign, trades: Trade[]): number | null {
  if (campaign.type !== 'wheel' || campaign.assignedStrike == null) return null;
  const contracts = campaignContracts(campaign, trades);
  const totalPremium = campaignPremiumCollected(campaign, trades);
  const perShare = totalPremium / (contracts * 100);
  return campaign.assignedStrike - perShare;
}

/**
 * PMCC Adjusted Cost Basis per share.
 * ACB = leapsCost − (totalNetPremium / (contracts × 100))
 */
export function pmccACB(campaign: Campaign, trades: Trade[]): number | null {
  if (campaign.type !== 'pmcc' || campaign.leapsCost == null) return null;
  const contracts = campaignContracts(campaign, trades);
  const totalPremium = campaignPremiumCollected(campaign, trades);
  return campaign.leapsCost - totalPremium / (contracts * 100);
}

/**
 * Sum of all closed trade realizedPL values within a campaign.
 */
export function campaignNetPL(campaign: Campaign, trades: Trade[]): number {
  return trades
    .filter((t) => {
      if (t.campaignId !== campaign.id) return false;
      if (t.status !== 'closed') return false;
      if (t.realizedPL == null) return false;
      const leg = t.legs[0];
      const isStock = leg?.type === 'stock' || t.strategy.toLowerCase() === 'stock';
      return !isStock;
    })
    .reduce((sum, t) => sum + (t.realizedPL ?? 0), 0);
}

/**
 * Whether a campaign is profitable (net P&L > 0).
 * Only meaningful for completed campaigns.
 */
export function campaignIsWin(campaign: Campaign, trades: Trade[]): boolean {
  return campaignNetPL(campaign, trades) > 0;
}

/**
 * Infer the TradeRole a parsed trade should have within a campaign,
 * based on the trade's side, option type, and DTE. A call sold against an active PMCC campaign is
 * a short call; otherwise it is a covered call.
 */
export function inferTradeRole(
  optionType: 'call' | 'put',
  side: 'buy' | 'sell',
  dte?: number,
  campaignType?: Campaign['type']
): Trade['tradeRole'] {
  if (side === 'sell' && optionType === 'put') return 'csp';
  if (side === 'sell' && optionType === 'call') {
    return campaignType === 'pmcc' ? 'short_call' : 'cc';
  }
  // Deep ITM long-dated call → LEAPS for PMCC
  if (side === 'buy' && optionType === 'call' && dte != null && dte > 180) return 'leaps';
  return undefined;
}

/**
 * Whether a trade with this role can be added to the campaign in its current phase.
 */
export function isRoleCompatibleWithCampaign(
  role: Trade['tradeRole'],
  campaign: Campaign
): boolean {
  if (campaign.type === 'wheel') {
    if (role === 'csp') return campaign.phase === 'selling_puts';
    if (role === 'cc') return campaign.phase === 'assigned' || campaign.phase === 'selling_calls';
    if (role === 'roll') return true;
  }
  if (campaign.type === 'pmcc') {
    if (role === 'short_call') {
      return campaign.phase === 'leaps_open' || campaign.phase === 'selling_calls';
    }
    if (role === 'roll') return true;
  }
  return false;
}

/**
 * What campaign type does this trade role suggest starting?
 */
export function suggestedCampaignType(role: Trade['tradeRole']): Campaign['type'] | null {
  if (role === 'csp') return 'wheel';
  if (role === 'leaps') return 'pmcc';
  return null;
}

/**
 * Advance the wheel phase based on what just happened.
 */
export function nextWheelPhase(
  current: WheelPhase,
  event: 'csp_added' | 'assigned' | 'cc_added' | 'called_away' | 'exited'
): WheelPhase {
  switch (event) {
    case 'csp_added':
      return 'selling_puts';
    case 'assigned':
      return 'assigned';
    case 'cc_added':
      return 'selling_calls';
    case 'called_away':
      return 'called_away';
    case 'exited':
      return 'exited';
    default:
      return current;
  }
}

/**
 * Human-readable label for any phase value.
 */
export function phaseLabel(phase: WheelPhase | PMCCPhase): string {
  const labels: Record<string, string> = {
    selling_puts: 'Selling Puts',
    assigned: 'Assigned',
    selling_calls: 'Selling Calls',
    called_away: 'Called Away',
    exited: 'Exited Early',
    leaps_open: 'LEAPS Open',
    closed: 'Closed',
  };
  return labels[phase] ?? phase;
}

/**
 * Wheel phase ordered list for progress display.
 */
export const WHEEL_PHASES: WheelPhase[] = [
  'selling_puts',
  'assigned',
  'selling_calls',
  'called_away',
];

/**
 * PMCC phase ordered list for progress display.
 */
export const PMCC_PHASES: PMCCPhase[] = ['leaps_open', 'selling_calls', 'closed'];
