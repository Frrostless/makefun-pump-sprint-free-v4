# Pump.fun Paper Sprint entry (free entry, v4)

A deterministic paper-trading bot for the make.fun bounty
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c).

![bounty](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Frrostless/makefun-pump-sprint-free-v4/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Frrostless/makefun-pump-sprint-free-v4/reward.svg)

Strategy: confirmed-momentum scalps on pump.fun bonding curves with
depth-capped sizing (0.1 SOL tranches, at most 0.3 SOL per coin, 1.5 SOL
total exposure) and a hard drawdown budget — marked equity at 98.5% of the
starting capital stops momentum entries, at 97.5% everything is sold.
Entries need a measured net inflow of at least 3 SOL over a 40-slot
window with at least 10 buys from 6 distinct buyers, price confirmation
within 2% of the window high after a 15–80% rise, and accelerating flow
(the newer half of the window at least 1.2× the older half). Winners
pyramid only after a further +5% step; exits run on creator sells, flow
fade, an −8% stop, a trailing stop armed at +6% that exits 6% below the
peak, a half take-profit at +25%, and 500-slot time / 250-slot staleness
stops. Small 0.02 SOL probe round trips on deep curves (at least 30 SOL
of real reserve) keep the 20-coin guardrail banked. Decisions depend
only on the replay stream, so two runs produce identical order logs.

Paper trading only; no real funds.
