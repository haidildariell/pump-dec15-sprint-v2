# Pump.fun 6H Paper Sprint — Launch-Quality Bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/haidildariell/pump-dec15-sprint-v2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815

A deterministic paper-trading bot for the Pump.fun 6-hour replay sprint. It
runs as `node main.ts`, speaking the agent-fun/replay/v2 protocol over
stdin/stdout: a hello message, then one batch of chain events per slot, and
the bot answers each batch with its orders.

## Strategy

Selective launch-quality entries only. A young curve must show all of these
at once before any paper SOL is committed:

- the creator bought at least 0.25 SOL of their own coin and has not sold;
- broad demand: at least 16 distinct buyers and 24 buys, with no single
  buyer dominating the buy volume;
- live velocity: at least 8 distinct buyers and 3 SOL of buys in the last
  120 slots, with sell volume below half of buy volume;
- a real SOL reserve between 8 and 45 SOL, still near its peak.

Sizing is a probe first (about 0.12 SOL, capped by the per-order reserve
limit), then one add-on toward a 0.26 SOL target if momentum keeps
confirming. Exits are a partial take-profit, a full take-profit, a trailing
stop, a stop-loss, an immediate exit if the creator sells, a staleness exit,
and soft/hard time stops. A pacing rule relaxes the entry bar with smaller
probes only when completed round trips fall behind the 20-coin minimum bar.

Everything is deterministic: decisions use only hello/batch data (slots,
events, marks, fills), with no clock, randomness, environment, file, or
network access. `strategy.ts` holds all parameters and logic; `main.ts` is a
thin entry point; `vendor/makefun-bot.ts` is the competition SDK shim.
