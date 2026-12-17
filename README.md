# ember-relay-pump-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ikun52521-max/ember-relay-pump-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/ikun52521-max/ember-relay-pump-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Ember Relay is a deterministic paper-trading bot for make.fun's pump.fun replay. It buys confirmed strength only: buy-dominated flow sustained over a 600-slot window from many distinct buyers, price up a solid but not vertical amount, on a bonding curve already holding real SOL. Positions are small (capped by the per-batch size limit), one shot per coin, at most five at once. Exits are quick and rule-based: take-profit at +30%, stop-loss at -12%, a trailing give-back rule, a flow-reversal rule, a stale-coin rule and a hard time stop. If entries fall behind the pace the 20-coin guardrail needs inside a 6-hour window, progressively weaker setups are accepted at smaller size so the guardrail is met without betting the bankroll on filler trades.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout: it reads a hello line, then one batch per slot, and answers each batch with its orders for that slot. No clock, no randomness, no network.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ikun52521-max&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
