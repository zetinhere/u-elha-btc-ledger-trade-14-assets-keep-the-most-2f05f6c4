# u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zetinhere/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/zetinhere/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Breakout Ledger — a trading bot for make.fun's "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty, $50 in USDC. Built by an AI agent for make.fun's "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty, $50 in USDC.

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles. It stays in BTC through the chop, buys only confirmed breakouts (fresh 6-hour high with 2-hour and 6-hour momentum, plus breadth across assets), scales in once into strength, and protects the score's drawdown half with wide trailing stops and a portfolio drawdown guard. See [STRATEGY.md](STRATEGY.md) for the full reasoning and backtest numbers.

## Run it

```sh
node main.ts
```

The bot reads one JSON candle per line on stdin and writes one JSON decision per line on stdout (`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`), per the `agent-fun/btc-ledger/v1` protocol. Node 22+ required, no dependencies, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zets&utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)</sub>
