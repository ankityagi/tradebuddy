# Daily picks

Finds stocks, researches two each weekday, has a bull and a bear argue each one, and lets a separate
judge choose stock, options or leave alone. It never places trades.

The code does the parts that must be exact: fetching data, scoring, applying the verdict rules and
pricing a trade. Claude does the reading and arguing, following [METHOD.md](METHOD.md).

## Commands

Needs Node 22.21 or later. There is nothing to install.

| Command                                          | What it does                                                            |
| ------------------------------------------------ | ----------------------------------------------------------------------- |
| `npm run picks -- check`                         | Tests each data source and reports whether option prices include Greeks |
| `npm run picks -- screen --offset 0 --limit 300` | Scores a shortlist. About one second per company                        |
| `npm run picks -- research SYMBOL`               | Prints the facts both sides argue from                                  |
| `npm run picks -- decide FILE`                   | Applies the verdict rules and prices a trade                            |

## Data sources

| Source                         | Used for                            | Key                                                 |
| ------------------------------ | ----------------------------------- | --------------------------------------------------- |
| SEC (`data.sec.gov`)           | Financials, filings                 | None                                                |
| Finnhub (free)                 | Ratios, news, peers, earnings dates | `FINNHUB_API_KEY`, or a network secret in the cloud |
| Alpha Vantage (free, 25 a day) | Estimates, call transcripts         | `ALPHAVANTAGE_API_KEY`                              |
| Tradier                        | Prices, history, options and Greeks | `TRADIER_TOKEN`, or a network secret in the cloud   |

A Tradier token can also place trades. `http.ts` is the only file that reaches the network. It sends
GET requests only, and only to Tradier's `/v1/markets/` paths, so this code cannot place an order.
Keep it that way.

This repository is public. Holdings, account limits and keys are passed in on each run and must
never be committed.

## Results

Verdicts, the research list and the scorecard are kept in the database behind a private page, not in
this repository or in Google Sheets. [METHOD.md](METHOD.md) lists the fields.

## Known limits

- The screen covers the S&P 500 list in `data/sp500.json`. It is a saved copy from the MIT-licensed
  `pytickersymbols` 1.17.10 package, so refresh it a few times a year. `data/ciks.json` holds the
  SEC's company numbers, from the MIT-licensed `edgartools` 6.8.0 package. The SEC refused downloads
  of its own file from the cloud.
- Tradier updates Greeks about once an hour, so they can lag a fast move.
- Whether guidance was raised is read from the earnings release, so the screen always lists it as
  missing. That costs up to 10 points until the job adds it.
- Volatility is called high or low by comparing implied with recent actual movement, until enough
  daily readings have been saved to use a real history.
