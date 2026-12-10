# pump-6h-paper-sprint-01

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sensuals/pump-6h-paper-sprint-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sensuals/pump-6h-paper-sprint-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`). Starting from 10 SOL of paper money, it trades a 6-hour Pump.fun bonding-curve replay window and is scored on net PnL in lamports.

The strategy buys early surges in three tiers — confirmed momentum with broad distinct-buyer flow, quieter scout entries so it keeps trading in hostile windows, and selected flush absorptions — while hard filters skip curves that already pumped too far, are dominated by one buyer, or whose creator sold. Exits harvest early: sell 40% at +35% and lift the stop above cost, sell 30% more at 2x, trail the rest, cut losses at −12%, and leave on creator sells, reserve drain, or time stops. Positions pyramid only while in profit with flow still arriving, sizes stay a small slice of capital across at most five names, and a pacing governor keeps the distinct-mint round-trip count on schedule. No clock, no randomness, no network: the same window always produces the same trades.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` NDJSON protocol on stdin/stdout (hello → batch → reply → done) via the vendored shim in `vendor/makefun-bot.ts`. Grade it locally from the contest kit with `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --bundle <transcripts.tar.gz>`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
