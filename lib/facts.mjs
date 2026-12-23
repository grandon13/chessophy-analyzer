// Engine facts: what Stockfish says about a position, computed once and kept (artifact position-facts), so
// that Taket!cs rules can change without the engine running again. One search per position, side to move,
// MultiPV FACTS_PV: the best moves with their scores (centipawns, mate as +-20000 minus the distance).
// A rule that the best moves cannot settle asks one more search restricted to a set of moves; that answer
// is kept in the fact too (fact.e), so it is never asked twice.
import {Chess} from 'chess.js';
export const FACTS_VERSION = 1, FACTS_NODES = Number(process.env.FACTS_NODES || 500000), FACTS_PV = 3;
export const cp = s => s.type === 'mate' ? (s.value > 0 ? 20000 - s.value : -20000 - s.value) : s.value;
// Same position, whatever the move counters.
export const factKey = fen => fen.split(' ').slice(0, 4).join(' ');
const code = m => m.from + m.to + (m.promotion || '');
const game = fen => ({initialFen: fen, moves: []});

// {t: [[uci, score], ...] best first, n: nodes, v: FACTS_VERSION}, or null when the game is over there.
export async function factOf(sf, fen) {
  const b = new Chess(fen); if (b.isGameOver()) return null;
  const r = await sf.search(game(fen), 0, {nodes: FACTS_NODES, multiPV: FACTS_PV});
  return {v: FACTS_VERSION, n: FACTS_NODES, t: r.lines.map(l => [l.pv[0], cp(l.score)])};
}
// The best score among `moves` (one restricted search, kept in fact.e).
async function bestAmong(sf, fen, fact, name, moves) {
  fact.e = fact.e || {};
  if (!(name in fact.e)) fact.e[name] = moves.length ? cp((await sf.search(game(fen), 0, {nodes: FACTS_NODES, rootMoves: moves})).lines[0].score) : null;
  return fact.e[name];
}

// Level 1, en prise (owner's rule, 22 Dec 2026; the same rule as lib/verify.mjs): with something to take,
// the best answer must be GAP or more better than every other move (v = that gap, capped at 9999); with
// nothing free, no capture may be CALM or more better than the best other move (v = 0). null: rejected.
export const GAP = 150, CALM = 100;
export async function priseOf(sf, card, fact) {
  const b = new Chess(card.f); if (b.isGameOver() || !fact) return null;
  const legal = b.moves({verbose: true}), top = fact.t, last = top.at(-1)[1];
  if (card.x.length) {
    const answers = new Set(card.m || []), rest = legal.map(code).filter(u => !answers.has(u));
    if (!answers.has(top[0][0])) return null; // another move is at least as good
    const other = top.find(([u]) => !answers.has(u));
    let r;
    if (other) r = other[1];
    else if (!rest.length) return GAP;
    else if (top[0][1] - last >= GAP) return Math.min(9999, top[0][1] - last); // every other move is below the last shown
    else r = await bestAmong(sf, card.f, fact, 'rest:' + [...answers].sort().join(','), rest);
    const gap = top[0][1] - r;
    return gap >= GAP ? Math.min(9999, gap) : null;
  }
  // A trap (card.y: pieces that look free): taking any of them must be GAP or more worse than the best move.
  if (card.y) {
    const lure = new Set(legal.filter(m => m.captured && card.y.includes(m.to)).map(code));
    if (!lure.size || lure.has(top[0][0])) return null;
    const bait = top.find(([u]) => lure.has(u));
    let r;
    if (bait) r = bait[1];
    else if (top[0][1] - last >= GAP) return Math.min(9999, top[0][1] - last);
    else r = await bestAmong(sf, card.f, fact, 'lure:' + [...lure].sort().join(','), [...lure]);
    const gap = top[0][1] - r;
    return gap >= GAP ? Math.min(9999, gap) : null;
  }
  const caps = new Set(legal.filter(m => m.captured).map(code)), quiet = legal.filter(m => !m.captured).map(code);
  if (!caps.size || !quiet.length || !caps.has(top[0][0])) return 0; // a quiet move is best: no capture is better
  const q = top.find(([u]) => !caps.has(u));
  if (q) return top[0][1] - q[1] < CALM ? 0 : null;
  if (top[0][1] - last >= CALM) return null;
  return top[0][1] - await bestAmong(sf, card.f, fact, 'quiet', quiet) < CALM ? 0 : null;
}
