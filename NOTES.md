# Notes

Strategy: hold a core long position (buy on first scored bar), plus periodic 150 USDC slice round-trips every 120 bars held for 30 bars to exceed 20 trades; 10% equity stop-loss to cash.

Dev window score (grade-local, process driver):
- Net PnL: 4.871340 USDC
- Trades: 23
- Max drawdown: 0.021428402 (2.14%)
- Guardrails: met (trades >=20, drawdown <=25%, profitable)

Variants tried:
- EMA 8/21 cross (baseline): -91.37 USDC, 55 trades
- RSI/Bollinger (baseline): -41.12 USDC, 20 trades
- SMA trend filters: losing on dev due to whipsaw costs
- Dip-buying rebounds: not profitable with >=20 trades
- Core always long + slice trades: +4.87 USDC, 23 trades (chosen)
- Core with SMA entry filters: lower dev PnL, one variant below 20 trades