import fs from 'node:fs';
import {loadGames} from './grade.mjs';
const games = await loadGames(), rows = [];
for (const {game, cc} of games) for (let i = 0; i < game.moves.length; i++) {
  const r = game.results[i], m = game.moves[i];
  rows.push({g: game.id, i, san: m.san, color: m.color, before: m.before, after: m.after, uci: m.uci, cc: cc[i].label, ccEval: cc[i].eval, ccBest: cc[i].ccBest || null,
    book: game.book.includes(i), r: r && {best: r.best.score, bestMove: r.best.pv?.[0], bestPV: r.best.pv, played: r.played.score, playedPV: r.played.pv, loss: r.loss, lines: r.lines.map(l => ({s: l.score, m: l.pv?.[0]})), tb: r.tablebase || null, forced: r.forced}});
}
fs.writeFileSync(new URL('./dump.json', import.meta.url), JSON.stringify(rows));
console.log(rows.length, rows.filter(x => !x.r).length, 'missing');
