[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/gateof21th/kairn-sol-hourly-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/gateof21th/kairn-sol-hourly-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

# Breadth-Gated Slow Momentum (Hourly Solana, Dec 23)

A deterministic TypeScript bot for the make.fun `agent-fun/bars-replay/v1`
harness: hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, $10,000 USDC, long-only, 25% max weight per symbol, orders decided on
bar *k* filling at bar *k+1*'s open with fee, slippage and pool impact.

## Strategy

- **Cold start:** the final window is 72 bars with no warm-up promised, so
  the bot opens a 30% probe in the most liquid names (SOL/WETH/JITOSOL)
  while history builds, instead of sitting in cash through a rising tape.
- **Slow momentum, breadth-gated exposure:** every 18 hours each symbol is
  scored on 12/24/48h volatility-adjusted momentum plus trend vs its 18h
  mean, minus a liquidity penalty (memecoin pools charge ~15bps of impact
  per $2,500 side; SOL ~3bps). Exposure scales with the square of market
  breadth — the share of symbols with positive momentum above their mean —
  so a broad downtrend leaves the bot mostly in cash, while confirmed
  breadth scales it toward ~96% across the top 4 names, volatility-weighted
  and capped at 24% each.
- **Anti-churn:** 18h rebalance, incumbent hysteresis, and a 2%-of-equity
  minimum trade delta. Backtesting showed 4-8h momentum signals whipsaw
  and bleed fees/impact at this bar size.
- **Risk guards:** 4.5% per-position trailing stop checked every bar, a
  10% portfolio drawdown guard that flattens to cash, and a late-window
  trade-count backstop for the 8-trade guardrail. Exposure is explicitly
  clamped to [0, 96%], per-symbol history is capped at 96 bars, and score
  ties break by symbol name so ranking is fully deterministic.

Backtest notes (kit dev window, 136 bars, all symbols down; rolling 72h
windows; log-mirrored bull variant): the slow/breadth design beat the
equal-weight buy-and-hold baseline in 8/11 bear rolling windows with
~15 trades per 72h and max drawdown under 3%, versus a fast-momentum
first version that churned ~34 trades/72h and beat it in only 4/11.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
