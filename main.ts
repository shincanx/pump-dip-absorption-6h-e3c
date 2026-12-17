// Dip-absorption pyramid bot for the pump.fun 6H paper sprint.
//
// Idea: a coin that has pulled back 20-45% from its 30-slot high while money is
// still net flowing IN hard (at least 1.84 SOL and 72% of the real reserve over
// 25 slots) is being absorbed, not abandoned. Buy that dip cap-sized, then
// pyramid: overlap a fresh buy every batch at the 1%-of-reserve size cap until
// the position is worth 70% of equity — but only while the position holds its
// liquidation value, so size is earned by winners and losers stay small.
// Exits are judged on liquidation value
// (what selling the whole position into the curve would actually return after
// fees), never on spot price: a hard stop, a trailing stop armed only after a
// real gain, a fade exit when recent flow turns hard negative, and a time stop.
// Tiny 0.011 SOL probes on fresh coins satisfy the 20-mint round-trip guardrail
// without touching the main book, and a cash reserve is always kept so a sell
// exit can always pay its transaction fee.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Strategy parameters (SOL units where noted). One place, so variants are a
// one-line change each and the shipped values are auditable at a glance.
const P = {
  rqMin: 8, // real quote reserve window for a main entry, SOL
  rqMax: 75,
  ageMin: 50, // coin age window, slots since CreateEvent
  ageMax: 3000,
  dipMin: 0.2, // price this far below the 30-slot high ...
  dipMax: 0.45, // ... but no further (deeper is a collapse, not a dip)
  highWindow: 30, // slots for the reference high
  inflowWindow: 25, // slots for the absorption (net inflow) window
  inflowMinSol: 1.84, // net inflow at least this many SOL ...
  inflowMinFrac: 0.72, // ... and at least this fraction of the real reserve
  targetFrac: 0.7, // pyramid until position value reaches this share of equity
  maxMain: 1, // concurrent main positions
  stopFrac: 0.203, // liquidation-value stop below cost
  trailArm: 0.5, // trailing stop arms after this gain over cost
  trailFrac: 0.245, // then exits this far below the peak liquidation ratio
  fadeWindow: 150, // slots for the fade (net outflow) window
  fadeOutSol: 2, // net outflow beyond this many SOL exits
  timeStop: 1500, // slots from first main buy to forced exit
  probeSol: 0.011, // guardrail probe size, SOL (round trip needs >= 0.01)
  probeTarget: 24, // distinct probe mints (guardrail asks 20; buffer for fails)
  probeRqMin: 1.2, // probe only where the 1% cap admits the probe size
  cashReserveSol: 0.05, // cash always kept back for sell-exit tx fees
  buySlipBps: 10000,
  sellSlipBps: 10000,
  reentryCooldown: 100000, // slots before the same mint may be a main again
  pyrMinRatio: 0.99, // pyramid adds only while liquidation ratio is at/above this (size is earned)
  probeConcurrent: 2, // guardrail probes open at once
};

interface Track {
  created: number | null;
  hist: { slot: number; price: number }[];
  flows: { slot: number; amt: number }[]; // signed SOL, buys positive
}

interface Meta {
  kind: 'main' | 'probe';
  entrySlot: number;
  peakRatio: number;
  exiting: boolean;
  exitSlot: number;
}

const tracks = new Map<string, Track>();
const metas = new Map<string, Meta>();
const probed = new Set<string>();
const lastExitSlot = new Map<string, number>();
let probeCount = 0;

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { created: null, hist: [], flows: [] };
    tracks.set(mint, t);
  }
  return t;
}

/** What selling `tokens` into this curve returns now, SOL, after ~1.25% fees. */
function liquidationSol(state: any, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0;
  const vq = Number(c.virtual_quote_reserves) / SOL;
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  const realCap = Number(c.real_quote_reserves) / SOL;
  return Math.min(gross, realCap) * 0.9875;
}

function equitySol(state: any): number {
  let eq = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) eq += liquidationSol(state, mint, h.token_amount);
  return eq;
}

function netFlow(t: Track, slot: number, window: number): number {
  let s = 0;
  for (let i = t.flows.length - 1; i >= 0; i--) {
    if (t.flows[i].slot < slot - window) break;
    s += t.flows[i].amt;
  }
  return s;
}

function highPrice(t: Track, slot: number, window: number): number {
  let hi = 0;
  for (let i = t.hist.length - 1; i >= 0; i--) {
    if (t.hist[i].slot < slot - window) break;
    if (t.hist[i].price > hi) hi = t.hist[i].price;
  }
  return hi;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched: string[] = [];

    // Fold this batch's events into per-coin price/flow history.
    for (const e of batch.events) {
      const t = track(e.mint);
      if (e.event === 'CreateEvent') {
        t.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        if (vt > 0) t.hist.push({ slot: e.slot, price: vq / vt });
        const amt = Number(e.sol_amount) / SOL;
        t.flows.push({ slot: e.slot, amt: e.is_buy ? amt : -amt });
        if (t.hist.length > 4000) t.hist = t.hist.filter((h) => h.slot >= slot - 4000);
        if (t.flows.length > 4000) t.flows = t.flows.filter((f) => f.slot >= slot - 4000);
      }
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    const pendingBuy = new Map<string, number>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuy.set(p.order.mint, (pendingBuy.get(p.order.mint) ?? 0) + Number(p.order.quote_lamports) / SOL);
      } else pendingSell.add(p.order.mint);
    }
    let freeSol = Number(state.freeCashLamports()) / SOL;
    const reserve = Math.max(P.cashReserveSol, (state.positions.size + 1) * (Number(tx) / SOL) * 4);
    const equity = equitySol(state);
    const room = () => orders.length < state.hello.caps.max_orders_per_batch;

    // A sell that failed on chain leaves the position held: re-arm the exit.
    for (const [mint, meta] of metas) {
      if (meta.exiting && state.positions.has(mint) && !pendingSell.has(mint) && slot - meta.exitSlot >= 5) {
        meta.exiting = false;
      }
    }

    // ---- exits and probe sells first: freeing slots/cash beats new buys ----
    for (const [mint, h] of state.positions) {
      const meta = metas.get(mint);
      if (!meta || meta.exiting || pendingSell.has(mint) || !room()) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let exit = false;
      if (meta.kind === 'probe') {
        exit = slot >= meta.entrySlot + 3;
      } else {
        const cost = Number(h.cost_lamports) / SOL;
        const liq = liquidationSol(state, mint, h.token_amount);
        const ratio = cost > 0 ? liq / cost : 1;
        if (ratio > meta.peakRatio) meta.peakRatio = ratio;
        const t = tracks.get(mint);
        const fade = t ? netFlow(t, slot, P.fadeWindow) : 0;
        const trailHit = meta.peakRatio >= 1 + P.trailArm && ratio <= meta.peakRatio * (1 - P.trailFrac);
        exit =
          ratio <= 1 - P.stopFrac ||
          trailHit ||
          (fade < -P.fadeOutSol && slot - meta.entrySlot >= 30) ||
          slot - meta.entrySlot >= P.timeStop;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: P.sellSlipBps });
        meta.exiting = true;
        meta.exitSlot = slot;
        lastExitSlot.set(mint, slot);
        freeSol -= Number(tx) / SOL;
      }
    }
    // Forget metas whose position is gone and nothing is in flight.
    for (const mint of [...metas.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) metas.delete(mint);
    }

    // ---- pyramid: overlap a cap-sized buy every batch into each main ----
    for (const [mint, meta] of metas) {
      if (meta.kind !== 'main' || meta.exiting || !room()) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = state.positions.get(mint);
      const liq = h ? liquidationSol(state, mint, h.token_amount) : 0;
      // Classic pyramid: size is earned. A loser stays cap-sized; only a
      // position holding its value gets overlapped toward the 70% target.
      const cost = h ? Number(h.cost_lamports) / SOL : 0;
      if (!h || cost <= 0 || liq / cost < P.pyrMinRatio) continue;
      const inFlight = pendingBuy.get(mint) ?? 0;
      const target = P.targetFrac * equity;
      const built = liq + inFlight;
      if (built >= target) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(cap, target - built, freeSol - reserve);
      if (amount < 0.005) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: P.buySlipBps,
      });
      freeSol -= amount + Number(tx) / SOL;
    }

    // ---- new main entries: dip + absorption on coins touched this batch ----
    let mainCount = 0;
    for (const m of metas.values()) if (m.kind === 'main' && !m.exiting) mainCount++;
    if (mainCount < P.maxMain && room()) {
      let best: { mint: string; score: number } | null = null;
      for (const mint of touched) {
        if (metas.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const lastExit = lastExitSlot.get(mint);
        if (lastExit !== undefined && slot - lastExit < P.reentryCooldown) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (!curve || curve.complete || !t || t.created === null) continue;
        const age = slot - t.created;
        if (age < P.ageMin || age > P.ageMax) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < P.rqMin || rq > P.rqMax) continue;
        const vt = Number(curve.virtual_token_reserves);
        if (vt <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / vt;
        const hi = highPrice(t, slot, P.highWindow);
        if (hi <= 0) continue;
        const dip = 1 - price / hi;
        if (dip < P.dipMin || dip > P.dipMax) continue;
        const inflow = netFlow(t, slot, P.inflowWindow);
        if (inflow < P.inflowMinSol || inflow < P.inflowMinFrac * rq) continue;
        const score = inflow / rq + dip;
        if (!best || score > best.score) best = { mint, score };
      }
      if (best && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        const cap = Number(state.maxBuyLamports(best.mint)) / SOL;
        const amount = Math.min(cap, P.targetFrac * equity, freeSol - reserve);
        if (amount >= 0.005) {
          orders.push({
            side: 'buy',
            mint: best.mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: P.buySlipBps,
          });
          metas.set(best.mint, { kind: 'main', entrySlot: slot, peakRatio: 1, exiting: false, exitSlot: 0 });
          freeSol -= amount + Number(tx) / SOL;
        }
      }
    }

    // ---- guardrail probes: one tiny round trip at a time on fresh coins ----
    let probeActive = 0;
    for (const m of metas.values()) if (m.kind === 'probe') probeActive++;
    if (
      probeActive < P.probeConcurrent &&
      probeCount < P.probeTarget &&
      room() &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length <
        state.hello.caps.max_open_positions
    ) {
      for (const mint of touched) {
        if (probed.has(mint) || metas.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        const t = tracks.get(mint);
        if (!curve || curve.complete || !t || t.created === null) continue;
        if (slot - t.created > P.ageMax) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < P.probeRqMin) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        if (cap < P.probeSol) continue;
        if (freeSol - reserve < P.probeSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(P.probeSol * SOL)),
          max_slippage_bps: P.buySlipBps,
        });
        metas.set(mint, { kind: 'probe', entrySlot: slot, peakRatio: 1, exiting: false, exitSlot: 0 });
        probed.add(mint);
        probeCount++;
        probeActive++;
        freeSol -= P.probeSol + Number(tx) / SOL;
        if (probeActive >= P.probeConcurrent || probeCount >= P.probeTarget || !room()) break;
      }
    }

    return orders;
  },
});
