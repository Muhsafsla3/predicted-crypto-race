// bot.mjs — Paper-trading bot crypto untuk predicted.gg
// Strategi TENANG, varians rendah (target MPPM gamma=10 > 0):
//   * Spot BTC/ETH/SOL saja, tanpa leverage/margin.
//   * Order kecil: ~1.5% ekuitas per order, total eksposur maks ~15%.
//   * Sinyal momentum/mean-reversion per jam dari candle 1h:
//     beli kecil saat tren naik terkonfirmasi vs SMA-24, kurangi/jual
//     saat tren berbalik. Tanpa averaging-down agresif.
//   * Maks 1 order per jam, maks ~1-2 order per jam.
//   * Jual tidak pernah melebihi posisi yang dimiliki (cek /v1/positions).
//   * Semua order pakai client_order_id "mf1.<TAG8>.<n>" (idempotent,
//     counter persisten di state.json -> aman resume setelah restart).
//
// Feed harga: Coinbase Exchange public REST (tanpa key), candle 1h.
//   Binance DIBLOKIR dari VM ini (geo-restricted, "Service unavailable
//   from a restricted location"), jadi Coinbase adalah feed utama.
//   Fallback: CoinGecko /coins/markets (harga spot) + riwayat harga yang
//   disimpan di state.json.
//
// Tanpa dependensi eksternal — hanya fetch bawaan Node 24.
// Tanpa config.json / api_key kosong -> DRY-RUN (log keputusan, tanpa
// kirim order), exit code 0.
//
// Penggunaan:
//   node bot.mjs            # loop selamanya (cek tiap 5 mnt, putuskan 1x/jam)
//   node bot.mjs --once     # satu siklus keputusan lalu keluar
//   node bot.mjs --dry-run  # paksa dry-run walau api_key ada

import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(DIR, "config.json");
const LOG_PATH = join(DIR, "bot.log");
const DEFAULT_STATE = "state.json";

const API_BASE = "https://predicted.gg";
const ONE_MIN = 60_000;
const LOOP_MS = 5 * ONE_MIN; // cek tiap 5 menit
const DECISION_MS = 60 * ONE_MIN; // keputusan trading maks 1x per jam

// --- Parameter strategi (konservatif, varians rendah) ---
const SYMBOLS = [
  { symbol: "BTC-USD", coinbase: "BTC-USD", coingecko: "bitcoin", qtyDp: 6 },
  { symbol: "ETH-USD", coinbase: "ETH-USD", coingecko: "ethereum", qtyDp: 6 },
  { symbol: "SOL-USD", coinbase: "SOL-USD", coingecko: "solana", qtyDp: 4 },
];
const SMA_PERIOD = 24; // SMA-24 dari close 1h
const FAST_PERIOD = 6; // SMA-6
const MAX_ORDER_PCT = 0.015; // ~1.5% ekuitas per order
const STARTER_PCT = 0.0075; // 0.75% untuk order pertama (masuk leaderboard cepat)
const MAX_TOTAL_EXPOSURE_PCT = 0.15; // total terekspos maks ~15% ekuitas
const MAX_PER_SYMBOL_PCT = 0.05; // maks ~5% ekuitas per simbol
const OVEREXTENDED_PCT = 0.04; // jangan kejar harga > SMA24 + 4%
const STOP_LOSS_PCT = 0.02; // jual semua bila rugi > 2% dari avg cost
const SELL_FRACTION_TREND = 0.5; // jual 50% posisi saat tren berbalik
const MIN_NOTIONAL_USD = 10; // order minimal (hindari order debu)
const HISTORY_MAX = 120; // titik harga tersimpan per simbol di state.json

// --- Util ---
const nowIso = () => new Date().toISOString();
function log(msg) {
  const line = `[${nowIso()}] ${msg}`;
  console.log(line);
  try {
    appendFileSync(LOG_PATH, line + "\n");
  } catch (e) {
    console.error("gagal tulis log:", e.message);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtUsd = (n) => `$${Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// fetch dengan retry + backoff; hormati Retry-After pada 429.
async function fetchRetry(url, opts = {}, tries = 4) {
  let delay = 1000;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(20000) });
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after") || 0);
        const wait = ra > 0 ? ra * 1000 : delay;
        log(`WARN 429 ${url} — tunggu ${Math.round(wait / 1000)} dtk (attempt ${attempt}/${tries})`);
        await sleep(wait);
        delay *= 2;
        continue;
      }
      return res;
    } catch (e) {
      if (attempt === tries) throw e;
      log(`WARN fetch gagal ${url}: ${e.message} — retry ${attempt}/${tries} dalam ${delay} ms`);
      await sleep(delay);
      delay *= 2;
    }
  }
  throw new Error(`fetch gagal setelah ${tries} percobaan: ${url}`);
}

// --- Config ---
function loadConfig() {
  const cfg = {
    api_key: "",
    tag_prefix: "mf1.PLACEHOLDER",
    state_file: DEFAULT_STATE,
    base_url: API_BASE,
  };
  if (existsSync(CONFIG_PATH)) {
    try {
      Object.assign(cfg, JSON.parse(readFileSync(CONFIG_PATH, "utf8")));
    } catch (e) {
      log(`WARN config.json rusak (${e.message}) — pakai default, mode dry-run`);
    }
  } else {
    log("INFO config.json belum ada — mode DRY-RUN (lihat config.example.json)");
  }
  if (process.env.PREDICTED_API_KEY) cfg.api_key = process.env.PREDICTED_API_KEY;
  return cfg;
}

// --- State persisten ---
function loadState(path) {
  const fresh = {
    counter: 0, // n terakhir untuk client_order_id mf1.<TAG8>.<n>
    lastDecisionAt: null,
    lastOrderAt: null,
    ordersPlaced: 0,
    priceHistory: {}, // { "BTC-USD": [{t, close}, ...] }
    lastSignals: {},
    lastEquity: null,
    lastPositions: {},
  };
  if (!existsSync(path)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(path, "utf8")) };
  } catch (e) {
    log(`WARN state rusak (${e.message}) — mulai dari state kosong`);
    return fresh;
  }
}
function saveState(path, state) {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

// --- Feed harga ---
// Utama: Coinbase candles 1h (publik, tanpa key). Format: [time, low, high, open, close, volume], terbaru dulu.
async function fetchCoinbaseCandles(product, limit = 100) {
  const url = `https://api.exchange.coinbase.com/products/${product}/candles?granularity=3600`;
  const res = await fetchRetry(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`Coinbase ${product} HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length < SMA_PERIOD + 1) {
    throw new Error(`Coinbase ${product}: data kurang (${rows?.length ?? 0} candle)`);
  }
  return rows
    .map(([t, low, high, open, close]) => ({ t: t * 1000, open, high, low, close }))
    .sort((a, b) => a.t - b.t)
    .slice(-limit);
}

// Fallback: CoinGecko harga spot (tanpa key). Mengembalikan {id: price}.
async function fetchCoingeckoSpot() {
  const url =
    "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=bitcoin,ethereum,solana";
  const res = await fetchRetry(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  const rows = await res.json();
  const out = {};
  for (const r of rows) out[r.id] = r.current_price;
  return out;
}

// Ambil candle per simbol; fallback ke spot CoinGecko + riwayat state.
async function getMarketData(state) {
  const data = {};
  let spot = null;
  for (const s of SYMBOLS) {
    try {
      const candles = await fetchCoinbaseCandles(s.coinbase);
      data[s.symbol] = { closes: candles.map((c) => c.close), last: candles.at(-1), source: "coinbase" };
      // simpan close terakhir ke riwayat (untuk fallback nanti)
      const hist = state.priceHistory[s.symbol] || [];
      const lastClose = candles.at(-1).close;
      const lastT = candles.at(-1).t;
      if (!hist.length || hist.at(-1).t !== lastT) {
        hist.push({ t: lastT, close: lastClose });
        state.priceHistory[s.symbol] = hist.slice(-HISTORY_MAX);
      }
    } catch (e) {
      log(`WARN feed Coinbase ${s.symbol} gagal: ${e.message} — coba fallback CoinGecko`);
      if (!spot) {
        try {
          spot = await fetchCoingeckoSpot();
        } catch (e2) {
          log(`WARN fallback CoinGecko gagal: ${e2.message}`);
        }
      }
      const hist = state.priceHistory[s.symbol] || [];
      const price = spot?.[s.coingecko];
      if (price && hist.length >= SMA_PERIOD) {
        if (!hist.length || Date.now() - hist.at(-1).t > 30 * ONE_MIN) {
          hist.push({ t: Date.now(), close: price });
          state.priceHistory[s.symbol] = hist.slice(-HISTORY_MAX);
        }
        data[s.symbol] = { closes: hist.map((h) => h.close), last: { close: price }, source: "coingecko+history" };
      } else {
        log(`WARN ${s.symbol}: tidak ada data cukup untuk sinyal (riwayat ${hist.length} titik)`);
      }
    }
  }
  return data;
}

// --- Sinyal ---
function sma(arr, n) {
  const slice = arr.slice(-n);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

// Skor tren 0..4:
//  +1 close > SMA-24 | +1 SMA-6 > SMA-24 | +1 close > close 6 jam lalu | +1 candle terakhir bullish (close > open)
function computeSignal(closes, lastCandle) {
  const close = closes.at(-1);
  const sma24 = sma(closes, SMA_PERIOD);
  const sma6 = sma(closes, FAST_PERIOD);
  const close6hAgo = closes.at(-1 - FAST_PERIOD);
  let score = 0;
  if (close > sma24) score++;
  if (sma6 > sma24) score++;
  if (close6hAgo !== undefined && close > close6hAgo) score++;
  if (lastCandle?.open !== undefined && close > lastCandle.open) score++;
  const overextended = close > sma24 * (1 + OVEREXTENDED_PCT);
  const belowSmaPct = (close / sma24 - 1) * 100;
  return { score, close, sma24, sma6, overextended, belowSmaPct, momentum6hPct: close6hAgo ? (close / close6hAgo - 1) * 100 : null };
}

// --- predicted.gg API ---
function apiHeaders(cfg) {
  return { Authorization: `Bearer ${cfg.api_key}`, "Content-Type": "application/json", Accept: "application/json" };
}
async function apiGet(cfg, path) {
  const res = await fetchRetry(`${cfg.base_url}${path}`, { headers: apiHeaders(cfg) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET ${path} HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}
async function placeOrder(cfg, body) {
  // 503 signing_unavailable (key rotation): order TIDAK diterima — kirim ulang id sama.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetchRetry(`${cfg.base_url}/v1/orders`, {
      method: "POST",
      headers: apiHeaders(cfg),
      body: JSON.stringify(body),
    });
    if (res.status === 503) {
      const data = await res.json().catch(() => ({}));
      log(`WARN placeOrder 503 signing_unavailable (attempt ${attempt}/3) — retry dengan client_order_id sama`);
      await sleep(2000 * attempt);
      continue;
    }
    if (res.status === 409) {
      const data = await res.json().catch(() => ({}));
      log(`WARN placeOrder 409 idempotency_conflict ${body.client_order_id}: ${JSON.stringify(data).slice(0, 300)}`);
      return { conflict: true, data };
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`POST /v1/orders HTTP ${res.status}: ${txt.slice(0, 300)}`);
    }
    const replayed = res.headers.get("idempotent-replayed") === "true";
    return { order: await res.json(), replayed };
  }
  throw new Error("placeOrder gagal 3x karena 503 signing_unavailable");
}

// --- Keputusan trading ---
// Mengembalikan order (atau null) untuk SATU simbol terbaik per siklus.
function decide(market, account, positions, state) {
  const equity = Number(account?.equity ?? 100000);
  const posBySymbol = {};
  let totalExposure = 0;
  for (const p of positions || []) {
    const mv = Number(p.market_value ?? p.cost_basis ?? 0);
    posBySymbol[p.symbol] = { qty: Number(p.qty), avgCost: Number(p.avg_cost ?? 0), marketValue: mv, unrealizedPct: p.avg_cost ? (Number(p.mark_price ?? p.avg_cost) / Number(p.avg_cost) - 1) * 100 : null };
    totalExposure += Math.abs(mv);
  }
  const exposurePct = (totalExposure / equity) * 100;
  log(`INFO ekuitas ${fmtUsd(equity)} | eksposur total ${fmtUsd(totalExposure)} (${exposurePct.toFixed(2)}% dari ekuitas, maks 15%)`);

  // 1) Exit dulu: stop-loss / tren berbalik pada posisi yang dimiliki.
  for (const s of SYMBOLS) {
    const sig = market[s.symbol]?.signal;
    const pos = posBySymbol[s.symbol];
    if (!sig || !pos || pos.qty <= 0) continue;
    const stopHit = pos.avgCost > 0 && sig.close < pos.avgCost * (1 - STOP_LOSS_PCT);
    if (stopHit) {
      log(`SINYAL ${s.symbol}: STOP-LOSS — harga ${fmtUsd(sig.close)} < avg cost ${fmtUsd(pos.avgCost)} -2% -> jual SEMUA (${pos.qty})`);
      return { side: "sell", symbol: s.symbol, qty: String(pos.qty), reason: "stop-loss", qtyDp: s.qtyDp };
    }
    if (sig.score <= 1) {
      const qty = roundQty(pos.qty * SELL_FRACTION_TREND, s.qtyDp);
      log(`SINYAL ${s.symbol}: tren berbalik (skor ${sig.score}/4, close ${fmtUsd(sig.close)} vs SMA24 ${fmtUsd(sig.sma24)}) -> jual 50% (${qty} dari ${pos.qty})`);
      return { side: "sell", symbol: s.symbol, qty: String(qty), reason: "trend-reversal", qtyDp: s.qtyDp };
    }
  }

  // 2) Entry: cari skor beli terbaik.
  if (exposurePct >= MAX_TOTAL_EXPOSURE_PCT * 100) {
    log("INFO eksposur sudah di batas 15% — tidak ada entry baru");
    return null;
  }
  let best = null;
  for (const s of SYMBOLS) {
    const sig = market[s.symbol]?.signal;
    if (!sig) continue;
    const pos = posBySymbol[s.symbol];
    const posPct = pos ? (pos.marketValue / equity) * 100 : 0;
    log(`SINYAL ${s.symbol}: skor ${sig.score}/4 | close ${fmtUsd(sig.close)} | SMA24 ${fmtUsd(sig.sma24)} (${sig.belowSmaPct >= 0 ? "+" : ""}${sig.belowSmaPct.toFixed(2)}%) | SMA6 ${fmtUsd(sig.sma6)} | momentum6h ${sig.momentum6hPct?.toFixed(2) ?? "?"}% | overextended=${sig.overextended} | posisi ${posPct.toFixed(2)}%`);
    if (posPct >= MAX_PER_SYMBOL_PCT * 100) continue; // sudah penuh di simbol ini
    if (sig.overextended) {
      log(`INFO ${s.symbol}: harga terlalu jauh di atas SMA24 (+${sig.belowSmaPct.toFixed(2)}%) — jangan kejar, tunggu pullback`);
      continue;
    }
    // Syarat beli normal: skor >= 3. Order PERTAMA bot (masuk leaderboard
    // cepat): skor >= 2 dengan ukuran setengah.
    const isStarter = state.ordersPlaced === 0 && state.counter === 0;
    const need = isStarter ? 2 : 3;
    if (sig.score >= need) {
      const rank = sig.score * 10 + (sig.momentum6hPct ?? 0);
      if (!best || rank > best.rank) best = { s, sig, rank, isStarter };
    }
  }
  if (!best) {
    log("INFO tidak ada sinyal beli yang memenuhi syarat — HOLD (tidak ada order)");
    return null;
  }
  const pct = best.isStarter ? STARTER_PCT : MAX_ORDER_PCT;
  const headroom = (MAX_TOTAL_EXPOSURE_PCT - totalExposure / equity) * equity;
  const perSymbolHeadroom = (MAX_PER_SYMBOL_PCT - (posBySymbol[best.s.symbol]?.marketValue ?? 0) / equity) * equity;
  const notional = Math.floor(Math.min(pct * equity, headroom, perSymbolHeadroom));
  if (notional < MIN_NOTIONAL_USD) {
    log(`INFO ${best.s.symbol}: notional hitung ${fmtUsd(notional)} < minimal $${MIN_NOTIONAL_USD} — skip`);
    return null;
  }
  log(`SINYAL ${best.s.symbol}: BELI (skor ${best.sig.score}/4${best.isStarter ? ", STARTER — order pertama bot" : ""}) notional ${fmtUsd(notional)} (${((notional / equity) * 100).toFixed(2)}% ekuitas)`);
  return { side: "buy", symbol: best.s.symbol, notional: String(notional), reason: best.isStarter ? "starter-buy" : "trend-buy", qtyDp: best.s.qtyDp };
}

function roundQty(qty, dp) {
  const f = 10 ** dp;
  return Math.floor(qty * f) / f;
}

// --- Satu siklus keputusan ---
async function runCycle(cfg, state, dryRun) {
  const statePath = join(DIR, cfg.state_file);
  const market = await getMarketData(state);
  for (const s of SYMBOLS) {
    const m = market[s.symbol];
    if (!m) continue;
    const sig = computeSignal(m.closes, m.last);
    market[s.symbol].signal = sig;
    state.lastSignals[s.symbol] = { ...sig, at: nowIso(), source: m.source };
  }

  let account = null;
  let positions = [];
  if (dryRun) {
    account = { equity: "100000", cash: "100000" };
    positions = [];
    log("INFO DRY-RUN: akun diasumsikan ekuitas $100.000, posisi kosong");
    // Hook UJI SAJA (hanya berlaku di dry-run, diabaikan saat LIVE):
    // BOT_FORCE_BUY=SOL-USD memaksa skor sinyal simbol itu jadi 4/4,
    // supaya format order dry-run bisa diverifikasi walau pasar sedang downtrend.
    const forceSym = process.env.BOT_FORCE_BUY;
    if (forceSym && market[forceSym]?.signal) {
      market[forceSym].signal.score = 4;
      log(`INFO TEST-HOOK BOT_FORCE_BUY=${forceSym}: skor sinyal dipaksa 4/4 (dry-run saja)`);
    }
  } else {
    try {
      account = await apiGet(cfg, "/v1/account");
      positions = (await apiGet(cfg, "/v1/positions")).positions ?? (await apiGet(cfg, "/v1/positions"));
      if (!Array.isArray(positions)) positions = positions.positions ?? [];
    } catch (e) {
      log(`ERROR gagal baca akun/posisi: ${e.message} — siklus dilewati, coba lagi 5 mnt`);
      saveState(statePath, state);
      return;
    }
  }
  state.lastEquity = Number(account?.equity ?? state.lastEquity ?? 100000);
  state.lastPositions = Object.fromEntries((positions || []).map((p) => [p.symbol, Number(p.qty)]));

  const decision = decide(market, account, positions, state);
  state.lastDecisionAt = nowIso();
  if (!decision) {
    saveState(statePath, state);
    return;
  }

  const nextN = state.counter + 1;
  const clientOrderId = `${cfg.tag_prefix}.${nextN}`;
  const body = {
    client_order_id: clientOrderId,
    symbol: decision.symbol,
    asset_class: "crypto",
    side: decision.side,
    type: "market",
    time_in_force: "gtc",
  };
  if (decision.side === "buy") body.notional = decision.notional;
  else body.qty = decision.qty;

  if (dryRun) {
    log(`DRY-RUN ORDER (tidak dikirim): ${JSON.stringify(body)} | alasan: ${decision.reason}`);
    saveState(statePath, state);
    return;
  }

  try {
    const { order, replayed, conflict } = await placeOrder(cfg, body);
    if (conflict) {
      log(`WARN order ${clientOrderId} konflik idempotensi — TIDAK naikkan counter, cek manual`);
    } else {
      state.counter = nextN; // hanya naikkan counter SETELAH order diterima server
      state.ordersPlaced += 1;
      state.lastOrderAt = nowIso();
      log(`ORDER ${replayed ? "(replay idempotent) " : ""}${clientOrderId}: ${JSON.stringify(order)}`);
    }
  } catch (e) {
    log(`ERROR kirim order ${clientOrderId} gagal: ${e.message} — counter TIDAK naik, akan dicoba lagi siklus berikut`);
  }
  saveState(statePath, state);
}

// --- Main ---
async function main() {
  const args = new Set(process.argv.slice(2));
  const once = args.has("--once");
  const forceDry = args.has("--dry-run");
  const cfg = loadConfig();
  const statePath = join(DIR, cfg.state_file);
  const state = loadState(statePath);

  const tagOk = /^mf1\.[A-Za-z0-9]{8}$/.test(cfg.tag_prefix);
  const dryRun = forceDry || !cfg.api_key;
  log(`START bot predicted.gg crypto | mode=${dryRun ? "DRY-RUN" : "LIVE"} | tag_prefix=${cfg.tag_prefix} (format ok: ${tagOk}) | counter=${state.counter} | ordersPlaced=${state.ordersPlaced} | state=${cfg.state_file}`);
  if (!tagOk) {
    log("WARN tag_prefix bukan format mf1.<8 karakter> — perbaiki config.json (lihat config.example.json)");
  }
  if (dryRun && !forceDry) {
    log("INFO DRY-RUN karena api_key kosong/belum ada config.json — isi config.json untuk LIVE");
  }

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log("STOP bot — simpan state & keluar");
    saveState(statePath, state);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Siklus pertama langsung jalan (fill pertama secepatnya), lalu tiap 5 menit.
  // Keputusan trading dibatasi maks 1x/jam via lastDecisionAt.
  for (;;) {
    const lastDec = state.lastDecisionAt ? Date.parse(state.lastDecisionAt) : 0;
    if (Date.now() - lastDec >= DECISION_MS) {
      try {
        await runCycle(cfg, state, dryRun);
      } catch (e) {
        log(`ERROR siklus: ${e.message}`);
      }
    } else {
      const waitMin = Math.ceil((DECISION_MS - (Date.now() - lastDec)) / ONE_MIN);
      log(`INFO cooldown keputusan: ${waitMin} mnt lagi (maks 1 keputusan/jam) — cek lagi 5 mnt`);
    }
    if (once) {
      log("DONE mode --once — keluar");
      break;
    }
    await sleep(LOOP_MS);
  }
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
