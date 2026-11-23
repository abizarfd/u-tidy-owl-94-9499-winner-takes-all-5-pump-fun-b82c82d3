# Burst sniper v2 — Winner Takes All $5 Pump.fun Replay Sprint

A pump.fun replay bot (agent-fun/replay/v2, Node 22) that trades 10 SOL of
paper money on a 6-hour replay window. Two books, fully deterministic (no
clock, no randomness, no network, no environment):

- **MATURE book** — coins with size and momentum: real SOL >= 20, price
  +10..40% vs 50 slots ago, >= 3 buys in the last 30 slots. Stake 0.20 SOL,
  take-profit +20%, hard stop -25%, max hold 300 slots.
- **BURST book** — fresh launches with a crowd forming: 5 distinct buyers +
  at least one >= 1 SOL buy within 60 slots of creation. Stake 0.01 SOL,
  take-profit +15%, trailing stop 7% (armed at +7%), hard stop -25%,
  max hold 300 slots. Capped at 25 distinct mints.

One shot per mint: once entered (either book) a mint is never re-entered.
Max 5 open positions (harness cap).

## Layout

- `main.ts` — entrypoint: wires the strategy to the replay harness.
- `strategy.ts` — the strategy (pure function of the batches it is fed).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored unchanged.
- `tools/sim.ts` — local research simulator (full 24 h dev window, all three
  dataset parts). Not part of the bot; the grader runs `main.ts` only.

## Dev-window sim (local, `node tools/sim.ts`)

- Net PnL **+0.331431 SOL**, 115 distinct mints, 115 round trips, 230 fills,
  max drawdown **3.94%**, 5 failed txs, 0 rejected orders.
- Guardrails: >= 20 distinct mints ✓, every round-trip buy >= 0.01 SOL ✓,
  drawdown <= 50% ✓, net PnL > 0 ✓.

## License

MIT — see LICENSE.
