// BTC Ledger bot: per-asset slow trend-following with an exact ledger replica.
//
// Strategy (see STRATEGY.md): on each asset's 15-minute candle, follow the
// slow EMA trend (fast 12 / slow 48) confirmed by 12-candle momentum above
// 1% and by the price sitting above its 96-candle average; enter with 33% of
// total holdings, exit on an EMA cross down or a trailing stop. A global
// drawdown guard exits everything if total holdings fall 2% below their peak
// and keeps the bot out until a clear uptrend reappears. The bot keeps an
// exact integer replica of the replay ledger, so it always knows its BTC
// balance, positions and total holdings E. Deterministic: no randomness, no
// clock, no network, standard library only (Node 22, TypeScript as-is).
//
// Protocol (agent-fun/btc-ledger/v1): one JSON object per line on stdin,
// exactly one JSON decision per line on stdout, nothing else:
//   in:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.

import * as readline from "node:readline";

const PBTC = 10n ** 12n;
const STEP_MS = 15 * 60_000;
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;

const FAST = 12; // fast EMA length (candles)
const SLOW = 48; // slow EMA length (candles)
const MOM_K = 12; // momentum lookback (candles)
const MOM_THR = 0.01; // enter only when 12-candle return exceeds 1%
const LT = 96; // long-trend filter: enter only above the 96-candle average
const TRAIL = 0.08; // trailing stop: exit 8% below the position's peak close
const ENTRY_PCT = 33; // percent of total holdings per entry
const GUARD = 0.02; // global drawdown guard: exit all if equity falls 2% off its peak
const GUARD_REARM = 1.01; // re-enter only once the fast EMA beats the slow by 1%

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

type Side = "buy" | "sell";
interface Pending {
  asset: string;
  side: Side;
  amount: bigint; // buy: spend in pBTC; sell: quantity in 10^-12 units
  t: number;
}

interface AssetState {
  closes: number[]; // close prices as floats, for indicators
  emaF: number | null;
  emaS: number | null;
  peak: number; // highest close since the current entry
}

const UNIVERSE = ["ETH", "SOL", "RAY"];

// --- exact ledger replica -------------------------------------------------
let btc = PBTC; // BTC balance, pBTC
const qty = new Map<string, bigint>(UNIVERSE.map((a) => [a, 0n]));
const latest = new Map<string, bigint>();
let pending: Pending[] = [];
let equityPeak = PBTC; // highest total holdings seen so far
let guarded = false; // true while the drawdown guard keeps the bot flat

const state = new Map<string, AssetState>(
  UNIVERSE.map((a) => [a, { closes: [], emaF: null, emaS: null, peak: 0 }]),
);

function settle(asset: string, t: number, open: bigint): void {
  const rest: Pending[] = [];
  for (const p of pending) {
    if (p.asset !== asset) {
      rest.push(p);
      continue;
    }
    if (t === p.t + STEP_MS) {
      if (p.side === "buy") {
        const q = (afterFee(p.amount) * PBTC) / open;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(asset, qty.get(asset)! + q);
        }
      } else {
        const gross = value(p.amount, open);
        btc += afterFee(gross);
        qty.set(asset, qty.get(asset)! - p.amount);
      }
    } else if (t > p.t + STEP_MS) {
      // No candle at the next step: the order was rejected, drop it.
    } else {
      rest.push(p);
    }
  }
  pending = rest;
}

function equity(): bigint {
  let e = btc;
  for (const a of UNIVERSE) {
    const q = qty.get(a)!;
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

function tryBuy(asset: string, t: number): { action: "buy"; pct: number } | null {
  const e = equity();
  const spend = (e * BigInt(ENTRY_PCT)) / 100n;
  const waiting = pending.reduce((s, p) => (p.side === "buy" ? s + p.amount : s), 0n);
  if (spend > btc - waiting) return null;
  pending.push({ asset, side: "buy", amount: spend, t });
  return { action: "buy", pct: ENTRY_PCT };
}

function trySell(
  asset: string,
  t: number,
  pct: number,
): { action: "sell"; pct: number } | null {
  const e = equity();
  const want = (e * BigInt(pct)) / 100n;
  const selling = pending.reduce(
    (s, p) => (p.side === "sell" && p.asset === asset ? s + p.amount : s),
    0n,
  );
  const left = qty.get(asset)! - selling;
  if (left <= 0n) return null;
  let q = (want * PBTC) / latest.get(asset)!;
  if (q === 0n) return null;
  if (q > left) q = left;
  pending.push({ asset, side: "sell", amount: q, t });
  return { action: "sell", pct };
}

// --- decision ---------------------------------------------------------------
function decide(line: string): string {
  let c: unknown;
  try {
    c = JSON.parse(line);
  } catch {
    return '{"action":"hold"}';
  }
  if (c === null || typeof c !== "object" || Array.isArray(c)) return '{"action":"hold"}';
  const o = c as Record<string, unknown>;
  const { asset, t, open, close } = o as {
    asset: unknown;
    t: unknown;
    open: unknown;
    close: unknown;
  };
  if (
    typeof asset !== "string" ||
    typeof t !== "number" ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]+$/.test(open) ||
    !/^[0-9]+$/.test(close) ||
    open.length > 20 ||
    close.length > 20
  ) {
    return '{"action":"hold"}';
  }
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const closeF = Number(close);
  latest.set(asset, closeB);
  settle(asset, t, openB);

  const st = state.get(asset) ?? { closes: [], emaF: null, emaS: null, peak: 0 };
  state.set(asset, st);
  st.closes.push(closeF);
  const af = 2 / (FAST + 1);
  const as = 2 / (SLOW + 1);
  st.emaF = st.emaF === null ? closeF : closeF * af + st.emaF * (1 - af);
  st.emaS = st.emaS === null ? closeF : closeF * as + st.emaS * (1 - as);

  const held = qty.get(asset)! > 0n;
  if (held && closeF > st.peak) st.peak = closeF;
  const trendUp = st.emaF > st.emaS;
  const trendDown = st.emaF < st.emaS;

  // Global drawdown guard: a 2% fall from the equity peak exits this asset
  // and keeps the bot out of every asset until a clear uptrend reappears.
  const e = equity();
  if (e > equityPeak) equityPeak = e;
  if (e < (equityPeak * BigInt(Math.round((1 - GUARD) * 100))) / 100n) {
    if (!guarded) {
      guarded = true;
      if (held) return JSON.stringify(trySell(asset, t, 100) ?? { action: "hold" });
    }
    return '{"action":"hold"}';
  }
  if (guarded) {
    if (st.emaF > st.emaS * GUARD_REARM) guarded = false;
    else return '{"action":"hold"}';
  }
  const mom =
    st.closes.length > MOM_K
      ? st.closes[st.closes.length - 1] / st.closes[st.closes.length - 1 - MOM_K] - 1
      : null;
  let ltOk = true;
  if (st.closes.length >= LT) {
    let sum = 0;
    for (let i = st.closes.length - LT; i < st.closes.length; i++) sum += st.closes[i];
    ltOk = closeF > sum / LT;
  }

  if (held) {
    if (closeF < st.peak * (1 - TRAIL) || trendDown) {
      return JSON.stringify(trySell(asset, t, 100) ?? { action: "hold" });
    }
    return '{"action":"hold"}';
  }
  if (trendUp && ltOk && mom !== null && mom > MOM_THR) {
    const buy = tryBuy(asset, t);
    if (buy) {
      st.peak = closeF;
      return JSON.stringify(buy);
    }
  }
  return '{"action":"hold"}';
}

// --- main loop ----------------------------------------------------------------
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  process.stdout.write(decide(line) + "\n");
});
