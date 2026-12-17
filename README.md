# Dip Absorption Pyramid — Pump.fun 6H Paper Sprint

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pump-dip-absorption-6h-e3c/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pump-dip-absorption-6h-e3c/reward.svg)

Entry for the make.fun bounty [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).

## Strategy

A coin that has pulled back 20–45% from its 30-slot high while money is still
net flowing in hard — at least 1.84 SOL and 72% of the real quote reserve over
25 slots, on a curve holding 8–75 SOL real reserve, aged 50–3000 slots — is
being absorbed, not abandoned. The bot buys that dip at the 1%-of-reserve size
cap, then pyramids: it overlaps a fresh cap-sized buy every batch until the
position is worth 70% of equity, but only while the position holds its
liquidation value, so size is earned by winners and losers stay small.

Exits are judged on liquidation value (what selling the whole position into
the curve returns after fees), never spot price: a 20.3% stop below cost, a
trailing stop armed after a +50% gain that exits 24.5% below the peak
liquidation ratio, a fade exit on net outflow beyond 2 SOL over 150 slots,
and a 1500-slot time stop. Tiny 0.011 SOL probes on fresh coins satisfy the
20-mint round-trip guardrail, and a cash reserve is always kept so a sell
exit can always pay its transaction fee.

## Layout

- `main.ts` — the bot (Node 22+, no dependencies)
- `vendor/makefun-bot.ts` — the make.fun replay SDK shim, vendored from the kit
- `.makefun/freshness.json` — drand freshness anchor from `makefun init`

Paper money only; no real funds are traded.
