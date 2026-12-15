// Freezes ChessDB's raw answers for every position of the chess.com-reviewed games and the
// Brilliant set, so grading rules can be tested against chess.com without ChessDB's drift.
// Usage: node testdata/harness/snapshot.mjs   (adds missing positions; never rewrites known ones)
import fs from 'node:fs';
import {Chess} from 'chess.js';
const DIR = new URL('../chesscom/', import.meta.url), OUT = new URL('./chessdb-snapshot.json', import.meta.url);
const snap = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {taken: new Date().toISOString().slice(0, 10), positions: {}};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let last = 0;
async function call(action, fen) {
  const wait = 260 - (Date.now() - last); if (wait > 0) await sleep(wait); last = Date.now();
  for (let a = 0; a < 4; a++) { try { const r = await fetch(`https://chessdb.cn/cdb.php?action=${action}&json=1&board=${encodeURIComponent(fen)}`); if (r.ok) return await r.json(); } catch {} await sleep(1500 * (a + 1)); }
  return {status: 'error'};
}
export const key = fen => fen.split(' ').slice(0, 4).join(' ');
const fens = new Set();
for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.json'))) {
  const d = JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8'));
  if (d.moves) { const c = new Chess(); for (const m of d.moves) { fens.add(c.fen()); c.move(m.move.replace(/^\d+\.+/, '')); fens.add(c.fen()); } }
  for (const p of d.positions || []) { fens.add(p.fenAfter); if (p.fenBefore) fens.add(p.fenBefore); for (const v of p.beforeVariants || []) fens.add(v.fenBefore); }
}
const todo = [...fens].filter(f => { const b = new Chess(f); return !b.isGameOver() && !snap.positions[key(f)]?.moves?.length; });
console.log(fens.size, 'positions,', todo.length, 'to fetch');
for (let round = 0; round < 30 && todo.length; round++) {
  for (let i = todo.length - 1; i >= 0; i--) {
    const fen = todo[i], d = await call('queryall', fen);
    if (d.status === 'ok' && d.moves?.length) {
      const pv = await call('querypv', fen);
      snap.positions[key(fen)] = {moves: d.moves.map(m => ({uci: m.uci, san: m.san, score: m.score, rank: m.rank, note: m.note})), pv: pv.status === 'ok' ? pv.pv : null};
      todo.splice(i, 1);
    } else await call('queue', fen);
  }
  fs.writeFileSync(OUT, JSON.stringify(snap));
  console.log('round', round, 'remaining', todo.length);
  if (todo.length) await sleep(30000);
}
