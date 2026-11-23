// Burst sniper v2: mature-book momentum + capped burst book.
//
// Two books, both pure functions of the batches fed in: no clock, no randomness,
// no I/O, no environment. Prices come from the bonding curve's virtual reserves
// (vq / vt); exits are valued the same way the replay values a sell (curve fees
// in, tx fee out).
//
// MATURE book — a coin that already has size and keeps climbing:
//   entry: real SOL >= 20, price +10..40% vs 50 slots ago, >= 3 buys in the
//          last 30 slots. Stake 0.20 SOL. TP +20%, hard stop -25%, max hold 300.
// BURST book — a fresh launch with a crowd forming:
//   entry: 5 distinct buyers + at least one >= 1 SOL buy within 60 slots of
//          creation. Stake 0.01 SOL. TP +15%, trailing stop 7% once armed at
//          +7%, hard stop -25%, max hold 300. Capped at 25 distinct mints.
// One shot per mint: once a mint has been entered (either book) it is never
// entered again, so churn cannot eat the edge in fees.

import {
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  matureStakeLamports: number;
  matureMinRealSolLamports: number;
  matureLookbackSlots: number;
  matureRunupMinBps: number;
  matureRunupMaxBps: number;
  matureBuyWindowSlots: number;
  matureMinBuys: number;
  matureTpBps: number;
  matureSlBps: number;
  matureMaxHoldSlots: number;
  burstStakeLamports: number;
  burstWindowSlots: number;
  burstMinBuyers: number;
  burstMinBigBuyLamports: number;
  burstMaxMints: number;
  burstTpBps: number;
  burstTrailArmBps: number;
  burstTrailBps: number;
  burstSlBps: number;
  burstMaxHoldSlots: number;
  minBuyLamports: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  matureStakeLamports: 200_000_000, // 0.20 SOL
  matureMinRealSolLamports: 20_000_000_000, // 20 SOL
  matureLookbackSlots: 50,
  matureRunupMinBps: 1_000, // +10%
  matureRunupMaxBps: 4_000, // +40%
  matureBuyWindowSlots: 30,
  matureMinBuys: 3,
  matureTpBps: 2_000, // +20%
  matureSlBps: 2_500, // -25%
  matureMaxHoldSlots: 300,
  burstStakeLamports: 10_000_000, // 0.01 SOL
  burstWindowSlots: 60,
  burstMinBuyers: 5,
  burstMinBigBuyLamports: 1_000_000_000, // 1 SOL
  burstMaxMints: 25,
  burstTpBps: 1_500, // +15%
  burstTrailArmBps: 700, // arm trailing at +7%
  burstTrailBps: 700, // exit on a 7% fall from the best value
  burstSlBps: 2_500, // -25%
  burstMaxHoldSlots: 300,
  minBuyLamports: 10_000_000, // 0.01 SOL (guardrail round-trip floor)
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
};

type Book = 'mature' | 'burst';

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Sample {
  slot: number;
  vq: bigint;
  vt: bigint;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  /** Price samples (one per slot that traded, plus the create slot). */
  samples: Sample[];
  /** Recent trades, pruned to the last 90 slots. */
  ticks: Tick[];
  complete: boolean;
  /** Entered once (either book): never re-entered. */
  entered: boolean;
}

interface Held {
  book: Book;
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
}

const FEE_BPS = 125n; // protocol 95 + creator 30 bps fallback on a sell

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const fee = (q * FEE_BPS + BPS - 1n) / BPS;
  return q - fee;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell already in flight. */
  const selling = new Set<Pubkey>();
  /** Book each buy order was sent under, by mint (cleared on its fill). */
  const buyBook = new Map<Pubkey, Book>();
  let burstEntries = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          samples: [
            {
              slot: e.slot,
              vq: BigInt(e.virtual_quote_reserves),
              vt: BigInt(e.virtual_token_reserves),
            },
          ],
          ticks: [],
          complete: false,
          entered: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        c.ticks.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
        });
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
        }
      }
    }
  }

  /** Drop ticks older than `keepSlots` behind `slot`; samples are kept whole. */
  function prune(c: Coin, slot: number, keepSlots: number): void {
    const from = slot - keepSlots;
    let drop = 0;
    while (drop < c.ticks.length && c.ticks[drop]!.slot <= from) drop++;
    if (drop > 0) c.ticks.splice(0, drop);
  }

  /** Latest sample at or before `slot`, or null when the coin is too young. */
  function sampleAtOrBefore(c: Coin, slot: number): Sample | null {
    let out: Sample | null = null;
    for (let i = c.samples.length - 1; i >= 0; i--) {
      const s = c.samples[i]!;
      if (s.slot <= slot) {
        out = s;
        break;
      }
    }
    return out;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'buy') return true;
    }
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === 'sell') return true;
    }
    return false;
  }

  /** Price now over price `lookback` slots ago, in bps (10000 = flat). */
  function runupBps(
    c: Coin,
    nowVq: bigint,
    nowVt: bigint,
    slot: number,
  ): number | null {
    const old = sampleAtOrBefore(c, slot - P.matureLookbackSlots);
    if (old === null || old.vq === 0n || old.vt === 0n || nowVt === 0n) return null;
    // (nowVq / nowVt) / (old.vq / old.vt) * 10000
    const num = nowVq * old.vt * BPS;
    const den = nowVt * old.vq;
    if (den === 0n) return null;
    return Number(num / den);
  }

  function buysInWindow(c: Coin, slot: number, windowSlots: number): number {
    const from = slot - windowSlots;
    let n = 0;
    for (const t of c.ticks) {
      if (t.slot > from && t.isBuy) n++;
    }
    return n;
  }

  /** Distinct non-creator buyers + biggest single buy inside the burst window. */
  function burstTape(
    c: Coin,
    slot: number,
  ): { buyers: number; bigBuy: boolean } {
    const buyers = new Set<Pubkey>();
    let bigBuy = false;
    const until = c.createSlot + P.burstWindowSlots;
    for (const t of c.ticks) {
      if (t.slot > until) break;
      if (!t.isBuy || t.user === c.creator) continue;
      buyers.add(t.user);
      if (t.sol >= BigInt(P.burstMinBigBuyLamports)) bigBuy = true;
    }
    return { buyers: buyers.size, bigBuy };
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      const slot = state.slot;
      const tx = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Record a price sample for every coin that traded in this batch.
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') traded.add(e.mint);
      }
      for (const mint of traded) {
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        const last = c.samples[c.samples.length - 1]!;
        if (last.slot === slot) {
          last.vq = curve.virtual_quote_reserves;
          last.vt = curve.virtual_token_reserves;
        } else {
          c.samples.push({
            slot,
            vq: curve.virtual_quote_reserves,
            vt: curve.virtual_token_reserves,
          });
        }
        prune(c, slot, 90);
      }

      // Fills: open / refresh held positions, drop harness-closed ones.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          held.set(f.mint, {
            book: buyBook.get(f.mint) ?? 'mature',
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
          });
          buyBook.delete(f.mint);
        }
        if (f.side === 'buy' && f.status !== 'filled') {
          // Rejected / failed buy: the mint may be tried again while it
          // still qualifies, and a failed burst entry frees its cap slot.
          const c = coins.get(f.mint);
          if (c !== undefined) c.entered = false;
          if (buyBook.get(f.mint) === 'burst') burstEntries -= 1;
          buyBook.delete(f.mint);
        }
        if (f.side === 'sell' && f.status === 'filled') {
          held.delete(f.mint);
          selling.delete(f.mint);
        }
      }
      for (const mint of [...selling]) {
        if (!hasPendingSell(state, mint)) selling.delete(mint);
      }
      for (const mint of [...held.keys()]) {
        if (
          !state.positions.has(mint) &&
          !selling.has(mint) &&
          !hasPendingBuy(state, mint)
        ) {
          held.delete(mint);
        }
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
        });
      }
      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return {
          vq: cv.virtual_quote_reserves,
          vt: cv.virtual_token_reserves,
        };
      };

      // ---- Exits first. ----
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        let h = held.get(mint);
        if (h === undefined) {
          // Position arrived without a tracked buy fill (e.g. resumed): treat
          // it as a mature hold opened now; the stop still protects it.
          h = { book: 'mature', openedSlot: slot, txPaid: tx, best: 0n };
          held.set(mint, h);
        }
        const res = reservesOf(mint);
        if (res === null) continue;
        const value = sellValue(pos.token_amount, res.vq, res.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.best) h.best = value;
        let exit = false;
        if (basis > 0n) {
          const tpBps =
            h.book === 'mature' ? P.matureTpBps : P.burstTpBps;
          const slBps =
            h.book === 'mature' ? P.matureSlBps : P.burstSlBps;
          if (value * BPS >= basis * (BPS + BigInt(tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(slBps))) exit = true;
          if (h.book === 'burst') {
            const armed =
              h.best * BPS >= basis * (BPS + BigInt(P.burstTrailArmBps));
            if (
              armed &&
              value * BPS <= h.best * (BPS - BigInt(P.burstTrailBps))
            ) {
              exit = true;
            }
          }
        }
        const maxHold =
          h.book === 'mature' ? P.matureMaxHoldSlots : P.burstMaxHoldSlots;
        if (slot - h.openedSlot >= maxHold) exit = true;
        if (!exit) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        selling.add(mint);
      }

      // ---- Entries. ----
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.entered || c.complete) continue;
        if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint)) {
          continue;
        }
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - c.createSlot;

        // MATURE: size + momentum + recent buying.
        let book: Book | null = null;
        let stake = 0n;
        const rq = curve.real_quote_reserves;
        if (
          open < state.hello.caps.max_open_positions &&
          rq >= BigInt(P.matureMinRealSolLamports)
        ) {
          const runup = runupBps(
            c,
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            slot,
          );
          if (
            runup !== null &&
            runup >= 10_000 + P.matureRunupMinBps &&
            runup <= 10_000 + P.matureRunupMaxBps &&
            buysInWindow(c, slot, P.matureBuyWindowSlots) >= P.matureMinBuys
          ) {
            book = 'mature';
            stake = BigInt(P.matureStakeLamports);
          }
        }

        // BURST: fresh launch, crowd forming, one big buyer in the tape.
        if (
          book === null &&
          open < state.hello.caps.max_open_positions &&
          burstEntries < P.burstMaxMints &&
          age <= P.burstWindowSlots
        ) {
          const tape = burstTape(c, slot);
          if (tape.buyers >= P.burstMinBuyers && tape.bigBuy) {
            book = 'burst';
            stake = BigInt(P.burstStakeLamports);
          }
        }

        if (book === null) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < BigInt(P.minBuyLamports)) continue;
        if (free < amount + tx * 2n) continue;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: amount,
          max_slippage_bps: P.buySlippageBps,
        });
        buyBook.set(c.mint, book);
        free -= amount + tx;
        open += 1;
        c.entered = true;
        if (book === 'burst') burstEntries += 1;
      }
      return orders;
    },
  };
}
