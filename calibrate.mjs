// Level calibration for Chessophy Review.
// Reads Lichess database PGN on stdin (rated games with [%eval] comments),
// keeps 5+0 games, computes Review accuracy for each player with the same
// formula as the app, and prints mean accuracy by rating band. It also
// compares Stockfish-based and ChessDB-based accuracy on stored records, so
// ChessDB accuracy can be put on the scale of the calibration games.
import fs from 'node:fs';
import readline from 'node:readline';
import {summary, moveAccuracy, clamp} from './lib/scoring.mjs';

const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1]] : null).filter(Boolean));
const WANT = Number(args.games || 12000), TC = args.tc || '300+0';

const score = text => text.startsWith('#') ? {type: 'mate', value: Number(text.slice(1)) || 0} : {type: 'cp', value: Math.round(Number(text) * 100)};
const flip = (s, sign) => ({type: s.type, value: s.value * sign});
function accuracyOf(evals, plies) {
  // evals[k] = white-relative score after ply k; position before ply 0 is a normal opening (+0.20).
  const moves = [], results = [];
  for (let i = 0; i < plies; i++) {
    const sign = i % 2 ? -1 : 1, before = i ? evals[i - 1] : {type: 'cp', value: 20}, after = evals[i];
    const best = flip(before, sign), played = flip(after, sign);
    moves.push({color: i % 2 ? 'b' : 'w'});
    const e = s => s.type === 'mate' ? (s.value > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * Math.max(-1000, Math.min(1000, s.value))));
    results.push({best: {score: best, pv: ['x']}, played: {score: played, pv: ['x']}, loss: Math.max(0, e(best) - e(played)), forced: false});
  }
  // Same aggregation as summary() in lib/scoring.mjs (volatility-weighted mean + harmonic mean).
  const e = sc => sc.type === 'mate' ? (sc.value > 0 ? 100 : 0) : 100 / (1 + Math.exp(-0.00368208 * clamp(sc.value, -1000, 1000)));
  const values = results.map((r, i) => i % 2 ? 100 - e(r.played.score) : e(r.played.score));
  const windowSize = clamp(Math.floor(results.length / 10), 2, 8), windows = [], timeline = [e(results[0].best.score), ...values];
  for (let k = 0; k < Math.min(windowSize, timeline.length) - 2; k++) windows.push(timeline.slice(0, windowSize));
  for (let k = 0; k + windowSize <= timeline.length; k++) windows.push(timeline.slice(k, k + windowSize));
  const dev = v => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length); };
  const out = {};
  for (const c of [0, 1]) {
    const w = results.map((r, i) => ({r, i})).filter(x => x.i % 2 === c).map(({r, i}) => ({a: moveAccuracy(r.loss), w: windows[i] ? clamp(dev(windows[i]), 0.5, 12) : 0.5}));
    const wm = w.reduce((s, x) => s + x.a * x.w, 0) / w.reduce((s, x) => s + x.w, 0), hm = w.some(x => x.a === 0) ? 0 : w.length / w.reduce((s, x) => s + 1 / x.a, 0);
    out[c ? 'b' : 'w'] = (wm + hm) / 2;
  }
  return out;
}

const rows = [];
let headers = {}, text = '', seen = 0;
function finish() {
  seen++;
  const h = headers; headers = {}; const body = text; text = '';
  if (h.TimeControl !== TC || !h.WhiteElo || !h.BlackElo || !body.includes('[%eval')) return;
  if (!/^(Normal|Time forfeit)$/.test(h.Termination || '')) return;
  const moveCount = (body.replace(/\{[^}]*\}/g, '').match(/\b\d+\.(?!\.)/g) || []).length;
  const evals = [...body.matchAll(/\[%eval ([^\]\s]+)\]/g)].map(m => score(m[1]));
  const sans = body.replace(/\{[^}]*\}/g, '').replace(/\d+\.(\.\.)?/g, ' ').trim().split(/\s+/).filter(t => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
  let plies = sans.length;
  if (evals.length === plies - 1 && sans.at(-1).includes('#')) evals.push({type: 'mate', value: plies % 2 ? 1 : -1}); // white-relative mate
  if (plies < 20 || evals.length !== plies || moveCount < 10) return;
  const a = accuracyOf(evals, plies);
  if (Number.isFinite(a.w)) rows.push({rating: Number(h.WhiteElo), accuracy: a.w});
  if (Number.isFinite(a.b)) rows.push({rating: Number(h.BlackElo), accuracy: a.b});
}

const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
for await (const line of rl) {
  if (line.startsWith('[')) { if (text) finish(); const m = line.match(/^\[(\w+) "(.*)"\]$/); if (m) headers[m[1]] = m[2]; }
  else if (line.trim()) text += ' ' + line;
  if (rows.length >= WANT * 2) break;
}
if (text && rows.length < WANT * 2) finish();
rl.close();

// Mean accuracy by 100-point rating band.
const bands = [];
for (let r = 600; r <= 2800; r += 100) {
  const xs = rows.filter(x => x.rating >= r - 50 && x.rating < r + 50).map(x => x.accuracy);
  if (xs.length < 40) continue;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length, sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
  bands.push({rating: r, mean: +mean.toFixed(2), sd: +sd.toFixed(2), n: xs.length});
}
console.log(`games read ${seen}, player-games used ${rows.length}`);
console.log('BANDS ' + JSON.stringify({source: 'Lichess rated ' + TC + ' games with server analysis', playerGames: rows.length, bands}));

// ChessDB vs Stockfish accuracy on the stored records (engineScores).
if (args.records) {
  const pairs = [];
  for (const dir of fs.readdirSync(args.records)) {
    const file = `${args.records}/${dir}/record.json`; if (!fs.existsSync(file)) continue;
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    const engine = {...rec, id: rec.id + ':engine', results: rec.results.map(r => r?.engineScores ? {...r, best: {...r.best, score: r.engineScores.best}, played: {...r.played, score: r.engineScores.played}, loss: r.engineScores.loss} : r)};
    const a = summary(rec).stats, b = summary(engine).stats;
    for (const c of ['w', 'b']) if (Number.isFinite(a[c].accuracy) && Number.isFinite(b[c].accuracy)) pairs.push({chessdb: +a[c].accuracy.toFixed(2), stockfish: +b[c].accuracy.toFixed(2)});
  }
  const n = pairs.length, mx = pairs.reduce((s, p) => s + p.chessdb, 0) / n, my = pairs.reduce((s, p) => s + p.stockfish, 0) / n;
  const slope = pairs.reduce((s, p) => s + (p.chessdb - mx) * (p.stockfish - my), 0) / pairs.reduce((s, p) => s + (p.chessdb - mx) ** 2, 0);
  console.log('PAIRS ' + JSON.stringify(pairs));
  console.log('MAP ' + JSON.stringify({n, meanShift: +(my - mx).toFixed(2), slope: +slope.toFixed(3), intercept: +(my - slope * mx).toFixed(2)}));
}
