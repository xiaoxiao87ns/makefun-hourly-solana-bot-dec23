# Hourly Solana Rotation Bot

![Competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)
![Rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/xiaoxiao87ns/makefun-hourly-solana-bot-dec23/rank.svg)
![Reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/xiaoxiao87ns/makefun-hourly-solana-bot-dec23/reward.svg)

Entry for the Hourly Solana Trading Bot Challenge (Dec 23) on
[make.fun](https://make.fun): a deterministic TypeScript bot for the
`agent-fun/bars-replay/v1` hourly replay across FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF, scored on net PnL over an unseen 72-hour window
against a buy-and-hold baseline.

## Strategy

Regime-aware momentum rotation with cash discipline, built for a short
72-bar window with no warm-up history:

- **Cold start:** 70% deployed on bar 0 into a deep-pool quality basket
  (WETH, SOL, JITOSOL, RAY), so an up window is not missed while waiting
  for a momentum read, and a down open is cushioned versus fully invested
  buy-and-hold.
- **Scoring:** every 12 bars each symbol is scored on multi-horizon
  momentum (6/12/24h), trend versus a 12-bar EMA, and a volatility
  penalty, with a small tilt toward core names; memecoins must show
  confirmed strength to earn a slot and are capped at 18% unless their
  12h move is exceptional.
- **Regime gate:** breadth (median 12h return, count of symbols rising
  over 6h) sets total exposure between 25% and 96%, with hysteresis so a
  choppy tape does not flip exposure and pay fees every few bars. Cash is
  a position.
- **Risk cuts, checked every bar:** a held name falling hard over 3h is
  sold in full and benched for 12 bars; a large winner rolling over or
  giving back 7% from its holding peak is trimmed by half.
- **Fee discipline:** rotations are staged (sells first, buys next bar,
  since sell proceeds cannot fund same-bar buys), a 5% hysteresis band
  and a $90 minimum trade size keep churn down, and slippage bounds are
  set per order type (300 bps buys, 450 bps sells, 900 bps crash cuts).

Fully deterministic: no clock, no environment, no randomness. The bot
speaks the bars-replay protocol through the vendored SDK in
`vendor/makefun-bars.ts`; the entrypoint is `main.ts`.

## Layout

- `main.ts` - the strategy
- `vendor/makefun-bars.ts` - the make.fun bars-replay SDK shim
- `owner.json`, `.makefun/owner.json` - wallet claim files
- `LICENSE` - MIT
