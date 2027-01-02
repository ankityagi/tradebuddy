/**
 * The only way the picks code reaches the network. It can send GET requests to a short list of
 * market-data paths and nothing else, so a brokerage token can never be used to place a trade.
 */
const ALLOWED: Record<string, RegExp> = {
  'api.tradier.com': /^\/v1\/markets\//,
  'finnhub.io': /^\/api\/v1\//,
  'www.alphavantage.co': /^\/query$/,
  'data.sec.gov': /^\/(submissions|api\/xbrl)\//,
};

export type Params = Record<string, string | number | boolean | undefined>;
export type GetJson = (
  url: string,
  params?: Params,
  headers?: Record<string, string>
) => Promise<unknown>;

export class DataError extends Error {
  /** The HTTP status, when the source answered with an error. */
  status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

export function buildUrl(url: string, params: Params = {}): URL {
  const target = new URL(url);
  const path = ALLOWED[target.hostname];
  if (target.protocol !== 'https:' || !path || !path.test(target.pathname)) {
    throw new DataError(`Blocked request to ${target.hostname}${target.pathname}`);
  }
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) target.searchParams.set(key, String(value));
  }
  return target;
}

export const getJson: GetJson = async (url, params, headers = {}) => {
  const target = buildUrl(url, params);
  // The query can hold a key, so errors name only the host and path.
  const where = `${target.hostname}${target.pathname}`;
  let response: Response;
  try {
    response = await fetch(target, {
      method: 'GET',
      headers: { Accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new DataError(`Could not reach ${where}`);
  }
  if (!response.ok) {
    throw new DataError(`${where} answered ${response.status}`, response.status);
  }
  try {
    return await response.json();
  } catch {
    throw new DataError(`${where} did not return JSON`);
  }
};

/** Runs calls one after another with a minimum gap, to stay inside a provider's rate limit. */
export function paced(get: GetJson, gapMs: number): GetJson {
  let queue: Promise<unknown> = Promise.resolve();
  let last = 0;
  return (...args) => {
    const run = queue.then(async () => {
      const wait = last + gapMs - Date.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      last = Date.now();
      return get(...args);
    });
    queue = run.catch(() => undefined);
    return run;
  };
}
