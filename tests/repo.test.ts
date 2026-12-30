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
  createCampaign,
  getCampaignById,
  linkTradeToCampaign,
  unlinkTradeFromCampaign,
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

    it('shows a trade in a new tab duplicated from Template', async () => {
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

    it('updates the ticker', async () => {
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

    /** An AAPL call whose row also has values the app did not write itself */
    async function createFilledTrade() {
      const trade = await createTrade({
        ...sampleTradeInput,
        source: { kind: 'paste', parsed: { commission: 0.65, fees: 0.03 } },
      });
      const row = sheet.tabs.get('AAPL')![1];
      row[1] = 'LONG CALL'; // B: Type
      row[4] = '0.42'; // E: Delta
      row[5] = '35.00%'; // F: IV
      row[10] = '1.25'; // K: Exit
      row[12] = '=(K2-J2)*100'; // M: P/L
      row[13] = '=M2/J2'; // N: ROI
      return { trade, before: [...row] };
    }

    it('changes only the edited columns', async () => {
      const { trade, before } = await createFilledTrade();

      await updateTrade(trade.id, { notes: 'Adjusted', metrics: { maxRisk: 100 } });

      const expected = [...before];
      expected[15] = 'Adjusted'; // P: Notes
      expect(sheet.tabs.get('AAPL')![1]).toEqual(expected);
    });

    it('changes only the campaign columns when linking and unlinking', async () => {
      const { trade, before } = await createFilledTrade();
      const campaign = await createCampaign({
        ticker: 'AAPL',
        type: 'pmcc',
        status: 'active',
        phase: 'leaps_open',
        tradeIds: [],
        startedAt: '2026-01-02',
      });

      await linkTradeToCampaign(trade.id, campaign.id, 'leaps');

      const linked = [...before];
      linked[16] = campaign.id; // Q: CampaignID
      linked[17] = 'leaps'; // R: TradeRole
      expect(sheet.tabs.get('AAPL')![1]).toEqual(linked);

      await unlinkTradeFromCampaign(trade.id, campaign.id);

      expect(sheet.tabs.get('AAPL')![1]).toEqual(before);
    });

    it('moves a closed trade to the new ticker with its data and campaign link', async () => {
      const trade = await createTrade({ ...sampleTradeInput, fee: 0.68 });
      const campaign = await createCampaign({
        ticker: 'AAPL',
        type: 'pmcc',
        status: 'active',
        phase: 'leaps_open',
        tradeIds: [],
        startedAt: '2026-01-02',
      });
      await linkTradeToCampaign(trade.id, campaign.id, 'leaps');
      await closeTrade(trade.id, 3.5, 99.32);
      const before = await getTrade(trade.id);

      await updateTrade(trade.id, { ticker: 'TSLA', notes: 'Wrong ticker' });

      expect(await getAllTrades()).toEqual([
        { ...before, id: 'TSLA-2', ticker: 'TSLA', notes: 'Wrong ticker' },
      ]);
      expect((await getCampaignById(campaign.id))?.tradeIds).toEqual(['TSLA-2']);
    });

    it('moves an open trade onto the new tab formulas', async () => {
      sheet = connectFakeSheets(['Template']);
      sheet.tabs.get('Template')![1] = [...Array(12).fill(''), '=K2-J2', '=M2/J2'];
      await createTrade({ ...sampleTradeInput, ticker: 'TSLA' });
      const trade = await createTrade(sampleTradeInput);

      await updateTrade(trade.id, { ticker: 'TSLA' });

      expect(sheet.tabs.get('TSLA')![2].slice(12, 14)).toEqual(['=K3-J3', '=M3/J3']);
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

    it('returns the exit price of a closed trade', async () => {
      const trade = await createTrade(sampleTradeInput);

      await closeTrade(trade.id, 3.5, 100);

      expect((await getTrade(trade.id))?.exitPrice).toBe(3.5);
    });

    describe('close date', () => {
      beforeEach(() => {
        vi.useFakeTimers({ now: new Date(2026, 2, 31, 21, 30), toFake: ['Date'] });
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('records the local date the trade was closed', async () => {
        const trade = await createTrade(sampleTradeInput);

        await closeTrade(trade.id, 3.5, 100);

        expect((await getTrade(trade.id))?.closedAt).toBe('03/31/26');
        expect(sheet.tabs.get('AAPL')![0][18]).toBe('ClosedAt');
      });

      it('widens a tab that has no room for the column', async () => {
        const trade = await createTrade(sampleTradeInput);
        connectNarrowTab();

        await closeTrade(trade.id, 3.5, 100);

        expect((await getTrade(trade.id))?.closedAt).toBe('03/31/26');
      });

      it('leaves column S alone when it is already used for something else', async () => {
        const trade = await createTrade(sampleTradeInput);
        const rows = sheet.tabs.get('AAPL')!;
        rows[1][18] = 'my own note';

        await closeTrade(trade.id, 3.5, 100);

        expect(rows[1][18]).toBe('my own note');
        expect(rows[0][18]).toBeUndefined();
        const closed = await getTrade(trade.id);
        expect(closed?.status).toBe('closed');
        expect(closed?.closedAt).toBeUndefined();
      });

      it('does not carry over to a new trade that reuses the row', async () => {
        const trade = await createTrade(sampleTradeInput);
        await closeTrade(trade.id, 3.5, 100);
        await deleteTrade(trade.id);

        const reused = await createTrade(sampleTradeInput);

        expect(reused.id).toBe(trade.id);
        expect((await getTrade(reused.id))?.closedAt).toBeUndefined();
      });

      /** Reconnect to the same rows in a sheet whose AAPL tab ends at column R */
      function connectNarrowTab() {
        const rows = sheet.tabs.get('AAPL')!;
        sheet = connectFakeSheets(['AAPL']);
        sheet.tabs.set('AAPL', rows);
        sheet.columnCounts.set('AAPL', 18);
      }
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
