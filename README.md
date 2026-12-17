# Polar Night SOL — Vol-Gated Trend

[![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Siriusbounty/polar-batch17malam-20261217/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/Siriusbounty/polar-batch17malam-20261217/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A long-only, volatility-gated trend follower for the hourly Solana bars
template, entered in the [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
bounty on make.fun.

The bot only buys a symbol when three gates agree: the close is above its
EMA(50), the 24-hour return is in a healthy band (+1% to +15%, positive but
not overheated), and RSI(14) is below 65 so it never chases a vertical hour.
Position size is inverse to realised volatility — weight is
`clamp(0.007 / sigma_1h, 8%, 25%)` with sigma measured over the last up-to-48
hourly returns, scaled down pro-rata if the qualifying set would deploy more
than 95% of equity — so a quiet JITOSOL hour earns a bigger allocation than a
wild memecoin hour for the same risk budget. Exits are mechanical and
full-size: a close back below EMA(50), or a trailing stop 5% under the
highest close since entry, followed by a 10-bar cooldown before that symbol
may re-enter. The EMA recursion is
seeded at the first close, so the trend gate is live after 24 hours of
history even on a short final window with no warm-up. Everything is
deterministic — no clock, no network, no randomness — and the bot honours
the harness caps, fees, minimum notional and a 100 bps slippage bound from
the hello message.

## Layout

- `main.ts` — the strategy, handed to `runBars`.
- `vendor/makefun-bars.ts` — the vendored make.fun bars SDK shim.
- `LICENSE` — MIT.

Bounty: https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242
