// Research only (mode=probe): every move of one player's public Chess.com games that offers material, with
// the engine's opinion at every depth. Prints gzip+base64 PROBE1 lines; saves no artifact, so nothing reaches the pack.
// node probe.mjs --user <name> --shard i/n [--procs 4] [--depth 20] [--file games.json]
import fs from 'node:fs';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {gzipSync, gunzipSync} from 'node:zlib';
import {importPGNs, Chess, moveObject} from './lib/game.mjs';
const args = {}; for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];
const V = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 100}, DEPTH = Number(args.depth || 20), user = String(args.user || '').toLowerCase();
if (!/^[a-z0-9_-]{2,40}$/.test(user)) throw Error('--user required');
const [si, sn] = String(args.shard || '0/1').split('/').map(Number);
// Same exchange count as lib/sacrifice.mjs, but offers worth 1 point or more are kept.
function swap(board, square) {
  const caps = board.moves({verbose: true}).filter(m => m.to === square && m.captured);
  if (!caps.length) return null;
  caps.sort((a, b) => V[a.piece] - V[b.piece] || (V[b.promotion] || 0) - (V[a.promotion] || 0));
  const m = caps[0]; board.move(m); const back = swap(board, square); board.undo();
  return V[m.captured] + (m.promotion ? V[m.promotion] - 1 : 0) - Math.max(0, back ?? 0);
}
export function offers(m) {
  const after = new Chess(m.after), them = m.color === 'w' ? 'b' : 'w', out = [];
  const was = new Chess(m.before).get(m.uci.slice(2, 4)), promo = m.uci[4];
  const taken = (was ? V[was.type] : m.uci[0] !== m.uci[2] && after.get(m.uci.slice(2, 4))?.type === 'p' ? 1 : 0) + (promo ? V[promo] - 1 : 0);
  for (const row of after.board()) for (const p of row) {
    if (!p || p.color !== m.color || p.type === 'k' || V[p.type] < 3 || !after.isAttacked(p.square, them)) continue;
    const won = swap(after, p.square); if (won === null || won - taken < 1) continue;
    let already = 0;
    if (p.square !== m.uci.slice(2, 4)) { try { const b = new Chess(m.before.replace(/ [wb] /, ` ${them} `).replace(/ [a-h][36] /, ' - ')); already = swap(b, p.square) || 0; } catch { already = -1; } }
    out.push([p.type, p.square, won - taken, p.square === m.uci.slice(2, 4) ? 1 : 0, already]);
  }
  return out.length ? out.sort((a, b) => b[2] - a[2]) : null;
}
class Engine {
  constructor() {
    const file = process.env.STOCKFISH; this.p = file.endsWith('.js') ? spawn(process.execPath, [file]) : spawn(file); this.buf = ''; this.wait = null;
    this.p.stdout.on('data', d => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const l = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); this.wait?.(l); } });
  }
  send(s) { this.p.stdin.write(s + '\n'); }
  until(re, on) { return new Promise(ok => { this.wait = l => { on?.(l); if (re.test(l)) { this.wait = null; ok(l); } }; }); }
  async start() { let r = this.until(/^uciok/); this.send('uci'); await r; this.send('setoption name Threads value 1'); this.send('setoption name Hash value 128'); r = this.until(/^readyok/); this.send('isready'); await r; }
  // Lines of every completed depth from 6: {depth: [[move, 'c'|'m', value], ...]}, and the last main lines.
  async go(fen, depth, multi, fresh = true) {
    if (fresh) { const r = this.until(/^readyok/); this.send('ucinewgame'); this.send('isready'); await r; }
    const by = {}, pv = [];
    this.send('setoption name MultiPV value ' + multi); this.send('position fen ' + fen);
    const r = this.until(/^bestmove/, l => {
      const m = / depth (\d+) .*?(?:multipv (\d+) )?score (cp|mate) (-?\d+) (?!lowerbound|upperbound).*? pv (.+)$/.exec(l); if (!m || !l.startsWith('info')) return;
      const k = Number(m[2] || 1) - 1, d = Number(m[1]); (by[d] ||= [])[k] = [m[5].split(' ')[0], m[3][0], Number(m[4])]; pv[k] = m[5].split(' ').slice(0, 10).join(' ');
    });
    this.send(`go depth ${depth} movetime 20000`); await r;
    return {by, pv};
  }
}
const score = x => !x ? 0 : x[1] === 'm' ? (x[2] > 0 ? 10000 : -10000) : x[2];
const trim = by => Object.fromEntries(Object.entries(by).filter(([d]) => d >= 6));
async function json(url) { for (let t = 0; ; t++) { try { const r = await fetch(url, {headers: {'User-Agent': 'chessophy-review-analyzer'}}); if (r.ok) return await r.json(); throw Error(r.status); } catch (e) { if (t > 4) throw e; await new Promise(r => setTimeout(r, 3000 * (t + 1))); } } }
// --plies list.txt (gzip+base64 of [[game id, [plies]], ...]): only those moves, looked at closely: the position
// before (4 lines) and after at --deep, the position before the opponent's last move, and every way to accept.
const wanted = args.plies ? new Map(JSON.parse(gunzipSync(Buffer.from(fs.readFileSync(args.plies, 'utf8').trim(), 'base64'))).map(([a, b]) => [String(a), b])) : null, DEEP = Number(args.deep || 22);
let games = [];
if (args.file) games = JSON.parse(fs.readFileSync(args.file, 'utf8'));
else for (const url of (await json(`https://api.chess.com/pub/player/${user}/games/archives`)).archives) for (const g of (await json(url)).games) if (g.rules === 'chess' && g.pgn) games.push([String(g.url).split('/').pop(), g.pgn]);
if (wanted) games = games.filter(g => wanted.has(g[0]));
const all = games.length; games = games.filter((_, i) => i % sn === si);
const work = []; let unread = 0;
for (const [id, pgn] of games) {
  let g; try { g = (await importPGNs(pgn, user)).games[0]; } catch {} if (!g?.playerColor) { unread++; continue; }
  g.moves.forEach((m, i) => { if (m.color !== g.playerColor) return; if (wanted && !wanted.get(id).includes(i)) return; const o = offers(m); if (o) work.push([id, i, o, m, g.moves[i - 1]]); });
}
console.log(`PROBE games ${games.length}/${all}, unreadable ${unread}, offers ${work.length}`);
let next = 0, done = 0, batch = [];
const flush = () => { if (batch.length) { console.log('PROBE1 ' + gzipSync(JSON.stringify(batch), {level: 9}).toString('base64')); batch = []; } };
await Promise.all(Array.from({length: Number(args.procs || os.cpus().length)}, async () => {
  const e = new Engine(); await e.start();
  while (next < work.length) {
    const [id, i, o, m, prev] = work[next++], row = {id, i, o};
    const over = new Chess(m.after).isGameOver();
    if (wanted) {
      const full = r => ({by: trim(r.by), pv: r.pv});
      row.B = full(await e.go(m.before, DEEP, 4)); row.A = full(await e.go(m.after, DEEP, 3)); if (prev) row.P = full(await e.go(prev.before, 18, 2));
      const c = new Chess(m.after), sq = new Set(o.map(x => x[1])); row.T = {};
      for (const mv of c.moves({verbose: true}).filter(x => sq.has(x.to) && x.captured && (!x.promotion || x.promotion === 'q')).slice(0, 6)) {
        c.move(mv); if (!c.isGameOver()) { const r = await e.go(c.fen(), 18, 2); row.T[mv.from + mv.to] = {l: r.by[Math.max(...Object.keys(r.by))], pv: r.pv}; } else row.T[mv.from + mv.to] = {over: 1}; c.undo();
      }
      batch.push(row); if (batch.length >= 25) flush(); done++; if (done % 100 === 0) console.log(`PROBE at ${done}/${work.length}`); continue;
    }
    if (!over) { const q = await e.go(m.after, 10, 1); row.q = -score(q.by[Math.max(...Object.keys(q.by))]?.[0]); }
    if (over) row.over = 1;
    else if (row.q > -300) { const a = await e.go(m.before, DEPTH, 3), b = await e.go(m.after, DEPTH, 2); row.b = trim(a.by); row.bp = a.pv; row.a = trim(b.by); row.ap = b.pv; }
    batch.push(row); if (batch.length >= 60) flush(); done++;
    if (done % 500 === 0) console.log(`PROBE at ${done}/${work.length}`);
  }
  e.send('quit');
}));
flush(); console.log(`PROBE done ${done}/${work.length}`); process.exit(0);
