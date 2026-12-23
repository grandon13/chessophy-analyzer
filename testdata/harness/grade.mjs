// Grades the chess.com-reviewed games from the frozen ChessDB snapshot with the analyzer's own code
// and reports agreement with chess.com's labels. Usage: node testdata/harness/grade.mjs [--moves]
import fs from 'node:fs';
import {Chess} from 'chess.js';
import {useSource, chessdbResult} from '../../lib/chessdb.mjs';
import {useSource as useTB} from '../../lib/lichess-tb.mjs';
import {classifyMove, brilliantSacrifice} from '../../lib/classification.mjs';
import {expected, slowerMate} from '../../lib/score-model.mjs';
import {bookPlies} from '../../lib/book.mjs';
import {createRepertoire} from '../../lib/repertoire.mjs';
const here = p => new URL(p, import.meta.url);
const snap = JSON.parse(fs.readFileSync(here('./chessdb-snapshot.json'), 'utf8')).positions;
const masters = JSON.parse(fs.readFileSync(here('./masters-snapshot.json'), 'utf8'));
const key = fen => fen.split(' ').slice(0, 4).join(' ');
useSource((action, fen) => {
  const e = snap[key(fen)];
  if (action === 'queryall') return e ? {status: 'ok', moves: e.moves} : {status: 'unknown'};
  if (action === 'querypv') return e?.pv ? {status: 'ok', pv: e.pv} : {status: 'unknown'};
  return {status: 'ok'};
});
useTB(() => null);
const repertoire = createRepertoire(JSON.parse(fs.readFileSync(here('../../data/practice-cards.json'), 'utf8')), 'test');
export async function loadGames() {
  const dir = here('../chesscom/'), games = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
    const d = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')); if (!d.moves) continue;
    const c = new Chess(), moves = [];
    for (const [ply, m] of d.moves.entries()) { const before = c.fen(), x = c.move(m.move.replace(/^\d+\.+/, '')); moves.push({ply, uci: x.from + x.to + (x.promotion || ''), san: x.san, color: x.color, before, after: c.fen()}); }
    const game = {id: f.replace('.json', ''), initialFen: new Chess().fen(), moves, playerColor: d.game.white === 'grandon13' ? 'w' : 'b', results: []};
    for (let i = 0; i < moves.length; i++) game.results[i] = await chessdbResult(game, i, {repertoire});
    game.book = bookPlies(game, k => masters[key(k)]);
    games.push({game, cc: d.moves});
  }
  return games;
}
const norm = l => l === 'Forced' ? 'Best' : l;
if (import.meta.url === `file://${process.argv[1]}`) {
  const games = await loadGames(), show = process.argv.includes('--moves');
  const conf = {}, per = [];
  let agree = 0, total = 0;
  for (const {game, cc} of games) {
    let a = 0, n = 0;
    for (let i = 0; i < game.moves.length; i++) {
      const r = game.results[i]; if (!r) { if (show) console.log(game.id, i, 'NO RESULT'); continue; }
      const ours = norm(classifyMove(game, i, r).label), theirs = norm(cc[i].label);
      n++; if (ours === theirs) a++;
      (conf[theirs] ??= {})[ours] = (conf[theirs][ours] || 0) + 1;
      if (show && ours !== theirs) console.log(game.id.padEnd(28), String(Math.floor(i / 2) + 1) + (i % 2 ? '...' : '.') + game.moves[i].san, 'cc', theirs, cc[i].eval, '| ours', ours, 'loss', r.loss?.toFixed(1));
    }
    agree += a; total += n; per.push(`${game.id}: ${a}/${n}`);
  }
  // Rules that must always hold.
  const broken = [];
  for (const {game} of games) for (let i = 0; i < game.moves.length; i++) {
    const r = game.results[i], c = classifyMove(game, i, r), m = game.moves[i], b = r.best.score, p = r.played.score;
    const top = r.best.pv?.[0] === m.uci || (b.type === p.type && b.value === p.value);
    if (c.label === 'Best' && !top) broken.push(`${game.id} ${i} Best but not the top move`);
    if (p.type === 'mate' && p.value < 0 && !(b.type === 'mate' && b.value < 0) && expected(b) >= 10 && ['Best', 'Excellent', 'Good', 'Book', 'Great', 'Brilliant'].includes(c.label)) broken.push(`${game.id} ${i} allows mate but ${c.label}`);
    if (slowerMate(b, p) && !(p.type === 'mate' && p.value > 0 && b.value > 1) && !top && !['Miss', 'Mistake', 'Blunder'].includes(c.label)) broken.push(`${game.id} ${i} missed short mate but ${c.label}`);
    if (classifyMove(game, i, r).label !== c.label) broken.push(`${game.id} ${i} not deterministic`);
  }
  console.log('RULE CHECKS', broken.length ? 'FAILED\n' + broken.join('\n') : 'all passed');
  console.log(per.join('\n'));
  console.log(`TOTAL ${agree}/${total} = ${(100 * agree / total).toFixed(1)}%`);
  for (const [k, v] of Object.entries(conf)) console.log(k.padEnd(11), Object.entries(v).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x}:${n}`).join(' '));
}
// The 49 chess.com Brilliant moves of a friend's account (positions only; ChessDB scores frozen in the files).
export function brilliantCheck() {
  const cal = v => Math.abs(v) >= 20000 ? Math.sign(v) * 1000 : Math.round(v * (1 + Math.min(Math.abs(v), 1000) / 2500));
  const sc = v => Math.abs(v) >= 29000 ? {type: 'mate', value: Math.sign(v)} : {type: 'cp', value: cal(v)};
  const read = f => JSON.parse(fs.readFileSync(here('../chesscom/' + f), 'utf8')).positions, by = new Map();
  for (const p of read('brilliant-galoubilla.json')) (by.get(p.opponent) || by.set(p.opponent, []).get(p.opponent)).push({before: p.fenBefore, uci: p.uci, best: p.chessdb.bestCp, played: p.chessdb.playedCp});
  for (const p of read('brilliant-galoubilla-queen.json')) for (const v of p.beforeVariants) (by.get(p.opponent) || by.set(p.opponent, []).get(p.opponent)).push({before: v.fenBefore, uci: p.uci, best: v.bestCp, played: v.playedCp});
  const missed = [];
  for (const [name, vs] of by) if (!vs.some(v => brilliantSacrifice({before: v.before, uci: v.uci, playedValue: expected(sc(v.played)), delta: Math.max(0, expected(sc(v.best)) - expected(sc(v.played)))}))) missed.push(name);
  return {total: by.size, found: by.size - missed.length, missed};
}
if (import.meta.url === `file://${process.argv[1]}`) { const b = brilliantCheck(); console.log(`BRILLIANT ${b.found}/${b.total} chess.com Brilliant moves recognized; not: ${b.missed.join(', ')}`); }
