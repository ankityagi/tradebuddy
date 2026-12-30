/**
 * In-memory stand-in for the Google Sheets HTTP API.
 *
 * Implements only the endpoints src/services/sheets.ts calls, so tests exercise the real
 * repository and row-mapping code without any network access.
 */
import { vi } from 'vitest';

type Cell = string | number | null;

const API_PREFIX = '/v4/spreadsheets/';

function columnIndex(letters: string): number {
  return [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
}

function parseRange(range: string) {
  const m = range.match(/^(.+)!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
  if (!m) throw new Error(`Fake Sheets API: unsupported range "${range}"`);
  const [, tab, startCol, startRow, endCol = startCol, endRow = startRow] = m;
  return {
    tab,
    startCol: columnIndex(startCol),
    endCol: columnIndex(endCol),
    startRow: Number(startRow) - 1,
    endRow: Number(endRow) - 1,
  };
}

/** Like the real API, omit trailing empty cells and rows. */
function trimTrailing<T>(items: T[], isEmpty: (item: T) => boolean): T[] {
  let end = items.length;
  while (end > 0 && isEmpty(items[end - 1])) end--;
  return items.slice(0, end);
}

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function failure(message: string): Response {
  return reply({ error: { message } }, 400);
}

export class FakeSheets {
  /** Tab title -> rows, where rows[0] is row 1 of the sheet */
  readonly tabs = new Map<string, string[][]>();
  /** Tab title -> number of columns, when it differs from the default of 26 */
  readonly columnCounts = new Map<string, number>();

  constructor(tabs: string[] = []) {
    tabs.forEach((title) => this.tabs.set(title, []));
  }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'sheets.googleapis.com' || !url.pathname.startsWith(API_PREFIX)) {
      throw new Error(`Unexpected network request: ${url.href}`);
    }
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const [resource, , range] = url.pathname.slice(API_PREFIX.length).split('/');

    if (resource.endsWith(':batchUpdate')) return this.batchUpdate(body.requests);
    if (!range) return this.metadata();
    if (method === 'GET') return this.read(decodeURIComponent(range));
    if (method === 'PUT') return this.write(decodeURIComponent(range), body.values);
    if (range.endsWith(':append')) return this.append(decodeURIComponent(range), body.values);
    throw new Error(`Fake Sheets API: unsupported request ${method} ${url.pathname}`);
  };

  private columnCount(title: string): number {
    return this.columnCounts.get(title) ?? 26;
  }

  private metadata(): Response {
    const sheets = [...this.tabs.keys()].map((title, sheetId) => ({
      properties: { sheetId, title, gridProperties: { columnCount: this.columnCount(title) } },
    }));
    return reply({ sheets });
  }

  private read(range: string): Response {
    const { tab, startCol, endCol, startRow, endRow } = parseRange(range);
    const rows = this.tabs.get(tab);
    if (!rows) return failure(`Unable to parse range: ${range}`);
    if (endCol >= this.columnCount(tab)) return failure(`Range (${range}) exceeds grid limits.`);
    const values = Array.from(rows.slice(startRow, endRow + 1), (row) =>
      trimTrailing(
        Array.from((row ?? []).slice(startCol, endCol + 1), (cell) => cell ?? ''),
        (cell) => cell === ''
      )
    );
    return reply({ values: trimTrailing(values, (row) => row.length === 0) });
  }

  private write(range: string, values: Cell[][]): Response {
    const { tab, startCol, endCol, startRow } = parseRange(range);
    const rows = this.tabs.get(tab);
    if (!rows) return failure(`Unable to parse range: ${range}`);
    if (endCol >= this.columnCount(tab)) return failure(`Range (${range}) exceeds grid limits.`);
    values.forEach((cells, r) => {
      const row = (rows[startRow + r] ??= []);
      cells.forEach((cell, c) => {
        // The real API leaves a cell unchanged when it is sent null
        if (cell !== null) row[startCol + c] = String(cell);
      });
    });
    return reply({});
  }

  private append(range: string, values: Cell[][]): Response {
    const tab = range.replace(/:append$/, '');
    const nextRow = (this.tabs.get(tab)?.length ?? 0) + 1;
    return this.write(`${tab}!A${nextRow}`, values);
  }

  private batchUpdate(
    requests: Array<{
      addSheet?: { properties: { title: string } };
      duplicateSheet?: { sourceSheetId: number; newSheetName: string };
      appendDimension?: { sheetId: number; dimension: string; length: number };
    }>
  ): Response {
    for (const { addSheet, duplicateSheet, appendDimension } of requests) {
      if (appendDimension) {
        const tab = [...this.tabs.keys()][appendDimension.sheetId];
        this.columnCounts.set(tab, this.columnCount(tab) + appendDimension.length);
        continue;
      }
      const title = addSheet?.properties.title ?? duplicateSheet?.newSheetName;
      if (!title) throw new Error('Fake Sheets API: unsupported batchUpdate request');
      if (this.tabs.has(title)) return failure(`A sheet with the name "${title}" already exists.`);
      const source = duplicateSheet
        ? [...this.tabs.values()][duplicateSheet.sourceSheetId]
        : undefined;
      this.tabs.set(title, structuredClone(source ?? []));
    }
    return reply({});
  }
}

let spreadsheetCount = 0;

/**
 * Connect the app to a fresh fake spreadsheet: signs in, stores the sheet URL and routes
 * fetch to the fake. Undo with vi.unstubAllGlobals().
 */
export function connectFakeSheets(tabs: string[] = []): FakeSheets {
  // Unique ID per call, because sheets.ts caches the tab list per spreadsheet
  const spreadsheetId = `test-sheet-${++spreadsheetCount}`;
  const store = new Map([
    ['tradebuddy_auth', JSON.stringify({ isSignedIn: true, user: null, accessToken: 'token' })],
    ['tradebuddy_sheet_url', `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`],
  ]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });

  const fake = new FakeSheets(tabs);
  vi.stubGlobal('fetch', fake.fetch);
  return fake;
}
