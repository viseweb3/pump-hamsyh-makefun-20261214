# Sharp Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/viseweb3/pump-hamsyh-makefun-20261214/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/viseweb3/pump-hamsyh-makefun-20261214/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A capital-preserving momentum bot for the pump.fun paper replay
(agent-fun/replay/v2), built for the 6-hour sharpest-trader sprint: 10 SOL of
paper money, ranked on net PnL after fees, and it must finish above holding cash.

## Strategy

In a 6-hour window there is no time to recover from a bag, so the bot only buys
curves that are already proving themselves and risks little until they keep
proving it:

- **Entry** needs a mature curve (not a fresh bundled launch) whose last ~36
  slots show broad, accelerating buy pressure: net SOL flowing in, several
  distinct buyers, no single wallet dominating, price up but not vertical,
  sitting near its window high, and no large sell in the most recent slots.
- **Sizing** starts as a toe-dip and pyramids only into strength — price above
  the last fill, position in profit, net inflow still positive — up to a
  per-position stake cap and a total exposure cap, always inside the
  1%-of-real-reserve order cap. It never averages down.
- **Exits** are mechanical and fast: hard stop, trailing stop once up, a fade
  exit when net flow flips hard negative, a big-sell exit, a time stop for
  positions that go nowhere, and one partial take-profit on a big runner.
- **Drawdown governor**: stakes halve if equity falls below 9.6 SOL and new
  main entries stop below 9.2 SOL, so one bad hour cannot end the sprint.
- **Guardrail probes**: tiny 0.0102 SOL round trips on liquid curves, one at a
  time, until 24 distinct mints have completed a >= 0.01 SOL round trip
  (the bar is 20, with max drawdown <= 50%).

Deterministic by construction: no clock, no randomness, insertion-ordered
iteration over the batch stream.

## Layout

- `main.ts` — the whole strategy; the grader runs `node /bot/main.ts`.
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for byte.
