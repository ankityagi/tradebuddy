/**
 * TradeBuddy MVP - Repository Layer
 *
 * This file provides a clean API for CRUD operations on trades,
 * using Google Sheets as the backend storage.
 */

import type {
  Trade,
  CreateTradeInput,
  UpdateTradeInput,
  Campaign,
  CreateCampaignInput,
} from '../domain/types';
import { getSheetUrl, extractSpreadsheetId } from '../services/auth';
import * as sheets from '../services/sheets';

/**
 * Get the current spreadsheet ID from localStorage
 */
function getSpreadsheetId(): string {
  const sheetUrl = getSheetUrl();
  if (!sheetUrl) {
    throw new Error('No sheet connected. Please connect a Google Sheet first.');
  }
  const spreadsheetId = extractSpreadsheetId(sheetUrl);
  if (!spreadsheetId) {
    throw new Error('Invalid sheet URL');
  }
  return spreadsheetId;
}

/**
 * Parse option type from type field
 */
function parseOptionType(type: string): 'call' | 'put' | 'stock' {
  const typeLower = type.toLowerCase();
  if (typeLower === 'stock' || typeLower === 'stock buy' || typeLower === 'stock sell') {
    return 'stock';
  }
  if (typeLower.includes('call') || typeLower === 'cc') {
    return 'call';
  }
  return 'put';
}

/**
 * Parse side from type field
 */
function parseSide(type: string): 'buy' | 'sell' {
  const typeLower = type.toLowerCase();
  // CSP (Cash Secured Put) and CC (Covered Call) are sell positions
  if (typeLower === 'csp' || typeLower === 'cc') {
    return 'sell';
  }
  if (typeLower === 'stock sell') return 'sell';
  if (
    typeLower.includes('buy') ||
    typeLower === 'stock' ||
    typeLower === 'put' ||
    typeLower === 'call'
  ) {
    return 'buy';
  }
  return 'sell';
}

/**
 * Convert SheetTrade to Trade
 */
function sheetTradeToTrade(sheetTrade: sheets.SheetTrade, ticker: string): Trade {
  const optionType = parseOptionType(sheetTrade.type);
  const side = parseSide(sheetTrade.type);
  const isOpen = sheetTrade.status?.toLowerCase() === 'open';

  return {
    id: sheetTrade.id,
    ticker: sheetTrade.ticker || ticker,
    strategy: sheetTrade.type || 'singleOption', // Use Type from column B
    legs: [
      {
        type: optionType,
        side: side,
        strike: sheetTrade.strike,
        expiry: sheetTrade.expiry,
        quantity: sheetTrade.qty,
      },
    ],
    entryPrice: sheetTrade.premium ?? 0, // Premium from column I
    quantity: sheetTrade.qty,
    status: isOpen ? 'open' : 'closed',
    metrics: {
      rr: sheetTrade.roi ? sheetTrade.roi / 100 : undefined,
      delta: sheetTrade.delta || undefined, // Delta from column E
      iv: sheetTrade.iv ?? undefined, // IV from column F
    },
    createdAt: sheetTrade.opened,
    updatedAt: sheetTrade.opened,
    exitPrice: sheetTrade.exit ?? undefined,
    // A reused row can still hold the close date of the trade that was there before
    closedAt: isOpen ? undefined : sheetTrade.closedAt,
    realizedPL: sheetTrade.pnl ?? undefined,
    fee: sheetTrade.fee ?? undefined,
    notes: sheetTrade.notes,
    campaignId: sheetTrade.campaignId || undefined,
    tradeRole: (sheetTrade.tradeRole as Trade['tradeRole']) || undefined,
  };
}

/**
 * Format date as MM/DD/YY for Google Sheets
 */
function formatDateForSheet(isoDate: string): string {
  // Handle ISO format YYYY-MM-DD or full ISO timestamp
  const datePart = isoDate.split('T')[0];
  const [year, month, day] = datePart.split('-');
  if (!year || !month || !day) return isoDate;
  const yy = year.slice(-2); // Last 2 digits of year
  return `${month}/${day}/${yy}`;
}

/**
 * Convert Trade to SheetTrade (for creating/updating)
 */
function tradeToSheetTrade(
  trade: Trade | CreateTradeInput,
  ticker: string
): Omit<sheets.SheetTrade, 'id'> {
  const leg = trade.legs[0]; // Use first leg for single option trades
  const isCall = leg?.type === 'call';
  const isSell = leg?.side === 'sell';

  // Determine type (Stock, CSP, CC, Put, Call)
  let type = '';
  if (leg?.type === 'stock') {
    type = isSell ? 'Stock Sell' : 'Stock';
  } else if (isSell) {
    type = isCall ? 'CC' : 'CSP';
  } else {
    type = isCall ? 'Call' : 'Put';
  }

  // Get opened date from source.parsed.date if available, otherwise use today
  let openedDateRaw: string;
  if (trade.source?.parsed?.date && typeof trade.source.parsed.date === 'string') {
    openedDateRaw = trade.source.parsed.date;
  } else if ('createdAt' in trade) {
    openedDateRaw = trade.createdAt.split('T')[0];
  } else {
    openedDateRaw = new Date().toISOString().split('T')[0];
  }
  const openedDate = formatDateForSheet(openedDateRaw);

  // Format expiry date as MM/DD/YY
  const expiryFormatted = leg?.expiry ? formatDateForSheet(leg.expiry) : '';

  // Calculate DTE if expiry is set
  let dte: number | null = null;
  if (leg?.expiry) {
    const expiryDate = new Date(leg.expiry);
    const today = new Date();
    dte = Math.ceil((expiryDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (dte < 0) dte = 0;
  }

  // Use the recorded fee, or extract it (commission + fees) from source.parsed if available
  let fee: number | null = trade.fee ?? null;
  if (fee === null && trade.source?.parsed) {
    const commission =
      typeof trade.source.parsed.commission === 'number' ? trade.source.parsed.commission : 0;
    const fees = typeof trade.source.parsed.fees === 'number' ? trade.source.parsed.fees : 0;
    fee = commission + fees;
    if (fee === 0) fee = null;
  }

  return {
    ticker: ticker,
    type,
    strike: leg?.strike ?? 0,
    qty: trade.quantity,
    delta: 0, // Would need to be calculated or provided
    iv: null, // Would need to be calculated or provided
    opened: openedDate,
    expiry: expiryFormatted,
    dte,
    premium: trade.entryPrice ?? null,
    exit: trade.exitPrice ?? null,
    fee,
    pnl: trade.realizedPL ?? null,
    roi: null, // Would need to be calculated
    status: trade.status === 'open' ? 'OPEN' : 'CLOSED',
    notes: trade.notes ?? '',
    campaignId: trade.campaignId ?? '',
    tradeRole: trade.tradeRole ?? '',
  };
}

/**
 * Generate a simple UUID v4
 */
function generateId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Get current ISO timestamp
 */
function now(): string {
  return new Date().toISOString();
}

/**
 * Create a new trade and persist to Google Sheets
 */
export async function createTrade(input: CreateTradeInput): Promise<Trade> {
  const spreadsheetId = getSpreadsheetId();
  const sheetTrade = tradeToSheetTrade(input, input.ticker);

  const id = await sheets.addTrade(spreadsheetId, input.ticker, sheetTrade);

  const trade: Trade = {
    ...input,
    id,
    createdAt: now(),
    updatedAt: now(),
  };

  return trade;
}

/**
 * Find a trade's sheet row by ID
 */
async function findSheetTrade(id: string): Promise<sheets.SheetTrade | undefined> {
  const allTrades = await sheets.getAllTrades(getSpreadsheetId());
  return [...allTrades.values()].flat().find((t) => t.id === id);
}

/**
 * Get a trade by ID
 */
export async function getTrade(id: string): Promise<Trade | undefined> {
  const found = await findSheetTrade(id);
  return found && sheetTradeToTrade(found, sheets.parseTradeId(id).tab);
}

/**
 * Get all trades from all ticker tabs
 */
export async function getAllTrades(): Promise<Trade[]> {
  const spreadsheetId = getSpreadsheetId();
  const allTrades = await sheets.getAllTrades(spreadsheetId);

  const trades: Trade[] = [];
  for (const [ticker, sheetTrades] of allTrades) {
    for (const sheetTrade of sheetTrades) {
      trades.push(sheetTradeToTrade(sheetTrade, ticker));
    }
  }

  // Sort by date descending
  trades.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  return trades;
}

/**
 * Get all open trades
 */
export async function getOpenTrades(): Promise<Trade[]> {
  const all = await getAllTrades();
  return all.filter((t) => t.status === 'open');
}

/**
 * Get all closed trades
 */
export async function getClosedTrades(): Promise<Trade[]> {
  const all = await getAllTrades();
  return all.filter((t) => t.status === 'closed');
}

/**
 * Update a trade. Only the sheet columns the update changes are written. Changing the ticker
 * moves the trade to that ticker's tab, which gives it a new ID.
 */
export async function updateTrade(id: string, updates: UpdateTradeInput): Promise<void> {
  const spreadsheetId = getSpreadsheetId();
  const row = await findSheetTrade(id);

  if (!row) {
    throw new Error(`Trade ${id} not found`);
  }

  const { tab } = sheets.parseTradeId(id);
  const existing = sheetTradeToTrade(row, tab);
  const before = tradeToSheetTrade(existing, row.ticker);
  const after = tradeToSheetTrade({ ...existing, ...updates }, row.ticker);
  const changes = Object.fromEntries(
    Object.entries(after).filter(([key, value]) => value !== before[key as keyof typeof before])
  ) as Partial<typeof after>;

  const newTicker = updates.ticker?.trim().toUpperCase();
  if (newTicker && newTicker !== tab.toUpperCase()) {
    // Copy first and clear last, so a failure part way never loses the trade
    const newId = await sheets.moveTrade(spreadsheetId, { ...row, ...changes }, newTicker);
    for (const campaign of await getCampaigns()) {
      if (campaign.tradeIds.includes(id)) {
        const tradeIds = campaign.tradeIds.map((tradeId) => (tradeId === id ? newId : tradeId));
        await updateCampaign({ ...campaign, tradeIds });
      }
    }
    await sheets.clearTrade(spreadsheetId, id);
  } else if (Object.keys(changes).length > 0) {
    await sheets.updateTrade(spreadsheetId, id, changes);
  }
}

/**
 * Delete a trade
 */
export async function deleteTrade(id: string): Promise<void> {
  // For now, we'll mark the trade as deleted by clearing its data
  // A full implementation would remove the row from the sheet
  if (!(await findSheetTrade(id))) {
    throw new Error(`Trade ${id} not found`);
  }

  await sheets.clearTrade(getSpreadsheetId(), id);
}

/**
 * Close a trade with realized P/L, dated today
 */
export async function closeTrade(id: string, exitPrice: number, realizedPL: number): Promise<void> {
  if (!(await findSheetTrade(id))) {
    throw new Error(`Trade ${id} not found`);
  }

  // Local date, so closing in the evening does not record tomorrow
  const today = new Date();
  const month = String(today.getMonth() + 1).padStart(2, '0');
  const day = String(today.getDate()).padStart(2, '0');

  await sheets.updateTrade(getSpreadsheetId(), id, {
    status: 'CLOSED',
    exit: exitPrice,
    pnl: realizedPL,
    dte: 0,
    closedAt: formatDateForSheet(`${today.getFullYear()}-${month}-${day}`),
  });
}

/**
 * Get trades filtered by ticker (case-insensitive substring match)
 */
export async function getTradesByTicker(ticker: string): Promise<Trade[]> {
  const allTrades = await getAllTrades();
  const normalizedTicker = ticker.toLowerCase();
  return allTrades.filter((t) => t.ticker.toLowerCase().includes(normalizedTicker));
}

/**
 * Clear all trades (not implemented for Google Sheets)
 */
export async function clearAllTrades(): Promise<void> {
  console.warn('clearAllTrades is not implemented for Google Sheets backend');
}

// ---------------------------------------------------------------------------
// Campaign repository functions
// ---------------------------------------------------------------------------

function sheetCampaignToCampaign(sc: sheets.SheetCampaign): Campaign {
  return {
    id: sc.id,
    ticker: sc.ticker,
    type: sc.type as Campaign['type'],
    status: sc.status as Campaign['status'],
    phase: sc.phase as Campaign['phase'],
    tradeIds: sc.tradeIds
      ? sc.tradeIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    assignedStrike: sc.assignedStrike ?? undefined,
    assignedAt: sc.assignedAt || undefined,
    leapsCost: sc.leapsCost ?? undefined,
    leapsStrike: sc.leapsStrike ?? undefined,
    leapsExpiry: sc.leapsExpiry || undefined,
    startedAt: sc.startedAt,
    completedAt: sc.completedAt || undefined,
    notes: sc.notes || undefined,
  };
}

function campaignToSheetCampaign(c: Campaign): sheets.SheetCampaign {
  return {
    id: c.id,
    ticker: c.ticker,
    type: c.type,
    status: c.status,
    phase: c.phase,
    tradeIds: c.tradeIds.join(','),
    assignedStrike: c.assignedStrike ?? null,
    assignedAt: c.assignedAt ?? '',
    leapsCost: c.leapsCost ?? null,
    leapsStrike: c.leapsStrike ?? null,
    leapsExpiry: c.leapsExpiry ?? '',
    startedAt: c.startedAt,
    completedAt: c.completedAt ?? '',
    notes: c.notes ?? '',
  };
}

/**
 * Get all campaigns
 */
export async function getCampaigns(): Promise<Campaign[]> {
  const spreadsheetId = getSpreadsheetId();
  const sheetCampaigns = await sheets.readCampaigns(spreadsheetId);
  return sheetCampaigns.map(sheetCampaignToCampaign);
}

/**
 * Get all active campaigns, optionally filtered by ticker
 */
export async function getActiveCampaigns(ticker?: string): Promise<Campaign[]> {
  const all = await getCampaigns();
  return all.filter(
    (c) => c.status === 'active' && (!ticker || c.ticker.toUpperCase() === ticker.toUpperCase())
  );
}

/**
 * Get a single campaign by ID
 */
export async function getCampaignById(id: string): Promise<Campaign | undefined> {
  const all = await getCampaigns();
  return all.find((c) => c.id === id);
}

/**
 * Create a new campaign
 */
export async function createCampaign(input: CreateCampaignInput): Promise<Campaign> {
  const spreadsheetId = getSpreadsheetId();
  const campaign: Campaign = {
    ...input,
    id: generateId(),
  };
  await sheets.writeCampaign(spreadsheetId, campaignToSheetCampaign(campaign));
  return campaign;
}

/**
 * Update an existing campaign (full replace)
 */
export async function updateCampaign(campaign: Campaign): Promise<void> {
  const spreadsheetId = getSpreadsheetId();
  await sheets.updateCampaign(spreadsheetId, campaignToSheetCampaign(campaign));
}

/**
 * Link a trade to a campaign: adds tradeId to campaign.tradeIds and updates
 * the trade row's Q (CampaignID) and R (TradeRole) columns.
 */
export async function linkTradeToCampaign(
  tradeId: string,
  campaignId: string,
  tradeRole: Trade['tradeRole']
): Promise<void> {
  const campaign = await getCampaignById(campaignId);
  if (!campaign) throw new Error(`Campaign ${campaignId} not found`);

  // Update the trade row with campaignId + tradeRole
  const trade = await getTrade(tradeId);
  if (!trade) throw new Error(`Trade ${tradeId} not found`);

  // If linking a stock assignment, set assignedStrike on the campaign
  const isStockAssignment =
    tradeRole === 'assignment' &&
    (trade.legs[0]?.type === 'stock' || trade.strategy.toLowerCase() === 'stock');
  if (isStockAssignment && campaign.type === 'wheel') {
    campaign.assignedStrike = trade.entryPrice;
    campaign.assignedAt = campaign.assignedAt ?? new Date().toISOString();
    campaign.phase = 'assigned';
  }

  // Add tradeId if not already present
  if (!campaign.tradeIds.includes(tradeId)) {
    campaign.tradeIds = [...campaign.tradeIds, tradeId];
  }
  await updateCampaign(campaign);

  await updateTrade(tradeId, {
    campaignId,
    tradeRole: tradeRole as Trade['tradeRole'],
  });
}

/**
 * Unlink a trade from its campaign: removes tradeId from campaign.tradeIds
 * and clears the trade's campaignId and tradeRole columns.
 */
export async function unlinkTradeFromCampaign(tradeId: string, campaignId: string): Promise<void> {
  const campaign = await getCampaignById(campaignId);
  if (campaign) {
    campaign.tradeIds = campaign.tradeIds.filter((id) => id !== tradeId);
    await updateCampaign(campaign);
  }

  await updateTrade(tradeId, { campaignId: undefined, tradeRole: undefined });
}
