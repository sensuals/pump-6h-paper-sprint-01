# Pump.fun 6H Paper Sprint — Deterministic Paper-Trading Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sensuals/pump-6h-paper-sprint-01/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/sensuals/pump-6h-paper-sprint-01/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Entry for the make.fun contest **Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena**:
https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81

## What it does

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Starting from 10 SOL of paper
money, the bot trades a live 6-hour Pump.fun replay window and is scored on
net PnL in lamports at the end of the window.

Design principles:

- Explicit, measurable entry rules based on early momentum and volume.
- Limited position size and a cap on concurrent positions.
- Firm stop-loss and take-profit exits, plus a maximum holding time.
- Avoids tokens that have already pumped far from their early range.
- Profit must not depend on a single trade: the strategy is validated with
  hostile-window robustness tests (best trade removed, artificial costs,
  per-hour segment checks, parameter sensitivity) before submission.

## Determinism

The bot uses only the standard library, no unseeded randomness, and no
outbound network access. The same replay window always produces the same
trades and the same score.

## License

MIT — see [LICENSE](LICENSE).
