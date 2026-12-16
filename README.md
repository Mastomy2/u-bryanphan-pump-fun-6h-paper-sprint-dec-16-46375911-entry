# Pump.fun 6H Paper Sprint Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Mastomy2/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-entry/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/Mastomy2/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911-entry/reward.svg)

Deterministic paper-trading bot for the [make.fun](https://make.fun) Pump.fun 6H
Paper Sprint (Dec 16), scored by the `pumpfun-replay/v2` harness on net PnL.

## Strategy

- Watches every new bonding curve from its create event: trade count, distinct
  buyers, decayed buy/sell volume, and price versus first observation.
- Buys only curves with broad demand (many distinct buyers, large average buy
  size, real SOL reserves behind them) after price pulls back from its peak
  instead of chasing the vertical.
- Fixed 0.06 SOL stake, capped by the harness order-size limit, at most five
  open positions, one entry per coin.
- Banks profit in tranches, and exits on a trailing give-back, hard stop,
  quiet tape, or time stop, so slots recycle into fresh flow.

Paper money only; no real funds are traded. Run with `node main.ts` (Node 22.18+).
