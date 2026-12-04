# Strategy — Breakout Ledger

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY
against BTC on 15-minute candles. The score is the final BTC times
(1 − worst drawdown), so drawdown control matters exactly as much as
return. There is no shorting: the only way to "bet down" is to sit in BTC.
Every trade costs 0.3% and must be at least 20% of total holdings, and
orders fill at the *next* candle's open.

## What the data says

On the practice window (1–4 Dec 2026) all three alts chopped sideways
for two days and then rallied 6–10% against BTC in the last twelve hours.
A naive one-candle momentum bot scores ~0.62 BTC there: it churns through
the chop and pays the 0.3% fee hundreds of times. Buy-and-hold scores
~1.07 on that window but ~0.79 on a synthetic downtrend — it is a bet
that the final window rallies, and the final window is a different three
days. The bot below is built to survive all three regimes (flat, up,
down) instead of betting on one.

## Rules

1. **Stay in BTC through the chop.** No position is opened unless the
   asset just printed a fresh 6-hour high, its 2-hour return beats +1%
   *and* its 6-hour return beats +2.5%, and at least one other asset is
   also trending up (breadth: a broad move, not a lone bounce).
2. **Small first buy, one scale-in.** The first buy is 20% of total
   holdings (the protocol minimum). One further 20% is added only once
   the trade is at least 1% in profit, at least 8 steps after entry, and
   the 2-hour trend is still up. At most two assets are held at once, so
   at most 80% of holdings is ever at risk.
3. **Wide stops, so noise cannot shake it out.** A position exits when
   its price falls 3% below its peak since entry (trailing stop), 4%
   below its entry price (hard stop), or its 6-hour return turns below
   −1.5% (trend broken). Fifteen-minute noise is ~0.35%, so a 3% stop
   only fires on a real reversal.
4. **Portfolio drawdown guard.** If total holdings fall 4% below their
   peak, every position is sold. This is the rule that protects the
   (1 − drawdown) half of the score.
5. **No heroics at the end.** No new entries in the last 12 steps (3h):
   an order there barely has time to fill and pay for its fee. An exit
   is still allowed.
6. **Deterministic.** No randomness, no clock, no network, no environment
   reads. The bot replays identically every time.

## Backtest (practice window, exact integer replay of the ledger rules)

- Score **1.0119 BTC**, final **1.0294 BTC**, worst drawdown **1.70%**,
  10 filled trades, 0 rejected orders.
- Same strategy on synthetic random-walk / regime windows (flat, uptrend,
  downtrend): mean score ≈ 0.99, worst ≈ 0.94 — against ≈ 0.94 / 0.74
  for buy-and-hold, which is why this design was chosen over it.
- Baselines on the same window: hold 1.0000, one-candle momentum 0.6209.

## Parameters

`midLb 8, longLb 24, entryMid +1.0%, entryLong +2.5%, exitLong −1.5%,
trail 3%, hardStop 4%, firstBuy 20%, addBuy 20% (after 8 steps, +1% in
profit), maxAssets 2, portfolio drawdown guard 4%, cooldown 8 steps,
no entries in the last 12 steps.` They sit in the middle of a flat
plateau across the practice and synthetic windows — the result barely
moves when any one of them is nudged — so they are not fitted to one
window.
