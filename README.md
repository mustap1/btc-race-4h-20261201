# btc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/mustap1/btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/mustap1/btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Volatility-adaptive grid bot for make.fun's BTC scalp race on 1-minute bars: it stays long-biased on Coinbase Wrapped BTC (cbBTC), harvests the oscillations around the drift with a grid whose step breathes with recent volatility, keeps a cash reserve to buy dips, and rebalances on a schedule so it always clears the 20-trade bar — even in a quiet 4-hour window. Local grade on the frozen 24h dev window: net PnL +$12.82, 153 trades, max drawdown 2.8%.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (one JSON line per minute bar, one reply with orders). Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## How it works

- **Long-biased core:** invests half the $1,000 on the first tradable bar and keeps the rest in reserve. Bitcoin's drift is the only reliable edge on 1-minute bars; mean-reversion scalps and EMA-cross riders both lose to the ~17–37 bps round-trip friction on this market.
- **Volatility-adaptive grid:** sells $120 chunks when the price rises one step above the last trade price, rebuys $120 on pullbacks. The step is 0.6× the trailing 30-bar close range for sells (clamped 10–40 bps) and 0.3× for buys (clamped 8–20 bps), so the grid trades often in chop and rarely in a steady trend.
- **Dip ladder:** averages down with $200 buys every further 50 bps below the anchor, using the cash reserve.
- **Scheduled rebalance:** if nothing has traded for 15 bars, it trades $115 (alternating sell/buy) so the entry always meets the 20-trade guardrail. Each such round trip costs ~$0.20 — the price of the guardrail in a dead market.
- **Deterministic:** no clock, no randomness, no network, no environment. Two runs on the same data produce byte-identical action logs.

---

<sub>Entered on [make.fun](https://make.fun/?ref=nryxz2b5&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
