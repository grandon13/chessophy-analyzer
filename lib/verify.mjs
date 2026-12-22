// Engine check of Taket!cs Level 1 (en prise) positions, as Lichess checks its puzzles: a position is kept
// only when the answer is clearly the only good move. Two searches from the position, side to move:
//   with something to take: the best of the answers (the captures of the top free piece) against the best
//   of every other move; kept when the answer is GAP or more better (v = that gap, centipawns, max 9999);
//   nothing free: the best capture against the best other move; kept when no capture is CALM or more
//   better (v = 0). Rejected: null. Owner's rule, 22 Dec 2026.
import {Chess} from 'chess.js';
export const VERIFY_VERSION = 1, VERIFY_NODES = Number(process.env.VERIFY_NODES || 500000), GAP = 150, CALM = 100;
const cp = s => s.type === 'mate' ? (s.value > 0 ? 20000 - s.value : -20000 - s.value) : s.value;
export async function verifyPrise(sf, card) {
  const b = new Chess(card.f);
  if (b.isGameOver()) return null;
  const legal = b.moves({verbose: true}), code = m => m.from + m.to + (m.promotion || '');
  const game = {initialFen: card.f, moves: []};
  const best = async moves => moves.length ? cp((await sf.search(game, 0, {nodes: VERIFY_NODES, rootMoves: moves})).lines[0].score) : null;
  if (card.x.length) {
    const answers = legal.map(code).filter(u => (card.m || []).includes(u)), rest = legal.map(code).filter(u => !(card.m || []).includes(u));
    const a = await best(answers); if (a == null) return null;
    const r = await best(rest);
    const gap = r == null ? GAP : a - r;
    return gap >= GAP ? Math.min(9999, gap) : null;
  }
  const caps = legal.filter(m => m.captured).map(code), quiet = legal.filter(m => !m.captured).map(code);
  const c = await best(caps), q = await best(quiet);
  if (c == null || q == null) return 0;
  return c - q < CALM ? 0 : null;
}
