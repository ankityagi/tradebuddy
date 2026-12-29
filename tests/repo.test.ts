import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  createTrade,
  getTrade,
  getAllTrades,
  getOpenTrades,
  getClosedTrades,
  updateTrade,
  deleteTrade,
  closeTrade,
  getTradesByTicker,
  clearAllTrades,
} from '../src/data/repo';
import type { CreateTradeInput } from '../src/domain/types';
import { connectFakeSheets, type FakeSheets } from './fixtures/fake-sheets';

describe('Repository', () => {
  let sheet: FakeSheets;

  beforeEach(() => {
    sheet = connectFakeSheets();
    // addTrade warns when the spreadsheet has no Template tab to copy formulas from
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const sampleTradeInput: CreateTradeInput = {
    ticker: 'AAPL',
    strategy: 'vertical',
    legs: [
      { type: 'call', side: 'buy', strike: 150, quantity: 1 },
      { type: 'call', side: 'sell', strike: 155, quantity: 1 },
    ],
    entryPrice: 2.5,
    quantity: 1,
    status: 'open',
    metrics: {
      maxRisk: 250,
      maxReward: 250,
      rr: 1.0,
      breakeven: [152.5],
    },
    assessment: 'Test assessment',
  };

  describe('createTrade', () => {
    it('creates a trade with auto-generated id and timestamps', async () => {
      const trade = await createTrade(sampleTradeInput);

      expect(trade.id).toBeDefined();
      expect(trade.id).toBe('AAPL-2'); // Ticker tab + sheet row (row 1 is the header)
      expect(trade.createdAt).toBeDefined();
      expect(trade.updatedAt).toBeDefined();
      expect(trade.ticker).toBe('AAPL');
      expect(trade.status).toBe('open');
    });

    it('persists the trade to the database', async () => {
      const trade = await createTrade(sampleTradeInput);
      const retrieved = await getTrade(trade.id);

      expect(retrieved).toBeDefined();
      expect(retrieved?.id).toBe(trade.id);
      expect(retrieved?.ticker).toBe('AAPL');
      expect(sheet.tabs.get('AAPL')?.[1].slice(0, 4)).toEqual(['AAPL', 'Call', '150', '1']);
    });

    it('throws when no sheet is connected', async () => {
      localStorage.removeItem('tradebuddy_sheet_url');

      await expect(createTrade(sampleTradeInput)).rejects.toThrow('No sheet connected');
    });

    // Known bug: duplicating the Template tab does not invalidate the cached tab list, so the
    // new ticker tab stays invisible for up to 60 seconds.
    it.fails('shows a trade in a new tab duplicated from Template', async () => {
      connectFakeSheets(['Template']);
      const trade = await createTrade(sampleTradeInput);

      expect(await getTrade(trade.id)).toBeDefined();
    });
  });

  describe('getTrade', () => {
    it('retrieves a trade by id', async () => {
      const created = await createTrade(sampleTradeInput);
      const retrieved = await getTrade(created.id);

      // A sheet row holds one leg, so only the first leg and the row's columns round-trip
      expect(retrieved).toMatchObject({
        id: created.id,
        ticker: 'AAPL',
        legs: [{ type: 'call', side: 'buy', strike: 150, quantity: 1 }],
        entryPrice: 2.5,
        quantity: 1,
        status: 'open',
      });
    });

    it('returns undefined for non-existent id', async () => {
      const retrieved = await getTrade('non-existent-id');
      expect(retrieved).toBeUndefined();
    });
  });

  describe('getAllTrades', () => {
    it('returns empty array when no trades exist', async () => {
      const trades = await getAllTrades();
      expect(trades).toEqual([]);
    });

    it('returns all trades', async () => {
      await createTrade(sampleTradeInput);
      await createTrade({ ...sampleTradeInput, ticker: 'MSFT' });
      await createTrade({ ...sampleTradeInput, ticker: 'GOOGL' });

      const trades = await getAllTrades();
      expect(trades).toHaveLength(3);
    });
  });

  describe('getOpenTrades', () => {
    it('returns only open trades', async () => {
      await createTrade(sampleTradeInput);
      await createTrade({ ...sampleTradeInput, ticker: 'MSFT' });
      await createTrade({ ...sampleTradeInput, ticker: 'GOOGL', status: 'closed' });

      const openTrades = await getOpenTrades();
      expect(openTrades).toHaveLength(2);
      expect(openTrades.every((t) => t.status === 'open')).toBe(true);
    });
  });

  describe('getClosedTrades', () => {
    it('returns only closed trades', async () => {
      await createTrade(sampleTradeInput);
      await createTrade({ ...sampleTradeInput, ticker: 'MSFT', status: 'closed' });
      await createTrade({ ...sampleTradeInput, ticker: 'GOOGL', status: 'closed' });

      const closedTrades = await getClosedTrades();
      expect(closedTrades).toHaveLength(2);
      expect(closedTrades.every((t) => t.status === 'closed')).toBe(true);
    });
  });

  describe('updateTrade', () => {
    it('updates trade fields', async () => {
      const trade = await createTrade(sampleTradeInput);

      await updateTrade(trade.id, { entryPrice: 3.0, notes: 'Adjusted' });

      const updated = await getTrade(trade.id);
      expect(updated?.entryPrice).toBe(3.0);
      expect(updated?.notes).toBe('Adjusted');
    });

    // Known bug: the row is rewritten with the old ticker, so the edit is silently dropped.
    it.fails('updates the ticker', async () => {
      const trade = await createTrade(sampleTradeInput);

      await updateTrade(trade.id, { ticker: 'TSLA' });

      const trades = await getAllTrades();
      expect(trades.map((t) => t.ticker)).toEqual(['TSLA']);
    });

    it('preserves non-updated fields', async () => {
      const trade = await createTrade(sampleTradeInput);

      const before = await getTrade(trade.id);

      await updateTrade(trade.id, { notes: 'Adjusted' });

      const updated = await getTrade(trade.id);
      expect(updated).toEqual({ ...before, notes: 'Adjusted' });
    });

    // Known bug: updateTrade rebuilds the whole row, blanking the columns it does not carry over.
    it.fails('preserves the fee, delta, IV and exit price columns', async () => {
      const trade = await createTrade({
        ...sampleTradeInput,
        source: { kind: 'paste', parsed: { commission: 0.65, fees: 0.03 } },
      });
      const row = sheet.tabs.get('AAPL')![1];
      row[4] = '0.42'; // E: Delta
      row[5] = '35.00%'; // F: IV
      row[10] = '1.25'; // K: Exit
      const greeksExitAndFee = () =>
        [4, 5, 10, 11].map((column) => sheet.tabs.get('AAPL')![1][column]);
      const before = greeksExitAndFee();

      await updateTrade(trade.id, { notes: 'Adjusted' });

      expect(greeksExitAndFee()).toEqual(before);
    });
  });

  describe('deleteTrade', () => {
    it('deletes a trade', async () => {
      const trade = await createTrade(sampleTradeInput);

      await deleteTrade(trade.id);

      const retrieved = await getTrade(trade.id);
      expect(retrieved).toBeUndefined();
    });
  });

  describe('closeTrade', () => {
    it('closes a trade with exit price and realized P/L', async () => {
      const trade = await createTrade(sampleTradeInput);

      await closeTrade(trade.id, 3.5, 100);

      const closed = await getTrade(trade.id);
      expect(closed?.status).toBe('closed');
      expect(closed?.realizedPL).toBe(100);
      expect(sheet.tabs.get('AAPL')?.[1][10]).toBe('3.5'); // K: Exit
    });

    // Known bug: the Exit column is written but never read back into the trade.
    it.fails('returns the exit price of a closed trade', async () => {
      const trade = await createTrade(sampleTradeInput);

      await closeTrade(trade.id, 3.5, 100);

      expect((await getTrade(trade.id))?.exitPrice).toBe(3.5);
    });

    // Known bug: the sheet has no close date column, so the close date is lost.
    it.fails('records when the trade was closed', async () => {
      const trade = await createTrade(sampleTradeInput);

      await closeTrade(trade.id, 3.5, 100);

      expect((await getTrade(trade.id))?.closedAt).toBeDefined();
    });
  });

  describe('getTradesByTicker', () => {
    it('filters trades by ticker substring', async () => {
      await createTrade(sampleTradeInput); // AAPL
      await createTrade({ ...sampleTradeInput, ticker: 'MSFT' });
      await createTrade({ ...sampleTradeInput, ticker: 'GOOGL' });

      const trades = await getTradesByTicker('AA');
      expect(trades).toHaveLength(1);
      expect(trades[0].ticker).toBe('AAPL');
    });

    it('is case-insensitive', async () => {
      await createTrade(sampleTradeInput); // AAPL

      const trades = await getTradesByTicker('aapl');
      expect(trades).toHaveLength(1);
    });

    it('returns empty array when no matches', async () => {
      await createTrade(sampleTradeInput); // AAPL

      const trades = await getTradesByTicker('TSLA');
      expect(trades).toHaveLength(0);
    });
  });

  describe('clearAllTrades', () => {
    it('warns and leaves the sheet untouched, as bulk delete is not implemented', async () => {
      await createTrade(sampleTradeInput);
      await createTrade({ ...sampleTradeInput, ticker: 'MSFT' });
      await createTrade({ ...sampleTradeInput, ticker: 'GOOGL' });

      await clearAllTrades();

      expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining('not implemented'));
      expect(await getAllTrades()).toHaveLength(3);
    });
  });
});
