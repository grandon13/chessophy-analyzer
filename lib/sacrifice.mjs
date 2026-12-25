// Sacrifices and the Brilliant rule (HANDOFF.md, "Review grades 0.19"). Everything here is read from the
// board; the engine only supplies three scores. Fitted on the chess.com Game Reviews of the owner's friend
// (last six months: 39 Brilliants, 35 found, 35 of 40 marks right). Checked move by move against the
// research version (tests/brilliant.test.mjs).
import {Chess, moveObject} from './game.mjs';
const V = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 100}, M = {...V, k: 0};
const other = c => c === 'w' ? 'b' : 'w';
// Pieces from h8 to a1 (the order decides ties).
const pieces = board => board.board().flatMap(row => [...row].reverse()).filter(Boolean);
const balance = (board, side) => pieces(board).reduce((s, p) => s + (p.color === side ? 1 : -1) * M[p.type], 0);
// The exchange on a square, played out: least valuable capturer first, legal moves only (pins and checks count).
function swap(board, square) {
  const caps = board.moves({verbose: true}).filter(m => m.to === square && m.captured && !m.flags.includes('e'));
  if (!caps.length) return null;
  // A pawn that recaptures on the last rank promotes (to a queen).
  caps.sort((a, b) => V[a.piece] - V[b.piece] || (V[b.promotion] || 0) - (V[a.promotion] || 0));
  const m = caps[0]; board.move(m); const back = swap(board, square); board.undo();
  return V[m.captured] + (m.promotion ? V[m.promotion] - 1 : 0) - Math.max(0, back ?? 0);
}
// Pieces of `side` (not pawns or the king) on which the side to move wins material.
function hanging(board, side) {
  const out = [];
  for (const p of pieces(board)) {
    if (p.color !== side || p.type === 'p' || p.type === 'k' || !board.isAttacked(p.square, other(side))) continue;
    const won = swap(board, p.square); if (won !== null && won >= 1) out.push({piece: p.type, square: p.square, won});
  }
  return out;
}
const takenBy = m => (m.captured ? V[m.captured] : 0) + (m.promotion === 'q' ? 8 : 0);
// The pieces a move offers: those the opponent can win for more than the move itself took; at least one
// of them must cost 2 points or more.
export function sacrifice(fen, uci) {
  const board = new Chess(fen), move = board.move(moveObject(uci)); if (!move) return null;
  const taken = takenBy(move), offered = hanging(board, move.color).filter(p => p.won - taken >= 1)
    .map(p => ({...p, net: p.won - taken, moved: p.square === move.to}));
  return offered.some(p => p.won >= 2) ? offered.sort((a, b) => b.moved - a.moved || b.net - a.net) : null;
}
// Captures played out to the end, for the side to move; 100 or more when it mates on the way.
function captures(board, depth = 8, a = -999, b = 999) {
  if (!depth) return 0;
  let best = 0; a = Math.max(a, 0); if (a >= b) return 0;
  const moves = board.moves({verbose: true}).filter(m => m.captured && (!m.promotion || m.promotion === 'q')).sort((x, y) => 10 * (V[y.captured] - V[x.captured]) + V[x.piece] - V[y.piece]);
  for (const m of moves) {
    const v = V[m.captured]; board.move(m);
    const x = v + (board.isCheckmate() ? 100 : -captures(board, depth - 1, v - b, v - a)); board.undo();
    if (x > best) { best = x; a = Math.max(a, best); if (best >= b) return best; }
  }
  return best;
}
// The opponent accepts in the way that is best for them: the material the mover ends with (from before the
// move), and whether every way of accepting allows mate in one.
function accepted(board, square, taken) {
  const ways = [];
  for (const c of board.moves({verbose: true}).filter(m => m.to === square && m.captured && (!m.promotion || m.promotion === 'q'))) {
    board.move(c);
    const mate = board.moves({verbose: true}).some(m => m.san.endsWith('#'));
    ways.push({mate, left: taken - V[c.captured] + captures(board)}); board.undo();
  }
  if (!ways.length) return null;
  const pick = ways.sort((x, y) => x.mate - y.mate || x.left - y.left)[0];
  return {left: pick.left, mates: ways.every(w => w.mate)};
}
// Is the piece badly placed at a glance (attacked by something cheaper, or by more pieces than defend it)?
// Pins are ignored and pieces lined up behind each other all count.
function attackers(board, square, side) {
  const b = new Chess(board.fen()), out = [];
  for (;;) { const a = b.attackers(square, side); if (!a.length) return out; for (const s of a) { out.push(s); b.remove(s); } }
}
function loose(board, p) {
  const them = other(p.color), direct = board.attackers(p.square, them); if (!direct.length) return false;
  const low = Math.min(...direct.map(s => V[board.get(s).type])), v = V[p.type]; if (low < v) return true;
  const defenders = board.attackers(p.square, p.color).map(s => board.get(s).type);
  if (attackers(board, p.square, them).length <= defenders.length) return false;
  if (v < low && defenders.some(t => V[t] < low)) return false;
  return !defenders.includes('p');
}
const looseOf = (board, side) => pieces(board).filter(p => p.color === side && !'pk'.includes(p.type) && loose(board, p)).map(p => p.square);
// The largest enemy piece another piece of ours attacks only because this one moved (10: a check).
function discovered(before, after, side, to) {
  let best = 0;
  for (const p of pieces(after)) if (p.color !== side) {
    const by = after.attackers(p.square, side).filter(s => s !== to);
    if (p.type === 'k') { if (by.length) best = Math.max(best, 10); }
    else { const was = before.attackers(p.square, side); if (by.some(s => !was.includes(s))) best = Math.max(best, V[p.type]); }
  }
  return best;
}
// Why a move is not Brilliant, or null when it is. Scores are centipawns for the mover (mates near 10000),
// loss and gain are win-chance points: loss against the best move, gain over the best other move.
// own: the mover's previous move {before, uci}; earlier: the position four half-moves ago.
export function notBrilliant({before, uci, value, loss, gain, own = null, earlier = null}) {
  if (value < -60) return 'worse';
  if (loss > 3) return 'not good enough';
  const board = new Chess(before), side = board.turn(); if (board.isCheck()) return 'in check';
  const offered = sacrifice(before, uci); if (!offered) return 'nothing offered';
  const after = new Chess(before), move = after.move(moveObject(uci)), moved = offered[0].moved;
  const taken = move.captured ? V[move.captured] : 0;
  if (move.captured === 'p' && move.to[1] === (side === 'w' ? '2' : '7')) return 'stops a pawn from queening';
  // The offered piece was already lost: attacked, with no safe square.
  const chief = moved ? offered[0] : offered.reduce((a, b) => b.won > a.won ? b : a), from = moved ? move.from : chief.square;
  const passed = new Chess(before.replace(/ [wb] /, ` ${other(side)} `).replace(/ ([a-h][36]) /, ' - '), {skipValidation: true});
  if (hanging(passed, side).some(p => p.square === from)) {
    const safe = board.moves({square: from, verbose: true}).some(m => {
      board.move(m); const w = swap(board, m.to); board.undo(); return w === null || w - (m.captured ? V[m.captured] : 0) < 1;
    });
    if (!safe) return 'lost anyway';
  }
  const loose0 = looseOf(board, side), loose1 = looseOf(after, side);
  if (loose1.length < loose0.length) return 'saves a piece';
  const ahead = balance(board, side);
  const results = offered.map(p => ({p, r: accepted(after, p.square, taken)})).filter(x => x.r);
  if (!results.length) return 'nothing offered';
  const {r} = moved ? results[0] : results.reduce((a, b) => b.r.left < a.r.left ? b : a), mates = r.mates || r.left > 50;
  if (moved) {
    if (ahead > 3) return 'already ahead';
    if (!mates && r.left > -1) {
      if (discovered(board, after, side, move.to) >= 9) return 'attacks the queen behind it';
      if (r.left > 1 || !(gain >= 3)) return 'wins it back';
    }
    // The piece won material with its last move and the mover is still ahead after losing it.
    if (own && r.left < 0 && own.uci.slice(2, 4) === move.from) {
      const won = new Chess(own.before).get(own.uci.slice(2, 4));
      if (won && V[won.type] >= 3 && earlier && ahead - balance(new Chess(earlier), side) + r.left > 0) return 'already paid for itself';
    }
    return null;
  }
  if (after.isCheck() || loose0.includes(move.from)) return 'saves a piece';
  if (ahead > 4) return 'already ahead';
  if (Math.min(...after.attackers(chief.square, other(side)).map(s => V[after.get(s).type])) === 100) return 'only the king can take';
  return mates || r.left <= -1 ? null : 'wins it back';
}
