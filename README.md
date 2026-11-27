# Pump.fun Bot Sprint — Early-Launch Sniper

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Xutep/makefun-u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/Xutep/makefun-u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Built for the make.fun bounty [Pump.fun Bot Sprint: Make Bot And Win](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed). Play code / referral: `ws5xj46w` — https://make.fun/r/ws5xj46w

A deterministic Solana trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`), built for the make.fun bounty
"Pump.fun Bot Sprint: Make Bot And Win".

## Strategy

Most new pump.fun coins die within minutes, but the few that run do so almost
immediately. This bot watches every coin from its `CreateEvent` and buys only
launches that pass a small rug filter, within a few slots of creation, then
exits fast.

Entry (on a batch carrying the coin's early trades, age <= 5 slots since its
`CreateEvent`):

- creator's own buy <= 1 SOL
- at most 2 distinct buyers in the coin's first slot
- creator has not sold yet
- curve holds >= 1 SOL and <= 30 SOL of real SOL
- price at or above its create price

One buy per coin, 0.10 SOL (capped by the 1%-of-real-reserve size cap, floor
0.005 SOL).

Exits (whole position):

- take profit +10% over cost (net proceeds after curve + tx fees)
- stop loss -8% under cost
- trailing stop: once value peaked >= +10% over cost, sell on a 10% fall
  from that peak
- max hold 10 slots after the buy fills
- creator sells -> sell immediately
- no trade on the coin for 600 slots -> sell

## Determinism

No clock, no randomness, no I/O; every decision is a pure function of the
batches, so the two grading runs agree byte for byte. All money math is
bigint lamports; price comparisons are cross-multiplied integer ratios.

## Run

`main.ts` runs on Node 22 (TypeScript stripped natively) via the
`vendor/makefun-bot.ts` shim provided by the make.fun kit.
