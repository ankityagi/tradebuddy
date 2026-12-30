import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { parseTradeText, ParsedTrade } from '../domain/parser';
import {
  createTrade,
  getActiveCampaigns,
  createCampaign,
  updateCampaign,
  getCampaignById,
  getAllTrades,
} from '../data/repo';
import type { CreateTradeInput, Strategy, LegSide, Campaign, Trade } from '../domain/types';
import { inferTradeRole } from '../domain/campaigns';
import { CampaignLinkBanner } from './CampaignLinkBanner';
import type { CampaignDecision } from './CampaignLinkBanner';

// Infer buy/sell from parsed trade fields
function inferSide(parsed: ParsedTrade): 'buy' | 'sell' {
  if (parsed.action === 'sell') return 'sell';
  if (parsed.action === 'buy') return 'buy';
  if (parsed.symbol?.startsWith('-')) return 'sell';
  if (parsed.amountSign === '+') return 'sell';
  return 'buy';
}

// Convert ParsedTrade to CreateTradeInput
function parsedToTradeInput(
  parsed: ParsedTrade,
  effectiveSide: 'buy' | 'sell'
): CreateTradeInput | null {
  if (!parsed.ticker || !parsed.type || parsed.strike === null) {
    return null;
  }

  const side: LegSide = effectiveSide;

  // Determine strategy based on side and type
  let strategy: Strategy = 'singleOption';
  if (side === 'sell' && parsed.type === 'put') {
    strategy = 'singleOption'; // CSP - will show as CSP in sheet
  } else if (side === 'sell' && parsed.type === 'call') {
    strategy = 'coveredCall'; // CC
  }

  return {
    ticker: parsed.ticker,
    strategy,
    legs: [
      {
        type: parsed.type,
        side,
        strike: parsed.strike,
        expiry: parsed.expiry || undefined,
        quantity: parsed.contracts || 1,
      },
    ],
    entryPrice: parsed.price || 0,
    quantity: parsed.contracts || 1,
    status: 'open',
    metrics: {},
    notes: parsed.symbol || '',
    source: {
      kind: 'paste',
      raw: JSON.stringify(parsed),
      parsed: parsed as unknown as Record<string, string | number | null>,
    },
  };
}

export function PastePanel() {
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<ParsedTrade[]>([]);
  const [hasError, setHasError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Campaign state
  const [activeCampaigns, setActiveCampaigns] = useState<Campaign[]>([]);
  const [campaignTrades, setCampaignTrades] = useState<Trade[]>([]);
  // Per-parsed-trade campaign decisions (keyed by index)
  const [decisions, setDecisions] = useState<Record<number, CampaignDecision>>({});
  // Per-parsed-trade side overrides (keyed by index)
  const [sideOverrides, setSideOverrides] = useState<Record<number, 'buy' | 'sell'>>({});

  const lastTradeDate =
    campaignTrades.length > 0
      ? campaignTrades.reduce(
          (latest, t) => (new Date(t.createdAt) > new Date(latest) ? t.createdAt : latest),
          campaignTrades[0].createdAt
        )
      : null;

  useEffect(() => {
    getActiveCampaigns()
      .then(setActiveCampaigns)
      .catch(() => {});
    getAllTrades()
      .then(setCampaignTrades)
      .catch(() => {});
  }, []);

  function getInferredRole(trade: ParsedTrade, index: number): Trade['tradeRole'] {
    // Closing an existing position does not open a new campaign leg
    if (trade.openClose === 'close') return undefined;
    const optionType = trade.type === 'call' ? 'call' : 'put';
    const side = sideOverrides[index] ?? inferSide(trade);
    let dte: number | undefined;
    if (trade.expiry) {
      const days = Math.ceil((new Date(trade.expiry).getTime() - Date.now()) / 86400000);
      dte = days > 0 ? days : 0;
    }
    return inferTradeRole(optionType, side, dte, getActiveCampaignForTrade(trade)?.type);
  }

  function getActiveCampaignForTrade(trade: ParsedTrade): Campaign | null {
    if (!trade.ticker) return null;
    return (
      activeCampaigns.find((c) => c.ticker.toUpperCase() === trade.ticker!.toUpperCase()) ?? null
    );
  }

  const onParse = () => {
    if (!text.trim()) {
      setHasError(true);
      setParsed([]);
      return;
    }
    setHasError(false);
    const res = parseTradeText(text);
    setParsed(res);
    setDecisions({});
  };

  const onClear = () => {
    setText('');
    setParsed([]);
    setHasError(false);
    setSaveError(null);
    setDecisions({});
    setSideOverrides({});
  };

  const onSaveTrade = async (parsedTrade: ParsedTrade, index: number) => {
    const effectiveSide = sideOverrides[index] ?? inferSide(parsedTrade);
    const tradeInput = parsedToTradeInput(parsedTrade, effectiveSide);
    if (!tradeInput) {
      setSaveError('Cannot save trade: missing required fields (ticker, type, or strike)');
      return;
    }

    setSaving(true);
    setSaveError(null);

    try {
      const decision = decisions[index];
      let campaignId: string | undefined;
      let tradeRole: Trade['tradeRole'];

      if (decision?.action === 'new') {
        // Determine initial phase based on the role being added
        let initialPhase: Campaign['phase'];
        if (decision.type === 'wheel') {
          initialPhase = decision.role === 'cc' ? 'selling_calls' : 'selling_puts';
        } else {
          initialPhase = decision.role === 'short_call' ? 'selling_calls' : 'leaps_open';
        }

        // Create a new campaign then link the trade
        const newCampaign = await createCampaign({
          ticker: parsedTrade.ticker!,
          type: decision.type,
          status: 'active',
          phase: initialPhase,
          tradeIds: [],
          leapsCost: decision.type === 'pmcc' ? (parsedTrade.price ?? undefined) : undefined,
          leapsStrike: decision.type === 'pmcc' ? (parsedTrade.strike ?? undefined) : undefined,
          leapsExpiry: decision.type === 'pmcc' ? (parsedTrade.expiry ?? undefined) : undefined,
          startedAt: new Date().toISOString(),
        });
        campaignId = newCampaign.id;
        tradeRole = decision.role;

        // Refresh active campaigns list
        const updated = await getActiveCampaigns();
        setActiveCampaigns(updated);
      } else if (decision?.action === 'link') {
        campaignId = decision.campaignId;
        tradeRole = decision.role;
      }

      tradeInput.campaignId = campaignId;
      tradeInput.tradeRole = tradeRole;

      const savedTrade = await createTrade(tradeInput);

      // Add trade to campaign and advance phase if needed
      if (campaignId) {
        const campaign = await getCampaignById(campaignId);
        if (campaign) {
          if (!campaign.tradeIds.includes(savedTrade.id)) {
            campaign.tradeIds = [...campaign.tradeIds, savedTrade.id];
          }
          // Advance wheel phase when a CC is added
          if (
            campaign.type === 'wheel' &&
            tradeRole === 'cc' &&
            (campaign.phase === 'assigned' || campaign.phase === 'selling_puts')
          ) {
            campaign.phase = 'selling_calls';
          }
          // Advance PMCC phase when the first short call is added
          if (
            campaign.type === 'pmcc' &&
            tradeRole === 'short_call' &&
            campaign.phase === 'leaps_open'
          ) {
            campaign.phase = 'selling_calls';
          }
          await updateCampaign(campaign);
        }
      }

      navigate('/trades');
    } catch (error) {
      console.error('Failed to save trade:', error);
      setSaveError(error instanceof Error ? error.message : 'Failed to save trade');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto">
      <h2 className="text-2xl font-bold text-gray-800 mb-6">Paste Trade Confirmation</h2>

      {/* Instructions */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-4">
        <p className="text-blue-800 text-sm">
          Copy and paste your broker trade confirmation text below. Supported formats include
          Schwab-style confirmations with option symbols, expiry dates, and transaction details.
        </p>
      </div>

      {lastTradeDate && (
        <div className="flex items-center gap-2 px-3 py-2 bg-blue-500/10 border border-blue-500/30 rounded-lg mb-6">
          <span className="text-blue-600 text-xs font-medium uppercase tracking-wide">
            Last trade entered:
          </span>
          <span className="text-blue-700 font-semibold text-sm">
            {new Date(lastTradeDate).toLocaleDateString('en-US', {
              weekday: 'short',
              year: 'numeric',
              month: 'short',
              day: 'numeric',
            })}
          </span>
          <span className="text-blue-400 text-xs ml-2">— paste trades after this date</span>
        </div>
      )}

      {/* Paste Input Card */}
      <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6 mb-6">
        <label htmlFor="paste-input" className="block text-sm font-medium text-gray-700 mb-2">
          Broker Confirmation Text
        </label>
        <textarea
          id="paste-input"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setHasError(false);
          }}
          placeholder="Paste your broker confirmation text here...

Example:
Date
Jan-05-2026
Symbol
-IREN260109P43
Symbol description
PUT (IREN) IREN LIMITED COM NPV JAN 09 26 $43 (100 SHS)
Type
Margin
Contracts
-1.000
Price
$1.08
Commission
$0.65"
          rows={12}
          className={`w-full px-4 py-3 border rounded-lg font-mono text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 ${
            hasError ? 'border-red-500 bg-red-50' : 'border-gray-300'
          }`}
        />
        {hasError && (
          <p className="mt-2 text-sm text-red-600">Please paste some text before parsing.</p>
        )}

        <div className="flex gap-3 mt-4">
          <button
            onClick={onParse}
            className="bg-blue-600 text-white px-6 py-2 rounded-lg font-semibold hover:bg-blue-700 transition-colors"
          >
            Parse
          </button>
          <button
            onClick={onClear}
            className="bg-gray-200 text-gray-700 px-6 py-2 rounded-lg font-semibold hover:bg-gray-300 transition-colors"
          >
            Clear
          </button>
        </div>
      </div>

      {/* Parsed Results */}
      {parsed.length > 0 && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-6">
          <h3 className="text-lg font-semibold text-gray-800 mb-4">Parsed Results</h3>

          {saveError && (
            <div className="bg-red-50 border border-red-200 rounded-lg p-3 mb-4">
              <p className="text-red-700 text-sm">{saveError}</p>
            </div>
          )}

          {parsed.map((trade, index) => {
            const effectiveSide = sideOverrides[index] ?? inferSide(trade);
            const inferredRole = getInferredRole(trade, index);
            const activeCampaign = getActiveCampaignForTrade(trade);
            const decision = decisions[index];
            return (
              <div key={index} className="bg-gray-50 rounded-lg p-4 mb-4 last:mb-0">
                <div className="flex justify-between items-start mb-3">
                  <h4 className="font-semibold text-gray-700">
                    {trade.ticker || 'Unknown'} - {trade.type?.toUpperCase() || 'Option'}
                  </h4>
                  <button
                    onClick={() => onSaveTrade(trade, index)}
                    disabled={saving || !trade.ticker || !trade.type || trade.strike === null}
                    className="bg-green-600 text-white px-4 py-1.5 rounded-lg text-sm font-semibold hover:bg-green-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {saving ? 'Saving...' : 'Add Trade'}
                  </button>
                </div>

                {/* Buy / Sell toggle */}
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-xs text-gray-500 font-medium uppercase tracking-wide">
                    Action:
                  </span>
                  <button
                    type="button"
                    onClick={() => setSideOverrides((prev) => ({ ...prev, [index]: 'sell' }))}
                    className={`px-3 py-1 rounded-lg text-sm font-semibold border transition-colors ${
                      effectiveSide === 'sell'
                        ? 'bg-green-600 border-green-500 text-white'
                        : 'bg-white border-gray-300 text-gray-500 hover:border-gray-400'
                    }`}
                  >
                    Sold (credit)
                  </button>
                  <button
                    type="button"
                    onClick={() => setSideOverrides((prev) => ({ ...prev, [index]: 'buy' }))}
                    className={`px-3 py-1 rounded-lg text-sm font-semibold border transition-colors ${
                      effectiveSide === 'buy'
                        ? 'bg-blue-600 border-blue-500 text-white'
                        : 'bg-white border-gray-300 text-gray-500 hover:border-gray-400'
                    }`}
                  >
                    Bought (debit)
                  </button>
                  {sideOverrides[index] == null && (
                    <span className="text-xs text-gray-400 italic">auto-detected</span>
                  )}
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  {trade.ticker && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Ticker</span>
                      <p className="font-semibold text-gray-800">{trade.ticker}</p>
                    </div>
                  )}
                  {trade.type && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Type</span>
                      <p className="font-semibold text-gray-800 capitalize">{trade.type}</p>
                    </div>
                  )}
                  {trade.action && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Action</span>
                      <p className="font-semibold text-gray-800 capitalize">{trade.action}</p>
                    </div>
                  )}
                  {trade.strike !== null && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Strike</span>
                      <p className="font-semibold text-gray-800">${trade.strike}</p>
                    </div>
                  )}
                  {trade.expiry && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Expiry</span>
                      <p className="font-semibold text-gray-800">{trade.expiry}</p>
                    </div>
                  )}
                  {trade.contracts !== null && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Contracts</span>
                      <p className="font-semibold text-gray-800">{trade.contracts}</p>
                    </div>
                  )}
                  {trade.price !== null && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Price</span>
                      <p className="font-semibold text-gray-800">${trade.price.toFixed(2)}</p>
                    </div>
                  )}
                  {trade.amount !== null && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Amount</span>
                      <p
                        className={`font-semibold ${trade.amountSign === '+' ? 'text-green-600' : 'text-red-600'}`}
                      >
                        {trade.amountSign}${trade.amount.toFixed(2)}
                      </p>
                    </div>
                  )}
                  {trade.commission !== null && trade.commission !== undefined && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Commission</span>
                      <p className="font-semibold text-gray-800">${trade.commission.toFixed(2)}</p>
                    </div>
                  )}
                  {trade.fees !== null && trade.fees !== undefined && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Fees</span>
                      <p className="font-semibold text-gray-800">${trade.fees.toFixed(2)}</p>
                    </div>
                  )}
                  {(trade.commission || trade.fees) && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Total Fees</span>
                      <p className="font-semibold text-orange-600">
                        ${((trade.commission || 0) + (trade.fees || 0)).toFixed(2)}
                      </p>
                    </div>
                  )}
                  {trade.date && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Trade Date</span>
                      <p className="font-semibold text-gray-800">{trade.date}</p>
                    </div>
                  )}
                  {trade.margin && (
                    <div>
                      <span className="text-xs text-gray-500 uppercase">Account Type</span>
                      <p className="font-semibold text-gray-800">Margin</p>
                    </div>
                  )}
                </div>

                {/* Campaign section */}
                {decision == null ? (
                  <CampaignLinkBanner
                    ticker={trade.ticker || ''}
                    inferredRole={inferredRole}
                    activeCampaign={activeCampaign}
                    campaignTrades={campaignTrades}
                    onDecide={(d) => setDecisions((prev) => ({ ...prev, [index]: d }))}
                  />
                ) : decision.action === 'skip' ? (
                  <div className="mt-3 flex items-center gap-2 text-xs text-gray-500">
                    <span className="text-gray-400">No campaign linked.</span>
                    <button
                      onClick={() =>
                        setDecisions((prev) => {
                          const n = { ...prev };
                          delete n[index];
                          return n;
                        })
                      }
                      className="text-blue-500 hover:text-blue-400 underline"
                    >
                      Link to campaign
                    </button>
                  </div>
                ) : (
                  <div className="mt-3 flex items-center gap-2 text-xs text-gray-500">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
                    {decision.action === 'new'
                      ? `Will start a new ${decision.type === 'wheel' ? 'Wheel' : 'PMCC'} campaign`
                      : `Will link to existing campaign`}
                    <button
                      onClick={() =>
                        setDecisions((prev) => {
                          const n = { ...prev };
                          delete n[index];
                          return n;
                        })
                      }
                      className="text-gray-400 hover:text-gray-600 underline ml-1"
                    >
                      change
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {/* Raw JSON (collapsible) */}
          <details className="mt-4">
            <summary className="text-sm text-gray-500 cursor-pointer hover:text-gray-700">
              View raw JSON
            </summary>
            <pre className="mt-2 bg-gray-800 text-gray-100 p-4 rounded-lg text-xs overflow-x-auto">
              {JSON.stringify(parsed, null, 2)}
            </pre>
          </details>
        </div>
      )}
    </div>
  );
}
