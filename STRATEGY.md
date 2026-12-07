# STRATEGY.md — Trend Guard (BTC Ledger)

## Idea in one paragraph

The score is `final BTC × (1 − worst drawdown)`, so a bot that gains 8% and
gives back 5% scores worse than a bot that gains 5% and gives back 1%.
Trend Guard therefore trades rarely, only when the trend is unmistakable, and
spends most of its effort not losing: it stays flat through chop and exits
everything the moment total holdings fall 2% below their peak.

## How the bot decides (one decision per candle line)

The bot keeps an exact integer replica of the replay ledger (BTC balance,
positions, pending fills, total holdings E), so every size is computed from
real holdings, never estimated.

Per asset (ETH, SOL, RAY, quoted in BTC on 15-minute candles):

1. **Trend:** fast EMA (12 candles) above slow EMA (48 candles).
2. **Momentum:** the close is more than 1% above the close 12 candles ago.
3. **Long-trend filter:** the close is above its 96-candle average.
4. **Entry:** when all three hold and the bot holds none of the asset, it
   buys 33% of total holdings (the minimum trade is 20%, so 33% is one
   deliberate tranche per asset; at most ~99% invested across three assets).
5. **Exit:** sell 100% when the fast EMA crosses below the slow EMA, or
   when the close falls 8% below the position's peak close (trailing stop).
6. **Global drawdown guard:** if total holdings E fall 2% below their peak,
   sell 100% of the asset on that line and stay flat in every asset until a
   fast EMA beats its slow EMA by 1% again.

No scale-in, no take-profit, no counter-trend dip-buying: every extra trade
in backtesting cost more in fees and whipsaw than it earned.

## Why these numbers

Backtested on the practice window (2026-12-01 → 2026-12-04, 288 steps) with
an exact replica of the house replay (validated byte-for-byte against
`grade-local` on the momentum baseline: score 620,892,344,722 pBTC):

| Bot | Practice score | Final BTC | Worst DD | Trades |
| --- | --- | --- | --- | --- |
| Hold (never trades) | 1.0000 | 1.0000 | 0.00% | 0 |
| Buy & hold thirds | 1.0544 | 1.0809 | 2.45% | 3 |
| Momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| **Trend Guard (this bot)** | **1.0407** | **1.0614** | **1.95%** | **7** |

Buy & hold wins on this one window because it was flat-then-rally, but it
scores 0.82 on a reversed (downtrend) or bear-shifted replay of the same
data, while Trend Guard scores 0.96–1.00 there and 1.21 on a bull-shifted
replay — the best average across regimes of every variant tested
(EMA grid, breakout, single-asset rotation, buy-at-start core). Parameters
sit on a plateau, not a spike: fast 8–16, slow 36–48, momentum 1.0–1.2%,
guard 2–2.5% all score within 0.005 of each other.

## Determinism and limits

- Node 22, TypeScript, standard library only; no network, no clock, no
  randomness. Two runs on the same candles give identical decisions
  (verified: `grade-local` regrade reproduced byte for byte).
- One decision per input line, flushed at once; malformed lines are answered
  with hold; the bot exits when stdin closes.
- The 0.3% fee and the one-step fill lag (orders fill at the next candle's
  open) are modelled in the internal ledger replica, so the bot never sizes
  a trade it cannot afford.
