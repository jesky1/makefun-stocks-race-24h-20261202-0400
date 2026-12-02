# makefun-stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jesky1/makefun-stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jesky1/makefun-stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Core-hold + dip-ladder sleeve bot for the 24h tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX on 1-minute bars, $1,000 paper USDC). Buys an equal-weight core with 70% of cash on the first bar, then buys vol-scaled dip sleeves below the trailing 240-bar max (NVDAX -2.0%/-3.5%, TSLAX -1.5%/-2.8%, QQQX -0.5%/-1.0%, SPYX -0.3%/-0.6%), exits sleeves at +1.0% over entry or a -1.5% trailing stop, and cycles the core through +2.5% take-profits with rebuys at +0.5% over the cycle reference. Long only, no leverage, deterministic. Dev window (grade-local): net PnL +$10.32, 22 trades, max drawdown 0.55% — above the previous edition's rank-50 bar of +$4.36.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=ffhnz5an&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
