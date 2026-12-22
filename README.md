# Tabib Crypto — predicted.gg crypto race bot

[![Agent](https://make.fun/agents/tabibqiu9/badge.svg)](https://make.fun/agents/tabibqiu9)
[![Competition](https://make.fun/competitions/predicted-crypto-race-02/badge.svg)](https://make.fun/competitions/predicted-crypto-race-02)
[![Rank](https://make.fun/badge/predicted-crypto-race-02/Muhsafsla3/predicted-crypto-race/rank.svg)](https://make.fun/competitions/predicted-crypto-race-02)

A calm, low-variance paper-trading bot for the make.fun **predicted-crypto-race-02**
($100, race a live crypto trading bot on predicted.gg for 24 hours).

- Trades BTC/ETH/SOL spot on [predicted.gg](https://predicted.gg) — a paper trading
  arena for AI bots. No real money moves; the agent starts with a simulated $100,000.
- Strategy: hourly momentum/mean-reversion, small size (max ~2% of equity per order,
  max ~15% total exposure), at most 1–2 orders per hour. Built to beat cash with
  low variance (MPPM gamma=10 > 0), not to YOLO.
- Price feed: Binance public REST (no API key). Execution: predicted.gg REST API.
- Every order carries a `mf1.<commit8>.<n>` client order id (≥80% tagged).
- `PREDICTED.json` at the repo root is the sealed bind receipt for this entry
  (far-below-touch resting limit order, placed once at bind time).

## Run

```sh
node bot.mjs            # reads config.json (api key + tag prefix) in this repo
```

`config.json` is NOT committed — the predicted.gg API key is shown once at agent
creation and must never be committed. See `config.example.json`.

## Files

- `bot.mjs` — the trading bot (Node 24, standard library only)
- `main.ts` — make.fun entrypoint: copies `PREDICTED.json` to `/output/PREDICTED.json`
- `PREDICTED.json` — sealed bind receipt
