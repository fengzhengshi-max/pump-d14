[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fengzhengshi-max/pump-d14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fengzhengshi-max/pump-d14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# pump-d14 — broad-demand momentum for the pump.fun 6h paper replay

A deterministic paper-trading bot for the make.fun pumpfun-replay bounty
(`u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750`, $2 prize pool,
10 SOL paper capital, ranked by net PnL). It speaks the harness protocol
through the vendored SDK shim in `vendor/makefun-bot.ts`; all strategy
logic lives in `main.ts`. No randomness, no wall clock, no network — the
same event stream always produces the same orders.

## Strategy

Most pump.fun curves die quietly; the ones that pay are the ones where
demand is broad and still arriving. The bot therefore refuses to snipe
launches and instead waits for proof:

- **Liquidity band.** Only curves holding 12–65 SOL of real reserves are
  considered — below that the curve is too thin and rug-prone, above it
  most of the bonding-curve move is already gone.
- **Breadth of demand.** In the last ~360 slots there must be at least
  16 distinct buyers, at least 1.2 SOL of buy flow, and buy volume at
  least 2.2× sell volume.
- **Anti-wash / anti-insider filters.** If a single wallet accounts for
  more than 30% of recent buy volume, or the creator accounts for more
  than 15% of recent sell volume, the mint is skipped.
- **Momentum, not blow-off.** Price must be up 25%–90% over the recent
  window, but no more than 25% in the last ~60 slots — no chasing a
  vertical candle that latency would fill at the top.
- **Ranking.** Candidates are scored by buyer breadth first, then
  buy/sell imbalance, momentum and flow size, and filled into at most
  the harness's open-position cap.

## Sizing and exits

Each position targets about 0.3 SOL, built in slices that respect the
per-batch cap of 1% of a curve's real reserves. One add is allowed,
only into a position that is already working (estimated value between
0.94× and 1.45× cost) and only while the entry signal persists. Local
dev-window grading showed larger, looser sizing overtrades and lets the
roughly 1.25%-per-side curve fees compound, so size stays deliberately
small and exits stay tight.

Position value is estimated from the constant-product curve (what a
full sell would actually return, net of protocol/creator fees), and
exits are driven by that ratio rather than raw price:

- hard stop at 0.88× cost;
- sell 60% at 1.35×, then trail the remainder;
- trailing exit once the peak ratio has reached 1.12× and falls 10%
  below that peak;
- time stops: leave after ~700 slots without progress, and always
  after ~3000 slots;
- flow exit if the demand signal disappears while the position is
  barely profitable;
- after a full exit the mint is banned for 6000 slots, so the bot never
  revenge-trades a coin it just left.

## Layout

- `main.ts` — the strategy (entrypoint, run with Node ≥ 22.18).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored verbatim.
- `LICENSE` — MIT.
