// Breakout Ledger — a BTC-ledger trading bot for make.fun's
// "BTC Ledger: Trade 14 Assets, Keep the Most BTC" bounty (btc-ledger/v1).
//
// The market behind this bounty mostly chops sideways for days and then
// rallies hard in a few hours, so the bot stays in BTC through the chop
// and only buys a confirmed breakout, then rides it with a wide trailing
// stop. The score is final BTC times (1 - worst drawdown), so every rule
// is written to cap drawdown first and chase return second: small first
// buys, one scale-in only into strength, a portfolio drawdown guard that
// sells everything, and no entries in the last hour (an order there
// barely has time to fill and pay for its fee).
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// {"asset","t","open","high","low","close","volume"}, prices as decimal
// integer strings in pBTC per whole unit; one decision per line on stdout:
// {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N},
// N a whole number 20..100. Fills happen at the next candle's open, with
// a 0.3% fee; an order on the last step never fills. Deterministic: no
// randomness, no clock, no network, no environment reads.

import * as readline from 'node:readline';

// --- Tunable parameters. Chosen on the practice window and on synthetic
// random-walk / regime windows; the family is flat across them, so these
// sit in the middle of the plateau rather than on a fitted peak. ---
const P = {
  midLb: 8, // 2h momentum window, in steps
  longLb: 24, // 6h momentum / breakout window, in steps
  entryMid: 0.01, // entry needs an 8-step return above +1.0%
  entryLong: 0.025, // ...and a 24-step return above +2.5%
  exitLong: -0.015, // exit when the 24-step return falls below -1.5%
  trailPct: 3, // trailing stop: 3% below the peak since entry
  hardStopPct: 4, // hard stop: 4% below the entry fill price
  firstBuyPct: 20, // first buy: 20% of total holdings (protocol minimum)
  addBuyPct: 20, // one scale-in of 20% once the trade is working
  addAfterSteps: 4, // scale in no sooner than 4 steps after entry
  addProfitPct: 1, // ...and only while up at least 1% from entry
  maxAssets: 2, // never hold more than two assets at once
  portDdPct: 4, // portfolio guard: sell all if 4% off the equity peak
  cooldownSteps: 8, // wait 8 steps after an exit before re-entering
  noEntryLastSteps: 12, // no new entries in the last 12 steps (3h)
  totalSteps: 288, // the window is 288 fifteen-minute steps
};

const STEP_MS = 15 * 60_000;
const UNIT = 10n ** 12n; // pBTC per BTC, and 1e-12 units per whole unit
const FEE_KEEP_NUM = 9970n; // a fill keeps 99.7% after the 0.3% fee
const FEE_KEEP_DEN = 10000n;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

/** Integer percent math on BigInts: value * (100 - pct) / 100, floored. */
function downPct(value: bigint, pct: number): bigint {
  return (value * BigInt(100 - pct)) / 100n;
}

/** Integer percent math on BigInts: value * (100 + pct) / 100, floored. */
function upPct(value: bigint, pct: number): bigint {
  return (value * BigInt(100 + pct)) / 100n;
}

type Side = 'buy' | 'sell';

interface PendingOrder {
  side: Side;
  t: number;
  amount: bigint; // buy: pBTC to spend; sell: quantity in 1e-12 units
}

/** Everything the bot remembers about one asset. */
class AssetBook {
  readonly closes: bigint[] = [];
  heldQty = 0n;
  entryPrice = 0n; // fill price of the first buy (0 when flat)
  peakPrice = 0n; // highest close since entry (0 when flat)
  entryStep = -1; // step index of the entry decision (-1 when flat)
  scaledIn = false;
  cooldownUntil = -1; // step index before which no re-entry
  pending: PendingOrder | null = null;

  get held(): boolean {
    return this.heldQty > 0n;
  }

  /** Return over the last n closes, as a float; null without the history. */
  retOver(n: number): number | null {
    if (this.closes.length <= n) return null;
    const now = Number(this.closes[this.closes.length - 1]);
    const then = Number(this.closes[this.closes.length - 1 - n]);
    return now / then - 1;
  }

  /** True when this close beats every close of the previous n steps. */
  freshHigh(n: number): boolean {
    if (this.closes.length <= n) return false;
    const close = this.closes[this.closes.length - 1];
    let m = 0n;
    for (let i = this.closes.length - 1 - n; i < this.closes.length - 1; i++) {
      if (this.closes[i] > m) m = this.closes[i];
    }
    return close > m;
  }

  markClose(close: bigint): void {
    this.closes.push(close);
    if (this.held && close > this.peakPrice) this.peakPrice = close;
  }
}

/** The whole ledger as the bot sees it: its BTC balance, its books, and the
 *  equity peak it guards. The bot only ever learns what the lines tell it:
 *  fills are inferred from the next candle's open, exactly as the replay
 *  settles them. */
class LedgerBot {
  private readonly books = new Map<Asset, AssetBook>(
    ASSETS.map((a) => [a, new AssetBook()]),
  );
  private btc = UNIT; // 1 BTC in pBTC
  private equityPeak = UNIT;
  private stepIndex = -1;
  private lastT = -1;

  /** Total holdings E: BTC balance plus every position at its latest close. */
  private holdings(): bigint {
    let e = this.btc;
    for (const book of this.books.values()) {
      if (book.held && book.closes.length > 0) {
        e += (book.heldQty * book.closes[book.closes.length - 1]) / UNIT;
      }
    }
    return e;
  }

  /** Settle the order decided on this asset's previous line, if it filled. */
  private settle(book: AssetBook, t: number, open: bigint): void {
    const order = book.pending;
    if (order === null) return;
    book.pending = null;
    // It filled at this candle's open only when this is the very next
    // step; a later line means the asset had no candle at the next step
    // and the order was rejected, so nothing changed.
    if (t !== order.t + STEP_MS) return;
    if (order.side === 'buy') {
      const qty = ((order.amount * FEE_KEEP_NUM) / FEE_KEEP_DEN) * UNIT / open;
      if (qty === 0n) return; // rejected at the fill: takes no BTC
      this.btc -= order.amount;
      const wasFlat = !book.held;
      book.heldQty += qty;
      if (wasFlat) {
        // A fresh entry: record where it started. A fill while already
        // holding is a scale-in, so the original entry stands.
        book.entryPrice = open;
        book.peakPrice = open;
        book.entryStep = this.stepIndex;
        book.scaledIn = false;
      }
    } else {
      const gross = (order.amount * open) / UNIT;
      this.btc += (gross * FEE_KEEP_NUM) / FEE_KEEP_DEN;
      book.heldQty -= order.amount;
      if (!book.held) {
        book.entryPrice = 0n;
        book.peakPrice = 0n;
        book.entryStep = -1;
        book.scaledIn = false;
      }
    }
  }

  /** Place a sell of the whole position and start the re-entry cooldown. */
  private sellAll(asset: Asset, book: AssetBook, t: number): object {
    book.pending = { side: 'sell', t, amount: book.heldQty };
    book.cooldownUntil = this.stepIndex + P.cooldownSteps;
    return { action: 'sell', pct: 100 };
  }

  /** Place a buy of pct% of total holdings. */
  private buy(asset: Asset, book: AssetBook, t: number, pct: number): object {
    const spend = (this.holdings() * BigInt(pct)) / 100n;
    book.pending = { side: 'buy', t, amount: spend };
    return { action: 'buy', pct };
  }

  /** The decision for one candle line. */
  decide(asset: Asset, t: number, open: bigint, close: bigint): object {
    const book = this.books.get(asset)!;
    if (t !== this.lastT) {
      this.lastT = t;
      this.stepIndex += 1;
    }
    this.settle(book, t, open);
    book.markClose(close);

    const equity = this.holdings();
    if (equity > this.equityPeak) this.equityPeak = equity;

    // Portfolio drawdown guard: de-risk everything, one asset at a time
    // as each asset's line arrives in this step.
    if (equity < downPct(this.equityPeak, P.portDdPct)) {
      if (book.held && book.pending === null) return this.sellAll(asset, book, t);
      return { action: 'hold' };
    }

    if (book.held && book.pending === null) {
      // Exits: trailing stop, hard stop, or the trend itself breaking.
      const rLong = book.retOver(P.longLb);
      if (
        close < downPct(book.peakPrice, P.trailPct) ||
        close < downPct(book.entryPrice, P.hardStopPct) ||
        (rLong !== null && rLong < P.exitLong)
      ) {
        return this.sellAll(asset, book, t);
      }
      // Scale in once: the trade is working and the trend is still up.
      if (
        !book.scaledIn &&
        book.entryStep >= 0 &&
        this.stepIndex - book.entryStep >= P.addAfterSteps &&
        close > upPct(book.entryPrice, P.addProfitPct)
      ) {
        const rMid = book.retOver(P.midLb);
        if (rMid !== null && rMid > 0) {
          book.scaledIn = true;
          return this.buy(asset, book, t, P.addBuyPct);
        }
      }
      return { action: 'hold' };
    }

    // Entry: a fresh 6-hour high, with 2-hour and 6-hour momentum behind
    // it, and at least one other asset trending up too — a broad move,
    // not a lone bounce. Small first buy; the scale-in adds only into
    // strength.
    if (book.pending === null && this.stepIndex >= book.cooldownUntil) {
      if (
        this.stepIndex >= P.longLb &&
        this.stepIndex <= P.totalSteps - P.noEntryLastSteps &&
        book.freshHigh(P.longLb)
      ) {
        const rMid = book.retOver(P.midLb);
        const rLong = book.retOver(P.longLb);
        if (
          rMid !== null &&
          rMid > P.entryMid &&
          rLong !== null &&
          rLong > P.entryLong
        ) {
          let breadth = 0;
          for (const other of ASSETS) {
            const r = this.books.get(other)!.retOver(P.longLb);
            if (r !== null && r > 0) breadth += 1;
          }
          if (breadth >= 2) {
            const heldCount = [...this.books.values()].filter((b) => b.held).length;
            if (heldCount < P.maxAssets) return this.buy(asset, book, t, P.firstBuyPct);
          }
        }
      }
    }

    return { action: 'hold' };
  }
}

const bot = new LedgerBot();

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
      out = bot.decide(
        c.asset as Asset,
        c.t as number,
        BigInt(c.open),
        BigInt(c.close),
      );
    }
  } catch {
    out = { action: 'hold' };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
});
