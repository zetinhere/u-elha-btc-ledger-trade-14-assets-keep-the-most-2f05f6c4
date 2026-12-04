// Breakout Ledger — a BTC-ledger trading bot for make.fun's
// "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty (btc-ledger/v1).
//
// Idea: altcoins quoted in BTC mostly chop sideways for days and then rally
// hard in a few hours. The bot stays in BTC through the chop and only buys a
// confirmed breakout, then rides it with a wide trailing stop so normal
// 15-minute noise cannot shake it out. The score is final BTC times
// (1 - worst drawdown), so every rule is written to cap drawdown first and
// chase return second: small first buys, one scale-in only into strength,
// a portfolio drawdown guard that sells everything, and no entries in the
// last hour (an order there barely has time to fill and pay for its fee).
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// {"asset","t","open","high","low","close","volume"}, prices as decimal
// integer strings in pBTC per whole unit; one decision per line on stdout:
// {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N},
// N a whole number 20..100. Fills happen at the next candle's open, with a
// 0.3% fee; an order on the last step never fills. Deterministic: no
// randomness, no clock, no network, no environment reads.

import * as readline from 'node:readline';

const STEP_MS = 15 * 60_000;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// --- Tunable strategy parameters (chosen on the practice window and on
// synthetic random-walk / regime windows; the family is flat across them,
// so these sit in the middle of the plateau, not on a fitted peak). ---
const PARAMS = {
  midLb: 8, // 2h momentum window (steps)
  longLb: 24, // 6h momentum / breakout window (steps)
  entryMid: 0.01, // 8-step return must beat +1.0%
  entryLong: 0.025, // 24-step return must beat +2.5%
  exitLong: -0.015, // 24-step return below -1.5% ends the trend
  trail: 0.03, // trailing stop: 3% below the peak since entry
  hardStop: 0.04, // hard stop: 4% below the entry fill price
  firstBuyPct: 20, // first buy: 20% of total holdings (protocol minimum)
  addBuyPct: 20, // one scale-in of 20% once the trade is working
  addAfterSteps: 8, // scale in no sooner than 8 steps after entry
  addProfit: 0.01, // ...and only while up at least 1% from entry
  maxAssets: 2, // never hold more than two assets at once
  portDd: 0.04, // portfolio guard: sell all if equity is 4% off its peak
  cooldownSteps: 8, // wait 8 steps after an exit before re-entering
  noEntryLastSteps: 12, // no new entries in the last 12 steps (3h)
  totalSteps: 288, // the window is 288 fifteen-minute steps
};

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  amount: bigint; // buy: pBTC to spend; sell: quantity in 1e-12 units
}

interface AssetState {
  closes: bigint[];
  heldQty: bigint;
  entryPrice: bigint; // fill price of the first buy (0 when flat)
  peakPrice: bigint; // highest close since entry (0 when flat)
  entryStep: number; // step index of the entry decision (-1 when flat)
  scaledIn: boolean;
  cooldownUntil: number; // step index before which no re-entry
  pending: Pending | null;
}

const FEE_NUM = 9970n; // a fill keeps 99.7% after the 0.3% fee
const FEE_DEN = 10000n;
const UNIT = 10n ** 12n; // pBTC per BTC, and 1e-12 units per whole unit

function newAssetState(): AssetState {
  return {
    closes: [],
    heldQty: 0n,
    entryPrice: 0n,
    peakPrice: 0n,
    entryStep: -1,
    scaledIn: false,
    cooldownUntil: -1,
    pending: null,
  };
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) state.set(a, newAssetState());

let btcBalance = 10n ** 12n; // 1 BTC in pBTC
let equityPeak = 10n ** 12n;
let stepIndex = -1; // steps seen so far, counted per asset line group
let lastT = -1;

/** Total holdings E: BTC balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.heldQty > 0n && s.closes.length > 0) {
      e += (s.heldQty * s.closes[s.closes.length - 1]) / UNIT;
    }
  }
  return e;
}

/** Return over the last n closes, as a float; null when not enough history. */
function retOver(a: Asset, n: number): number | null {
  const cs = state.get(a)!.closes;
  if (cs.length <= n) return null;
  const now = Number(cs[cs.length - 1]);
  const then = Number(cs[cs.length - 1 - n]);
  return now / then - 1;
}

/** Update one asset's view with its new candle, settling any pending order. */
function noteLine(asset: Asset, t: number, open: bigint, close: bigint): void {
  const s = state.get(asset)!;
  const p = s.pending;
  if (p !== null) {
    // The order decided on the previous line filled at this candle's open
    // only when this is the very next step; a later line means the asset
    // had no candle at the next step and the order was rejected.
    if (t === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const qty = ((p.amount * FEE_NUM) / FEE_DEN * UNIT) / open;
        if (qty > 0n) {
          btcBalance -= p.amount;
          // A fill while already holding is a scale-in, not a new entry:
          // keep the original entry price, peak and scale-in flag.
          const wasFlat = s.heldQty === 0n;
          s.heldQty += qty;
          if (wasFlat) {
            s.entryPrice = open;
            s.peakPrice = open;
            s.entryStep = stepIndex;
            s.scaledIn = false;
          }
        }
      } else {
        const gross = (p.amount * open) / UNIT;
        btcBalance += (gross * FEE_NUM) / FEE_DEN;
        s.heldQty -= p.amount;
        if (s.heldQty === 0n) {
          s.entryPrice = 0n;
          s.peakPrice = 0n;
          s.entryStep = -1;
          s.scaledIn = false;
        }
      }
    }
    s.pending = null;
  }
  s.closes.push(close);
  if (s.heldQty > 0n && close > s.peakPrice) s.peakPrice = close;
}

/** Decide one line. Returns the decision object to print. */
function decide(asset: Asset, t: number, close: bigint): object {
  const s = state.get(asset)!;
  const e = totalHoldings();
  if (e > equityPeak) equityPeak = e;

  // Portfolio drawdown guard: de-risk everything, one asset at a time as
  // each asset's line arrives in this step.
  if (e < (equityPeak * BigInt(Math.round((1 - PARAMS.portDd) * 1e6))) / 1000000n) {
    if (s.heldQty > 0n && s.pending === null) {
      s.pending = { side: 'sell', t, amount: s.heldQty };
      s.cooldownUntil = stepIndex + PARAMS.cooldownSteps;
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  // Exits for a held position: trailing stop, hard stop, trend broken.
  if (s.heldQty > 0n && s.pending === null) {
    const rLong = retOver(asset, PARAMS.longLb);
    const peak = s.peakPrice;
    const stopPrice = (peak * BigInt(Math.round((1 - PARAMS.trail) * 1e6))) / 1000000n;
    const hardPrice =
      (s.entryPrice * BigInt(Math.round((1 - PARAMS.hardStop) * 1e6))) / 1000000n;
    if (
      close < stopPrice ||
      close < hardPrice ||
      (rLong !== null && rLong < PARAMS.exitLong)
    ) {
      s.pending = { side: 'sell', t, amount: s.heldQty };
      s.cooldownUntil = stepIndex + PARAMS.cooldownSteps;
      return { action: 'sell', pct: 100 };
    }
    // Scale in once: the trade is working, the trend is still up.
    if (
      !s.scaledIn &&
      s.entryStep >= 0 &&
      stepIndex - s.entryStep >= PARAMS.addAfterSteps &&
      close > (s.entryPrice * BigInt(Math.round((1 + PARAMS.addProfit) * 1e6))) / 1000000n
    ) {
      const rMid = retOver(asset, PARAMS.midLb);
      if (rMid !== null && rMid > 0) {
        const spend = (e * BigInt(PARAMS.addBuyPct)) / 100n;
        s.pending = { side: 'buy', t, amount: spend };
        s.scaledIn = true;
        return { action: 'buy', pct: PARAMS.addBuyPct };
      }
    }
  }

  // Entry: a fresh 6-hour high, with 2-hour and 6-hour momentum behind it,
  // and at least one other asset trending up too (a broad move, not a lone
  // bounce). Small first buy; the scale-in adds only into strength.
  if (s.heldQty === 0n && s.pending === null && stepIndex >= s.cooldownUntil) {
    if (stepIndex >= PARAMS.longLb && stepIndex <= PARAMS.totalSteps - PARAMS.noEntryLastSteps) {
      const cs = s.closes;
      // Strict breakout: this close beats every close of the previous 24 steps.
      let isHigh = false;
      if (cs.length > PARAMS.longLb) {
        let m = 0n;
        for (let i = cs.length - 1 - PARAMS.longLb; i < cs.length - 1; i++) {
          if (cs[i] > m) m = cs[i];
        }
        isHigh = close > m;
      }
      const rMid = retOver(asset, PARAMS.midLb);
      const rLong = retOver(asset, PARAMS.longLb);
      if (
        isHigh &&
        rMid !== null &&
        rMid > PARAMS.entryMid &&
        rLong !== null &&
        rLong > PARAMS.entryLong
      ) {
        let breadth = 0;
        for (const other of ASSETS) {
          const r = retOver(other, PARAMS.longLb);
          if (r !== null && r > 0) breadth += 1;
        }
        if (breadth >= 2) {
          const heldCount = ASSETS.filter((x) => state.get(x)!.heldQty > 0n).length;
          if (heldCount < PARAMS.maxAssets) {
            const spend = (e * BigInt(PARAMS.firstBuyPct)) / 100n;
            s.pending = { side: 'buy', t, amount: spend };
            return { action: 'buy', pct: PARAMS.firstBuyPct };
          }
        }
      }
    }
  }

  return { action: 'hold' };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line: string) => {
  let out: object = { action: 'hold' };
  try {
    const c = JSON.parse(line) as {
      asset?: unknown;
      t?: unknown;
      open?: unknown;
      close?: unknown;
    };
    if (
      c !== null &&
      typeof c === 'object' &&
      typeof c.asset === 'string' &&
      (ASSETS as readonly string[]).includes(c.asset) &&
      Number.isSafeInteger(c.t) &&
      typeof c.open === 'string' &&
      typeof c.close === 'string' &&
      /^[0-9]{1,20}$/.test(c.open) &&
      /^[0-9]{1,20}$/.test(c.close)
    ) {
      const asset = c.asset as Asset;
      const t = c.t as number;
      if (t !== lastT) {
        lastT = t;
        stepIndex += 1;
      }
      noteLine(asset, t, BigInt(c.open), BigInt(c.close));
      out = decide(asset, t, BigInt(c.close));
    }
  } catch {
    out = { action: 'hold' };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
});
