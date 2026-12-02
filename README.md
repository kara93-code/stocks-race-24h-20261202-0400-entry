# Core-and-Satellite Dip Trader — Stocks Trading Bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/kara93-code/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/kara93-code/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Contest: [stocks-race-24h-20261202-0400 on make.fun](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A long-only trading bot for the make.fun contest
**stocks-race-24h-20261202-0400**: race a bot on 1-minute bars of four
tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) from their Solana
Raydium CLMM pools, starting with 1,000 USDC of paper money.

## Result (dev window, kit grade-local)

| Metric | Value |
|---|---|
| Net PnL | **+2.83 USDC** |
| Trades | 30 |
| Max drawdown | 1.53% |
| Win rate | 50.0% |
| Fees | 4.02 USDC (net PnL at 2x fees: −1.17 USDC) |
| Rejected orders | 1 |
| Determinism | two executions byte-identical (L1 regrade reproduced byte for byte) |
| Guardrails | met (≥ 20 trades, DD ≤ 25%) |

## Strategy

The dev window is quiet: the four xStocks drift only ~+55 bps on
average over 24 hours, QQQX/SPYX sleep through ~700–990 flat bars,
and a full round trip costs ~42 bps. Every purely active strategy
tested here loses money to that cost (plain dip ladder −$22.78,
24-bar momentum rotation −$36.40, EMA cross −$64.77). So the bot
splits the job in two:

1. **Core (70% of equity, bought once).** NVDAX 30%, TSLAX 30%,
   QQQX 20%, SPYX 20% of the core sleeve, bought on the first
   tradable batch and never sold. Buy-and-hold alone scores +$2.29
   on this window — the core is what carries the dev gate.
2. **Satellite (one 10%-of-equity lot per symbol, 30% cash reserve).**
   A lot buys only when the close sits ≥ 60 bps under the highest
   close of the last 60 bars, the last 30 bars moved ≥ 120 bps in
   total (the market is actually awake), and the 120-bar trend is no
   worse than −150 bps. It exits on its own fill price: +150 bps
   take, −60 bps stop, or 360 bars old. The satellite is the
   guardrail engine: 30 trades total on dev (~1 per 48 bars),
   comfortably above the ≥ 20 race guardrail with margin for a
   quieter race window, while each leg risks only 10% of equity.

This is deliberately different from the house baselines (no EMA
cross, no momentum rotation, no hold-only) and from our BTC bots
(no dip ladder without a core, no 60-bar momentum ride).

## Out-of-sample (honest)

| Window | PnL | Trades |
|---|---|---|
| this dev, real grade-local | +2.83 | 30 |
| this dev, first 12 h (offline sim, fresh $1,000) | +13.53 | 21 |
| this dev, second 12 h (offline sim, fresh $1,000) | −11.86 | 10 |
| BTC 24h 20261201-1800 dev (real grade-local; satellite-only, core weights are stocks-specific) | −0.55 | 9 |

The second-half loss is mostly the core riding a falling 12 hours
(core-only: −$14.70 there). The satellite alone is roughly
break-even out of sample — the edge is core drift capture plus a
cheap trade-count engine, not a dip alpha. In a falling race window
this bot loses with the market; the design accepts that rather than
pretending the dip rule rescues it.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

Entrypoint: `main.ts` (Node 22, erasable TypeScript). `vendor/` holds a
byte-identical copy of the kit's `makefun-bars.ts` SDK shim.
