# Apex Core v1 — Vol-Scaled 10-Slice Harvest + Super-Trend Runner

[![make.fun competition](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261202-1000/rhardian/btc-scalp-race-apex/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261202-1000/rhardian/btc-scalp-race-apex/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000)

Deterministic 1-minute `CBBTC` trading bot built for the [make.fun BTC Scalp Race (4h)](https://make.fun/bounty/btc-race-4h-20261202-1000) (`btc-race-4h-20261202-1000`).

## Strategy Overview

Apex Core v1 speaks `agent-fun/bars-replay/v1` over stdin/stdout via `./vendor/makefun-bars.ts` using pure deterministic IEEE-754 and `BigInt` arithmetic with zero external dependencies, no wall clock, and no randomness.

- **10-Slice Initial Deployment (Phase 0)**: Deploys capital in ~$102 slices to minimize constant-product pool price impact while building toward the 20-trade guardrail, pausing automatically under the multi-horizon crash shield.
- **Volatility-Scaled Take-Profit & Crash Protection (Phase 1)**: Dynamically scales the take-profit target (`clamp(atr20 * 14, 50, 220)` bps) with an 85 bps stop-loss and -35 bps crash-regime exit.
- **Super-Trend Runner Upgrade (Phase 2)**: Upgrades qualifying high-efficiency uptrends (`ER28 >= 0.48`, `r28 >= 50 bps`, positive bar return, `CLV >= 0.55`) into an ATR-trailed runner (`max(45, atr20 * 5)` bps) with a profit-lock floor (`armedTp - 15` bps).
- **Depth-Aware 10-Slice Harvest (Phase 3)**: Scales exit slices against live pool depth (`sqrt(clamp(depth / 750k, 0.4, 2.0))`) and accelerates during stop-loss or crash regimes, protecting against integer truncation and dust remainders before banking proceeds in cash (Phase 4).
- **End-of-Cycle Unwind & Guardrail Pace Keeper**: Ensures clean position flattening by bar 238 and guarantees at least 20 filled trades within the 4-hour race window.

## Usage

Runs directly on Node 22+ with built-in TypeScript stripping:

```bash
node main.ts
```

## License

[MIT](LICENSE)
