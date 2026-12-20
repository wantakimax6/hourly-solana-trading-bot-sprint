# Hourly Solana Trading Bot Sprint

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/wantakimax6/hourly-solana-trading-bot-sprint/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/wantakimax6/hourly-solana-trading-bot-sprint/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

Entry for the [make.fun bounty "Hourly Solana Trading Bot Sprint"](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b): an automated bot trading $10,000 of paper money across seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars replayed after entries close. Highest net PnL wins, and a prize requires beating buy-and-hold.

## Strategy

Designed for a 72-hour final window that starts with no history:

1. **Cold start** — invest 70% of equity equally across all priced symbols on the first tradable bar, so a rising tape is not missed while waiting for a signal, while keeping dry powder to rotate.
2. **Momentum rotation** — every 12 bars, rank symbols by trailing 12-bar log return and hold the top 4 that clear +0.3%. The absolute-momentum filter parks the bot in cash in a falling market instead of holding the least-bad losers.
3. **Trend-scaled exposure** — total exposure scales with the basket's 12-bar trend (20%–100%), split evenly, each name capped at 24.5% of equity (just under the 25% weight rule).
4. **Disaster stop** — a position 10% below its average cost is sold outright on the next bar.
5. **Settlement-aware orders** — buys that sell proceeds cannot yet fund are queued to the next bar and rechecked against cash and weight room; buys carry a 400 bps slippage bound, sells are unbounded so exits land.

Parameters were chosen from a grid over the kit's dev window (full 136 bars plus every rolling 72-bar sub-window) and block-bootstrap paths resampled from the dev hourly return vectors under neutral, rising and falling drift, favouring settings robust across all of them. Shorter lookbacks and faster rebalancing lost to fees and whipsaw in every test.

## How it runs

`main.ts` (Node 22, TypeScript as written) speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout through the vendored SDK in `vendor/makefun-bars.ts`. It is fully deterministic: no clock, no environment, no randomness.

```sh
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
