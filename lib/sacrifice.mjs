// Sacrifices: after a move, a knight, bishop, rook or queen of the mover that the opponent can win.
// The exchange on its square is played out (least valuable capturer first, legal moves only, so pins
// and checks count), and the material the move itself captured is subtracted. Checked on 49 chess.com
// Brilliant moves: every one leaves such a piece.
import {Chess, moveObject} from './game.mjs';
const V = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 100};
function swap(board, square) {
  const caps = board.moves({verbose: true}).filter(m => m.to === square && m.captured);
  if (!caps.length) return null;
  // Least valuable capturer first; a pawn that recaptures on the last rank promotes (to a queen).
  caps.sort((a, b) => V[a.piece] - V[b.piece] || (V[b.promotion] || 0) - (V[a.promotion] || 0));
  const m = caps[0]; board.move(m); const back = swap(board, square); board.undo();
  return V[m.captured] + (m.promotion ? V[m.promotion] - 1 : 0) - Math.max(0, back ?? 0);
}
export function sacrifice(fen, uci) {
  const board = new Chess(fen), move = board.move(moveObject(uci)); if (!move) return null;
  const taken = (move.captured ? V[move.captured] : 0) + (move.promotion ? V[move.promotion] - 1 : 0), offered = [];
  for (const row of board.board()) for (const p of row) {
    if (!p || p.color !== move.color || p.type === 'k' || V[p.type] < 3) continue;
    const won = swap(board, p.square);
    if (won === null || won - taken < 2) continue;
    // Was this piece already en prise before the move (the opponent to move)? Then the move left it there.
    let already = false;
    if (p.square !== move.to) { const b = new Chess(fen.replace(/ [wb] /, ` ${move.color === 'w' ? 'b' : 'w'} `).replace(/ [a-h][36] /, ' - ')); try { const w = swap(b, p.square); already = w !== null && w >= 2; } catch {} }
    offered.push({piece: p.type, square: p.square, net: won - taken, moved: p.square === move.to, already});
  }
  return offered.length ? offered.sort((a, b) => b.net - a.net) : null;
}
// Is the piece on this square en prise in this position (for the side to move to win)?
export function enPrise(fen, square) {
  try { const board = new Chess(fen), w = swap(board, square); return w !== null && w >= 2; } catch { return false; }
}
// Material (pawns, from the mover's side) after the move, the opponent taking `square` with its least
// valuable piece, and the mover's best capture right after (judged by exchange on that square): the
// balance a sacrifice leaves when the opponent accepts it. null if the piece cannot be taken.
export function afterAccept(fen, uci, square) {
  try {
    const board = new Chess(fen), move = board.move(moveObject(uci));
    let t = (move.captured ? V[move.captured] : 0) + (move.promotion ? V[move.promotion] - 1 : 0);
    const caps = board.moves({verbose: true}).filter(m => m.to === square && m.captured);
    if (!caps.length) return null;
    caps.sort((a, b) => V[a.piece] - V[b.piece]);
    board.move(caps[0]); t -= V[caps[0].captured];
    let best = 0;
    for (const m of board.moves({verbose: true}).filter(m => m.captured)) {
      board.move(m); const back = swap(board, m.to); board.undo();
      best = Math.max(best, V[m.captured] + (m.promotion ? V[m.promotion] - 1 : 0) - Math.max(0, back ?? 0));
    }
    return t + best;
  } catch { return null; }
}
