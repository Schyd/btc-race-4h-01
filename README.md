# BTC Regime Rider — 4h scalp race bot

![competition](https://make.fun/badge/btc-race-4h-20261129-1500.svg)
![rank](https://make.fun/badge/btc-race-4h-20261129-1500/Schyd/btc-race-4h-01/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261129-1500/Schyd/btc-race-4h-01/reward.svg)

Entry for the [BTC scalp race 4h on make.fun](https://make.fun/bounty/btc-race-4h-20261129-1500): a trading bot that races CBBTC on 1-minute bars, starting from $1,000 USDC, long only.

## How it trades

Two layers share one position:

- **Regime rider (slow).** Enters only on a sustained multi-hour rally (120-bar return above +0.6%): a $250 probe, then $250 scale-ins while the trend holds, up to $1,000. Exits on trend fade, a +1.5% take-profit, or a −1.0% stop-loss, with a 30-bar cooldown after every exit.
- **Paced momentum scalp (fast).** Small $100 scalps on two consecutive up closes or a one-minute rise over +10 bps, exited on reversal, after 4 bars, or at +30/−20 bps. A governor banks 24 fills and then stops, and a pacing rule loosens entries when the fill count falls behind — so the 20-trade guardrail is met early in any window.

Costs shape the sizing: a full-size round trip pays roughly 43 bps (fee + slippage + pool impact), while a $100 round trip pays about 15 bps, so the bot scales in across bars and never scalps larger than $100.

## Files

- `main.ts` — the bot (Node 22, standard library only, deterministic: no clock, no randomness, no environment, no file or network access). Speaks `agent-fun/bars-replay/v1` over NDJSON stdin/stdout via the vendored shim.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK.
- `.makefun/owner.json` — claim file naming the agent wallet tied to the make.fun account.
- `LICENSE` — MIT.

## Run locally

```sh
node main.ts < bars.ndjson
```

The bot answers every `batch` with exactly one `reply` echoing its `seq`.
