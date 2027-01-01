// Cloud analysis for Chessophy Review. Runs only when the owner asks for it
// (Review button or a one-off backfill) and writes one record per game into
// a workflow artifact named game-<id>; the Review preview downloads it.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {importPGNs} from './lib/game.mjs';
import {UciEngine, PROFILES} from './lib/uci.mjs';
import {analyzeMove, practiceSet, compareCandidates} from './lib/pipeline.mjs';
import {createRepertoire} from './lib/repertoire.mjs';
import {summary, isUsableResult, formatScore, expected, loss as lossOf, grade as gradeOf} from './lib/scoring.mjs';
import {gameHabits, habitsOf, habitRun, costly, HABITS, HABIT_NAME} from './lib/habits.mjs';
import {exitOf} from './lib/exits.mjs';
import {classifyMove, setBook, CLASSIFICATION_VERSION, lineGap} from './lib/classification.mjs';
import {compareOpening} from './lib/repertoire.mjs';
import {Chess} from 'chess.js';
import {NativeWorker} from './lib/native-worker.mjs';
import {refineRecord, analyzeWithChessDB, attachTablebase, chessdbResult, pieceCount, queue as queueChessDB, CHESSDB_POLICY} from './lib/chessdb.mjs';
import {exactMate} from './lib/lichess-tb.mjs';
import {priseStep} from './lib/taketics.mjs';
import {packEntry, PACK_FORMAT, HABIT_VERSION, DIGEST_VERSION, LINE_VERSION, LINE_FROM, CARDS_VERSION, mistakePlies} from './lib/library.mjs';
import {inflateRawSync, gzipSync, gunzipSync} from 'node:zlib';
import {mastersBook} from './lib/book.mjs';
import {endgamePositions, ENDGAME_FROM, KINDS, TYPES} from './lib/endgames.mjs';
import {stopMoments, emptyWindows, punishDepth} from './lib/stop.mjs';
import {verifyPrise, VERIFY_VERSION} from './lib/verify.mjs';
import {factOf, factKey, priseOf, FACTS_VERSION, GAP} from './lib/facts.mjs';
import {emptyArchive, isArchive, putRecord, getRecord, archiveSize, mergeArchive} from './lib/archive.mjs';

// ChessDB scores replace engine scores wherever ChessDB knows the position.
export async function withChessDB(record) {
  try { const refined = await refineRecord(record, {repertoire: loadRepertoire(), log: console.log}); await attachTablebase(refined, {log: console.log}); markProvisional(refined); await attachBook(refined); return refined; }
  catch (error) { console.log('ChessDB skipped: ' + error.message); return record; }
}

// Opening theory (Book) for both sides, from the masters database; kept as it was if unreachable.
export async function attachBook(record) { const book = await mastersBook(record).catch(() => null); if (book) record.book = book; return record; }

// Engine mate counts are not exact (a short search finds a mate, not the shortest one). Every engine
// result with a mate gets the exact count: ChessDB above 7 pieces, the Lichess tablebase at 7 or fewer.
export async function exactMates(record, {repertoire = loadRepertoire(), log = () => {}} = {}) {
  let chessdb = 0, tablebase = 0;
  for (let i = 0; i < record.moves.length; i++) {
    const r = record.results[i], m = record.moves[i];
    if (!isUsableResult(r) || r.evalSource === 'chessdb' || r.evalSource === 'deep' || r.mateSource) continue;
    if (pieceCount(m.before) <= 7) {
      if (!r.tablebase || r.tablebase.best === 'draw' && r.tablebase.played === 'draw') continue;
      const x = await exactMate(m.before, m.uci, {log});
      if (!x) continue;
      // A move that mates as fast as the best one is the best move.
      const tie = x.played.score.value === x.best.score.value, top = tie ? m.uci : x.best.uci;
      r.best = {...r.best, score: x.best.score, pv: top === r.best.pv[0] ? r.best.pv : top === m.uci ? r.played.pv : [top]};
      r.played = {...r.played, score: x.played.score};
      r.mateSource = 'lichess-tablebase'; tablebase++;
    } else if (r.best.score.type === 'mate' || r.played.score.type === 'mate') {
      const next = await chessdbResult(record, i, {repertoire, previous: r});
      if (!next) continue;
      next.engineScores = r.engineScores || {best: r.best.score, played: r.played.score, loss: r.loss, bestMove: r.best.pv?.[0]};
      record.results[i] = next; chessdb++;
    }
  }
  if (chessdb || tablebase) log(`exact mates: ${chessdb} from ChessDB, ${tablebase} from the tablebase`);
  return chessdb + tablebase;
}

// A result that is not ChessDB's is an engine estimate: kept so the game is complete, marked provisional,
// and replaced by ChessDB when it knows the position (refresh mode).
export function markProvisional(record) {
  for (const r of record.results) if (r && r.evalSource !== 'chessdb' && r.evalSource !== 'deep') r.provisional = true; else if (r) delete r.provisional;
  record.provisional = record.results.filter(r => r?.provisional).length;
  return record;
}

export const OWNER = 'grandon13';
export const SECOND = 'blunderdasein';

// ---------- Deep recheck: the few moves that decide a grade or a training position are searched again
// far deeper (DEEP_NODES per candidate, about depth 30) and that result replaces the quick one (engine or
// ChessDB): the owner's moves near a line (0.40-1.60 pawns or 4-22% worse than the best move, game still
// open) and every Brilliant or Great candidate. record.deep marks a record as done (DEEP_VERSION).
export const DEEP_VERSION = 1, DEEP_NODES = Number(process.env.DEEP_NODES || 20e6);
export function deepPlies(record) {
  const out = [];
  for (const [i, m] of record.moves.entries()) {
    const r = record.results[i];
    if (!isUsableResult(r) || r.evalSource === 'deep' || r.forced) continue;
    const label = classifyMove(record, i, r).label;
    if (['Brilliant', 'Great'].includes(label)) { out.push(i); continue; }
    if (m.color !== record.playerColor || label === 'Book') continue;
    const b = r.best.score, p = r.played.score;
    if (b.type !== 'cp' || p.type !== 'cp' || Math.abs(b.value) >= 500) continue;
    const drop = b.value - p.value;
    if ((drop >= 40 && drop <= 160) || (r.loss >= 4 && r.loss <= 22)) out.push(i);
  }
  return out;
}
export async function deepRecheck(record, {sf, nodes = DEEP_NODES, log = console.log, deadline = Infinity} = {}) {
  const plies = deepPlies(record), changes = [];
  for (const i of plies) {
    if (Date.now() > deadline) return {done: false, changes};
    const r = record.results[i], m = record.moves[i];
    let c;
    for (let attempt = 0; attempt < 2 && !c; attempt++) { try { c = await compareCandidates(sf, record, i, [m.uci], nodes); } catch (e) { log(`deep ply ${i + 1}: ${e.message}`); sf.rootKey = null; } }
    if (!c) continue;
    const best = c.best, played = c.scores.get(m.uci), isTop = best.pv[0] === m.uci;
    const before = {best: r.best.score, played: r.played.score, loss: r.loss, bestMove: r.best.pv?.[0], source: r.evalSource || 'engine'};
    const next = {...r, best: {...r.best, score: best.score, pv: best.pv}, played: {...r.played, score: played.score, pv: played.pv}, loss: lossOf(best.score, played.score), grade: gradeOf(best.score, played.score, isTop), evalSource: 'deep', deep: {nodes, depth: c.compared.lines[0]?.depth, before}};
    delete next.provisional;
    if (m.color === record.playerColor && next.loss >= PRACTICE_THRESHOLD && !next.practice) { try { next.practice = await practiceSet(sf, record, i, PROFILES.cloud); } catch {} }
    const was = classifyMove(record, i, r).label;
    record.results[i] = next;
    const now = classifyMove(record, i, next).label;
    changes.push(i);
    const drop = best.score.type === 'cp' && played.score.type === 'cp' ? `drop ${((best.score.value - played.score.value) / 100).toFixed(2)}, ` : '';
    log(`deep ${Math.floor(i / 2) + 1}${m.color === 'w' ? '.' : '...'}${m.san}: ${was} ${(before.loss ?? 0).toFixed(1)}% -> ${now} ${next.loss.toFixed(1)}% (${drop}d${next.deep.depth})`);
  }
  record.deep = {v: DEEP_VERSION, at: new Date().toISOString(), nodes, plies: plies.length};
  return {done: true, changes};
}
// Moves in a decided position (5.00 or more either way) that lose 2.00 or more, and whether they leave a piece
// to be taken for nothing. For choosing calibration games only.
export function decidedDrops(g) {
  const V = {p: 1, n: 3, b: 3, r: 5, q: 9, k: 100}, h = g.headers || {}, moves = [];
  if (!/chess\.com/i.test(g.platform || h.Site || '') || !g.playerColor || !Array.isArray(g.results) || g.moves.length < 30 || g.moves.length > 90) return null;
  const swap = (b, s) => { const c = b.moves({verbose: true}).filter(m => m.to === s && m.captured); if (!c.length) return 0; c.sort((x, y) => V[x.piece] - V[y.piece]); b.move(c[0]); const k = swap(b, s); b.undo(); return V[c[0].captured] - Math.max(0, k); };
  g.moves.forEach((m, i) => {
    const r = g.results[i]; if (r?.best?.score?.type !== 'cp' || !r.played?.score) return;
    const b = r.best.score.value, p = r.played.score.type === 'mate' ? Math.sign(r.played.score.value) * 3000 : r.played.score.value;
    if (Math.abs(b) < 500 || b - p < 200) return;
    const c = new Chess(m.after), taken = new Chess(m.before).get(m.uci.slice(2, 4)); let hangs = 0;
    for (const row of c.board()) for (const q of row) if (q && q.color === m.color && !'pk'.includes(q.type)) hangs = Math.max(hangs, swap(c, q.square) - (taken ? V[taken.type] : 0));
    moves.push([`${(i >> 1) + 1}${i % 2 ? '...' : '.'}${m.san}`, b < 0 ? 'losing' : 'winning', b / 100, r.played.score.type === 'mate' ? 'M' + r.played.score.value : p / 100, hangs, classifyMove(g, i, r).label]);
  });
  const n = moves.reduce((s, m) => s + (m[4] >= 2 ? (m[1] === 'losing' ? 3 : 2) : 0) + 0.3, 0);
  return moves.length ? {n: +n.toFixed(1), date: h.UTCDate || h.Date, tc: h.TimeControl, white: h.White, black: h.Black, plies: g.moves.length, link: h.Link, moves} : null;
}
export const PRACTICE_THRESHOLD = 5; // Inaccuracy or worse by the owner.
const args = Object.fromEntries(process.argv.slice(3).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1]] : null).filter(Boolean));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function loadRepertoire() {
  const raw = fs.readFileSync(new URL('./data/practice-cards.json', import.meta.url), 'utf8');
  return createRepertoire(JSON.parse(raw), sha(raw));
}

export async function parseOwnerGame(pgn) {
  // The owner's second Chess.com account (SECOND) is analyzed like the main one: on request, in the daily run and in the pack.
  for (const handle of [OWNER, SECOND]) {
    const {games, errors} = await importPGNs(pgn, handle);
    if (!games.length) throw Error('Invalid PGN: ' + (errors[0]?.message || 'no game'));
    if (games[0].playerColor) return games[0];
  }
  throw Error('Only games played by ' + OWNER + ' or ' + SECOND + ' are analyzed.');
}

export function engine() {
  const file = process.env.STOCKFISH || 'stockfish';
  const e = new UciEngine({workerFactory: () => new NativeWorker(file), threads: Number(process.env.THREADS || 2), hash: 256, timeout: 240000, engineBuild: 'native'});
  try { e.provenance = {binarySha256: sha(fs.readFileSync(file))}; } catch { e.provenance = {}; }
  return e;
}

export async function analyzeGame(pgn, {shard = 0, shards = 1, only = null, log = console.log} = {}) {
  const game = await parseOwnerGame(pgn), repertoire = loadRepertoire(), sf = engine(), profile = PROFILES.cloud;
  const results = Array(game.moves.length).fill(null), started = Date.now();
  try {
    const plies = (only || game.moves.map((_, i) => i)).filter((_, k) => k % shards === shard);
    for (const i of plies) {
      let result;
      for (let attempt = 0; ; attempt++) {
        try { result = await analyzeMove(sf, game, i, repertoire, profile, game.playerColor); break; }
        catch (error) {
          log(`ply ${i + 1}: ${error.message} ${JSON.stringify(error.detail || {})} fen ${game.moves[i].before}`);
          sf.rootKey = null; // retry from a clean hash
          if (attempt >= 2) break;
        }
      }
      if (!result) continue;
      result.source = 'cloud';
      if (game.moves[i].color === game.playerColor && result.loss >= PRACTICE_THRESHOLD) result.practice = await practiceSet(sf, game, i, profile);
      results[i] = result;
      log(`ply ${i + 1}/${game.moves.length} ${game.moves[i].san} loss ${result.loss.toFixed(1)}${result.practice ? ' +practice' : ''}`);
    }
  } finally { sf.fail(new DOMException('Analysis finished.', 'AbortError')); }
  return {id: game.id, shard, shards, engine: sf.identity, seconds: Math.round((Date.now() - started) / 1000), results};
}

export function mergeShards(game, parts) {
  const results = Array(game.moves.length).fill(null);
  for (const part of parts) part.results.forEach((r, i) => { if (r) results[i] = r; });
  const record = {...game, results, backupUpdatedAt: ''};
  const s = summary(record);
  record.analysisStatus = s.complete ? 'Analyzed' : 'Analysis error';
  record.cloudAnalysis = {complete: s.complete, engine: [...new Set(parts.map(p => p.engine).filter(Boolean))].join(' + '), profile: 'chessdb-first + ' + PROFILES.cloud.id, shards: parts.length,
    seconds: Math.max(...parts.map(p => p.seconds)), runId: process.env.GITHUB_RUN_ID || null, finishedAt: new Date().toISOString()};
  if (!s.complete) record.cloudAnalysis.missing = results.map((r, i) => isUsableResult(r) ? null : i).filter(i => i !== null);
  return record;
}

// ---- Providers: only the owner's completed public games since a date.
// chess.com sometimes answers 404 or 5xx for a moment (seen on the current month): up to 4 tries.
async function getJSON(url, accept = 'application/json') {
  let r;
  for (const wait of [0, 5000, 15000, 30000]) {
    if (wait) await new Promise(done => setTimeout(done, wait));
    try { r = await fetch(url, {headers: {Accept: accept, 'User-Agent': 'chessophy-review-analyzer'}}); } catch (e) { r = {ok: false, status: e.message}; }
    if (r.ok || r.status === 400 || r.status === 401 || r.status === 403) break;
  }
  if (!r.ok) throw Error(url + ' → ' + r.status);
  return accept.includes('ndjson') ? (await r.text()).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : r.json();
}
// Time classes kept by default: blitz, rapid, classical and daily (Lichess calls it correspondence).
// Bullet is left out.
export const KEEP_SPEEDS = ['blitz', 'rapid', 'classical', 'daily'];
const lichessSpeed = s => s === 'daily' ? 'correspondence' : s, fromLichess = s => s === 'correspondence' ? 'daily' : s;
export async function ownerGamesSince(since, {until = null, speeds = KEEP_SPEEDS} = {}) {
  const from = Date.parse(since + 'T00:00:00Z'), to = until ? Date.parse(until + 'T00:00:00Z') : Infinity, pgns = [];
  // Both Chess.com accounts. The second one failing never stops the main account's daily run.
  for (const user of [OWNER, SECOND]) try {
    const index = await getJSON(`https://api.chess.com/pub/player/${user}/games/archives`);
    for (const archive of index.archives) {
      const [y, m] = archive.split('/').slice(-2).map(Number);
      if (Date.UTC(y, m, 1) <= from || Date.UTC(y, m - 1, 1) >= to) continue; // month outside the range
      const data = await getJSON(archive), before = pgns.length;
      pgns.push(...data.games.filter(g => g.rules === 'chess' && speeds.includes(g.time_class) && g.end_time * 1000 >= from && g.end_time * 1000 < to && g.pgn).map(g => g.pgn));
      if (user === SECOND) console.log(`${SECOND} ${y}-${String(m).padStart(2, '0')}: ${pgns.length - before} games`);
    }
  } catch (e) { if (user === OWNER) throw e; console.log(`${SECOND} not read: ${e.message}`); }
  const range = `since=${from}` + (until ? `&until=${to}` : '');
  const lichess = await getJSON(`https://lichess.org/api/games/user/${OWNER}?${range}&perfType=${speeds.map(lichessSpeed).join(',')}&pgnInJson=true&clocks=true&evals=false&opening=true&ongoing=false`, 'application/x-ndjson');
  pgns.push(...lichess.filter(g => !['created', 'started'].includes(g.status) && speeds.includes(fromLichess(g.speed)) && g.pgn).map(g => g.pgn));
  return pgns;
}

// ---- CLI
const command = process.argv[2];
if (command === 'game') {
  const pgn = args['pgn-file'] ? fs.readFileSync(args['pgn-file'], 'utf8') : Buffer.from(process.env.PGN_B64 || '', 'base64').toString('utf8');
  const only = args.only === undefined ? null : String(args.only).split(',').filter(Boolean).map(Number);
  const part = await analyzeGame(pgn, {shard: Number(args.shard || 0), shards: Number(args.shards || 1), only});
  fs.writeFileSync(args.out || 'part.json', JSON.stringify(part));
  console.log(`shard ${part.shard + 1}/${part.shards} done in ${part.seconds}s`);
} else if (command === 'cdb') {
  // ChessDB first: queue every position, wait for ChessDB, list what Stockfish still has to do.
  const pgn = args['pgn-file'] ? fs.readFileSync(args['pgn-file'], 'utf8') : Buffer.from(process.env.PGN_B64 || '', 'base64').toString('utf8');
  const game = await parseOwnerGame(pgn);
  // The opening book (another site) is read while ChessDB answers; the record then takes it from the cache.
  const book = mastersBook(game).catch(() => null);
  const {results, missing, seconds} = await analyzeWithChessDB(game, {repertoire: loadRepertoire(), waitMs: Number(args['wait-minutes'] || 10) * 60000, log: console.log});
  const part = {id: game.id, shard: 'chessdb', shards: 1, engine: 'ChessDB', seconds, results};
  fs.writeFileSync(args.out || 'part-cdb.json', JSON.stringify(part));
  const shards = Math.min(3, missing.length);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `missing=${missing.join(',')}\nshards=${JSON.stringify([...Array(shards).keys()])}\nshard_count=${shards}\n`);
  console.log(`ChessDB ${results.length - missing.length}/${results.length} in ${seconds}s; Stockfish: ${missing.length ? missing.map(i => i + 1).join(',') : 'none'}`);
  // Nothing left for Stockfish: the record is saved by this job, without a separate save job.
  if (!missing.length && args.record) {
    await book;
    const record = await withChessDB(mergeShards(game, [part]));
    fs.writeFileSync(args.record, JSON.stringify(record));
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `game_id=${game.id}\n`);
    console.log(`game ${game.id.slice(0, 12)} ${record.analysisStatus} · ${record.cloudAnalysis.seconds}s`);
  }
} else if (command === 'merge') {
  const pgn = args['pgn-file'] ? fs.readFileSync(args['pgn-file'], 'utf8') : Buffer.from(process.env.PGN_B64 || '', 'base64').toString('utf8');
  const game = await parseOwnerGame(pgn);
  const parts = fs.readdirSync(args.dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(args.dir + '/' + f, 'utf8')));
  if (parts.some(p => p.id !== game.id)) throw Error('Shard does not belong to this game.');
  const record = await withChessDB(mergeShards(game, parts));
  fs.writeFileSync(args.out || 'record.json', JSON.stringify(record));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `game_id=${game.id}\n`);
  console.log(`game ${game.id.slice(0, 12)} ${record.analysisStatus} · ${record.cloudAnalysis.seconds}s`);
  if (!record.cloudAnalysis.complete) process.exitCode = 1;
} else if (command === 'pending') {
  // Owner games since a date, one line each: <game id> <base64 PGN>. The workflow skips ids that already have a result.
  const day = pgn => (pgn.match(/\[UTCDate "([0-9.]+)"\]/) || pgn.match(/\[Date "([0-9.]+)"\]/) || [])[1] || '';
  const time = pgn => (pgn.match(/\[UTCTime "([0-9:]+)"\]/) || [])[1] || '';
  // Newest games first, so a partial backfill covers the most recent play.
  // --bullet yes: bullet too (Taket!cs; Review's list stays blitz and slower).
  const pgns = (await ownerGamesSince(args.since || '2026-12-01', {until: args.until || null, speeds: args.bullet ? [...KEEP_SPEEDS, 'bullet'] : KEEP_SPEEDS})).sort((a, b) => (day(b) + time(b)).localeCompare(day(a) + time(a))), lines = [];
  for (const pgn of pgns) { try { const g = await parseOwnerGame(pgn); lines.push(g.id + ' ' + Buffer.from(pgn).toString('base64')); } catch (e) { console.error(e.message); } }
  fs.writeFileSync(args.out || 'pending.txt', lines.join('\n') + (lines.length ? '\n' : ''));
  console.log(`${pgns.length} games since ${args.since || '2026-12-01'}${args.until ? ' until ' + args.until : ''} (${args.bullet ? 'bullet, ' : ''}blitz, rapid, classical)`);
}
else if (command === 'batch') {
  // Several games in one job: ChessDB for every game at once (most of the time is waiting for ChessDB),
  // Stockfish one game at a time for what ChessDB could not score. Writes <out>/<id>.json per game.
  const lines = fs.readFileSync(args.list || 'pending.txt', 'utf8').split('\n').filter(Boolean), out = args.out || 'records';
  const width = Number(args.parallel || 8), waitMs = Number(args['wait-minutes'] || 10) * 60000, repertoire = loadRepertoire();
  fs.mkdirSync(out, {recursive: true});
  let next = 0, done = 0, failed = 0, stockfish = Promise.resolve();
  const one = async line => {
    const pgn = Buffer.from(line.slice(line.indexOf(' ') + 1), 'base64').toString('utf8'), game = await parseOwnerGame(pgn);
    const cdb = await analyzeWithChessDB(game, {repertoire, waitMs});
    const parts = [{id: game.id, shard: 'chessdb', shards: 1, engine: 'ChessDB', seconds: cdb.seconds, results: cdb.results}];
    if (cdb.missing.length) { // one Stockfish at a time: the runner has few cores
      const turn = stockfish.then(() => analyzeGame(pgn, {only: cdb.missing, log: () => {}}));
      stockfish = turn.catch(() => {}); parts.push(await turn);
    }
    const record = await withChessDB(mergeShards(game, parts));
    if (!record.cloudAnalysis.complete) throw Error('incomplete');
    fs.writeFileSync(`${out}/${game.id}.json`, JSON.stringify(record));
    console.log(`game ${game.id.slice(0, 12)} ChessDB ${cdb.results.length - cdb.missing.length}/${cdb.results.length} · Stockfish ${cdb.missing.length} · ${++done}/${lines.length}`);
  };
  await Promise.all(Array.from({length: Math.min(width, lines.length)}, async () => {
    while (next < lines.length) { const line = lines[next++]; try { await one(line); } catch (e) { failed++; console.log(`game ${line.slice(0, 12)} failed: ${e.message}`); } }
  }));
  console.log(`BATCH ${done} saved, ${failed} failed`);
}
else if (command === 'tablebase') {
  // Stored records whose ChessDB plies were tablebase wins or losses (all read ±10.00, mates too):
  // those plies are analyzed again with Stockfish. Writes <out>/<id>.json for each record changed.
  const dir = args.records || 'stored', out = args.out || 'records', isTB = s => s?.type === 'cp' && Math.abs(s.value) === 1000;
  fs.mkdirSync(out, {recursive: true});
  let changed = 0;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const record = JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'));
    const plies = record.results.map((r, i) => r?.evalSource === 'chessdb' && (isTB(r.best?.score) || isTB(r.played?.score)) ? i : -1).filter(i => i >= 0);
    let done = 0;
    if (plies.length && record.originalPGN) {
      const part = await analyzeGame(record.originalPGN, {only: plies, log: () => {}});
      plies.forEach(i => { if (isUsableResult(part.results[i])) { record.results[i] = part.results[i]; done++; } });
    }
    const verdicts = await attachTablebase(record);
    if (!done && !verdicts) continue;
    record.cloudAnalysis = {...(record.cloudAnalysis || {}), finishedAt: new Date().toISOString(), tablebase: {plies: plies.length, rescored: done, verdicts}};
    record.analysisStatus = summary(record).complete ? 'Analyzed' : 'Analysis error';
    fs.writeFileSync(`${out}/${record.id}.json`, JSON.stringify(record));
    console.log(`T ${record.headers.White} - ${record.headers.Black} ${record.headers.Date}: ${done}/${plies.length} plies rescored, ${verdicts} tablebase verdicts`);
    changed++;
  }
  console.log(`TABLEBASE ${changed} records changed`);
}
else if (command === 'refresh') {
  // Every stored record analyzed again from ChessDB (policy CHESSDB_POLICY): exact mates, tablebase
  // verdicts, no engine scores where ChessDB knows the position. Unknown positions are queued, and asked
  // again after the first pass; what ChessDB still does not know keeps its old result, marked provisional.
  // --only provisional (the daily re-check): only the provisional plies, and only records that have some.
  const dir = args.records || 'stored', out = args.out || 'records', repertoire = loadRepertoire(), onlyProvisional = args.only === 'provisional';
  fs.mkdirSync(out, {recursive: true});
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  const records = files.map(f => JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'))).filter(r => !onlyProvisional || r.results.some(x => x?.provisional));
  const wanted = (record, i) => record.results[i]?.evalSource !== 'deep' && (!onlyProvisional || record.results[i]?.provisional), changed = new Set();
  const before = new Map(records.map(r => [r.id, summary(r).stats[r.playerColor]?.accuracy]));
  const started = Date.now(), missing = [];
  const one = async (record, i) => {
    const r = record.results[i], next = await chessdbResult(record, i, {repertoire, previous: r?.evalSource === 'chessdb' ? r : null});
    if (!next) return false;
    changed.add(record.id);
    if (r?.engineScores) next.engineScores = r.engineScores;
    else if (r?.best && r.evalSource !== 'chessdb') next.engineScores = {best: r.best.score, played: r.played?.score, loss: r.loss, bestMove: r.best.pv?.[0]};
    record.results[i] = next; return true;
  };
  for (const record of records) {
    let known = 0;
    let asked = 0;
    for (let i = 0; i < record.moves.length; i++) { if (!wanted(record, i)) continue; asked++; if (await one(record, i)) known++; else { missing.push([record, i]); await queueChessDB(record.moves[i].before); } }
    console.log(`P ${record.headers.White} - ${record.headers.Black} ${record.headers.Date}: ChessDB ${known}/${asked}`);
  }
  const wait = (onlyProvisional ? 5 : 10) * 60000 - (Date.now() - started); if (missing.length && wait > 0) await new Promise(r => setTimeout(r, wait));
  let late = 0;
  for (const [record, i] of missing) if (await one(record, i)) late++;
  for (const record of records) {
    if (onlyProvisional && !changed.has(record.id)) continue;
    markProvisional(record);
    if (!record.book) await attachBook(record);
    record.cloudAnalysis = {...(record.cloudAnalysis || {}), finishedAt: new Date().toISOString(), refreshed: new Date().toISOString(), policy: CHESSDB_POLICY, provisional: record.provisional};
    record.analysisStatus = summary(record).complete ? 'Analyzed' : 'Analysis error';
    fs.writeFileSync(`${out}/${record.id}.json`, JSON.stringify(record));
    const s = summary(record).stats, me = record.playerColor;
    console.log(`R ${record.headers.White} - ${record.headers.Black} ${record.headers.Date}: provisional ${record.provisional}/${record.moves.length}, accuracy ${before.get(record.id)?.toFixed(1)} -> ${s[me].accuracy?.toFixed(1)}`);
  }
  console.log(`REFRESH ${onlyProvisional ? changed.size + ' changed of ' : ''}${records.length} records, ${missing.length} plies unknown at first, ${late} scored after waiting`);
}
else if (command === 'mates') {
  // Stored records: every engine mate count replaced by the exact one (see exactMates).
  const dir = args.records || 'stored', out = args.out || 'records', repertoire = loadRepertoire();
  fs.mkdirSync(out, {recursive: true});
  let changed = 0;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const record = JSON.parse(fs.readFileSync(`${dir}/${f}`, 'utf8'));
    const n = await exactMates(record, {repertoire, log: console.log});
    if (!n) continue;
    record.cloudAnalysis = {...(record.cloudAnalysis || {}), finishedAt: new Date().toISOString(), exactMates: n};
    record.analysisStatus = summary(record).complete ? 'Analyzed' : 'Analysis error';
    fs.writeFileSync(`${out}/${record.id}.json`, JSON.stringify(record));
    console.log(`M ${record.headers.White} - ${record.headers.Black} ${record.headers.Date}: ${n} plies`);
    changed++;
  }
  console.log(`MATES ${changed} records changed`);
}
else if (command === 'pack') {
  // The training pack for Review: one entry per analyzed game (headers, summary and the self-contained
  // Mistakes and Blunders, lib/library.mjs), for the newest `window` analyzed blitz, rapid and classical
  // games. Built from the saved game-<id> results only (no chess.com or Lichess call). Entries of the
  // previous pack are reused while their artifact is unchanged; only new or newer results are downloaded.
  const api = (path, opts = {}) => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {...opts, headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', ...(opts.headers || {})}});
  const unzip = buffer => { // first file of a zip archive
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  // GitHub refuses downloads for a while when too many come at once (403/429): wait and try again.
  const download = async id => {
    for (let attempt = 0; ; attempt++) {
      const r = await api('/actions/artifacts/' + id + '/zip');
      if (r.ok) return JSON.parse(unzip(Buffer.from(await r.arrayBuffer())));
      if (![403, 429, 500, 502, 503].includes(r.status) || attempt >= 7) throw Error('artifact ' + id + ': ' + r.status);
      await new Promise(res => setTimeout(res, 30000 * 2 ** Math.min(attempt, 5)));
    }
  };
  const window = Number(args.window || 500);
  const artifacts = new Map(); // newest non-expired artifact per name
  for (let page = 1; ; page++) {
    let r;
    for (let attempt = 0; ; attempt++) { r = await api(`/actions/artifacts?per_page=100&page=${page}`); if (r.ok || attempt >= 8) break; await new Promise(res => setTimeout(res, 60000 * 2 ** Math.min(attempt, 3))); }
    if (!r.ok) { console.log(`PACK NOT BUILT: the list of results could not be read (${r.status}); the previous pack stays`); process.exit(1); }
    const list = (await r.json()).artifacts || [];
    for (const a of list) if (!a.expired && (!artifacts.has(a.name) || a.created_at > artifacts.get(a.name).created_at)) artifacts.set(a.name, a);
    if (list.length < 100) break;
  }
  let previous = {games: [], sources: {}};
  const last = artifacts.get('training-pack');
  if (last) { try { previous = await download(last.id); } catch (e) { console.log('previous pack not read: ' + e.message); } }
  const kept = new Map(previous.games.map(g => [g.id, g])), skipped = previous.skipped || {};
  // Taket!cs draws from every analyzed game (bullet included), Review lists the newest `window` blitz and
  // slower games. Games outside Review's list are kept as light entries (headers, colour and cards) in a
  // store of their own (artifact taketics-store), carried from run to run, so their positions outlive the
  // 90-day game-<id> results. The phone gets the best cards of the store only (pack.extra).
  const cardsWindow = Math.max(window, Number(args.cards || 100000));
  let store = {entries: previous.extra || [], sources: previous.extraSources || {}};
  const lastStore = artifacts.get('taketics-store');
  if (lastStore) { try { store = await download(lastStore.id); } catch (e) { console.log('previous store not read: ' + e.message); } }
  const light = new Map(store.entries.map(g => [g.id, g]));
  // Every saved result in one file (artifact records-archive), so a rebuild reads one file instead of one
  // download per game, and results outlive the 90-day game-<id> artifacts. Renewed by every pack. A record
  // is used while it is the one of the newest game-<id> artifact (or that artifact has expired).
  let archive = emptyArchive();
  if (artifacts.get('records-archive')) { try { mergeArchive(archive, await download(artifacts.get('records-archive').id)); } catch (e) { console.log('ARCHIVE not read: ' + e.message + '; the games are downloaded one by one'); } }
  // Parts written by the archive job (mode=archive, several machines at once).
  for (const [name, a] of artifacts) if (name.startsWith('records-archive-part-')) { try { mergeArchive(archive, await download(a.id)); } catch (e) { console.log(name + ' not read: ' + e.message); } }
  const archived0 = artifacts.get('records-archive') ? archiveSize(archive) : 0, fillEnd = Date.now() + Number(process.env.FILL_MINUTES ?? 15) * 60000;
  let fromArchive = 0, filled = 0;
  const archivedOf = id => { const a = artifacts.get('game-' + id); return archive.z[id] && (!a || archive.at[id] === a.created_at) ? getRecord(archive, id) : null; };
  const toArchive = (id, record, at) => { if (record?.id === id) putRecord(archive, id, record, at); return record; };
  // Engine facts per position (lib/facts.mjs, artifact position-facts), with the parts the facts job adds.
  let facts = {version: FACTS_VERSION, facts: {}};
  if (artifacts.get('position-facts')) { try { const f = await download(artifacts.get('position-facts').id); if (f.version === FACTS_VERSION) facts = f; } catch (e) { console.log('FACTS not read: ' + e.message); } }
  const facts0 = Object.keys(facts.facts).length;
  for (const [name, a] of artifacts) if (name.startsWith('facts-part-')) { try { const f = await download(a.id); if (f.version === FACTS_VERSION) Object.assign(facts.facts, f.facts); } catch (e) { console.log(name + ' not read: ' + e.message); } }
  // Level 1 engine check (lib/verify.mjs): the verify shards bring their games' light entries (cards checked)
  // and the result of every check.
  const checks = new Map();
  store.sources = store.sources || {};
  for (const [name, a] of artifacts) if (name.startsWith('tk-verify-')) { try { const d = await download(a.id); if (d.version !== VERIFY_VERSION) continue; for (const [k, x] of Object.entries(d.results)) checks.set(k, x); if (d.cv === CARDS_VERSION) for (const g of d.entries || []) if (!light.has(g.id) || light.get(g.id).cv !== CARDS_VERSION || store.sources[g.id] !== d.sources[g.id]) { light.set(g.id, g); store.sources[g.id] = d.sources[g.id]; } } catch (e) { console.log('verify results not read: ' + e.message); } }
  const lightOf = g => ({id: g.id, playerColor: g.playerColor, timeControl: g.timeControl, headers: {Date: g.headers.Date, UTCDate: g.headers.UTCDate, UTCTime: g.headers.UTCTime, White: g.headers.White, Black: g.headers.Black}, cv: g.cv, cards: g.cards, light: 1});
  const recordAt = id => [`${args.records || 'records'}/${id}.json`, `${args.records || 'records'}/${id}/record.json`].find(f => fs.existsSync(f));
  const seconds = tc => { if (/\/|^-$/.test(String(tc))) return Infinity; const [b, i = 0] = String(tc).split('+').map(Number); return b + 40 * i; }; // daily: kept
  const played = g => Date.parse(((g.headers.UTCDate || g.headers.Date || '') .replace(/\./g, '-')) + 'T' + (g.headers.UTCTime || g.headers.StartTime || '00:00:00') + 'Z') || 0;
  const repertoire = loadRepertoire(), entries = new Map(), sources = {}, notKept = {};
  let reused = 0, downloaded = 0, fresh = 0, next = 0, failed = 0, kept90 = 0;
  const ids = [...artifacts.keys()].filter(n => n.startsWith('game-')).map(n => n.slice(5));
  for (const f of fs.existsSync(args.records || 'records') ? fs.readdirSync(args.records || 'records') : []) { const id = f.replace(/\.json$/, ''); if (!ids.includes(id)) ids.push(id); }
  const known = new Set(ids);for (const id of [...light.keys(), ...Object.keys(archive.z)]) if (!known.has(id)) { known.add(id); ids.push(id); }
  // packEntry costs ~0.5 s of CPU per game: it runs on every core (lib/pack-worker.mjs).
  const {Worker} = await import('node:worker_threads'), cores = Math.max(1, (await import('node:os')).availableParallelism());
  const workers = Array.from({length: cores}, () => new Worker(new URL('./lib/pack-worker.mjs', import.meta.url))), waiting = new Map();
  let turn = 0, job = 0;
  for (const w of workers) w.on('message', ({k, entry, error}) => { const p = waiting.get(k); waiting.delete(k); error ? p.reject(Error(error)) : p.resolve(entry); });
  const build = record => new Promise((resolve, reject) => { const k = ++job; waiting.set(k, {resolve, reject}); workers[turn++ % workers.length].postMessage({k, record}); });
  const one = async id => {
    const file = recordAt(id), artifact = artifacts.get('game-' + id), at = artifact?.created_at || (file ? 'this run' : store.sources?.[id] || archive.at[id] || 'kept');
    const archived = file ? null : archivedOf(id);
    if (!file && !artifact && !archived) { if (light.has(id)) { entries.set(id, light.get(id)); sources[id] = at; kept90++; } return; } // result expired: its positions stay
    if (!file && !archived && skipped[id] === at && (previous.cardsWindow || 0) >= cardsWindow) { notKept[id] = at; return; } // unreadable before: not again
    let entry;
    if (file) { entry = await build(toArchive(id, JSON.parse(fs.readFileSync(file, 'utf8')), at)); fresh++; }
    else if (kept.has(id) && previous.sources?.[id] === at && previous.classification === CLASSIFICATION_VERSION && kept.get(id).digest?.v === DIGEST_VERSION && kept.get(id).digest?.hv === HABIT_VERSION && (kept.get(id).line?.v === LINE_VERSION || !kept.get(id).digest?.summary?.complete || played(kept.get(id)) < LINE_FROM) && (kept.get(id).cv === CARDS_VERSION || !kept.get(id).digest?.summary?.complete)) { entry = kept.get(id); reused++; }
    else if (light.has(id) && store.sources?.[id] === at && light.get(id).cv === CARDS_VERSION) { entry = light.get(id); reused++; }
    else if (archived) { entry = await build(archived); fromArchive++; }
    else { entry = await build(toArchive(id, await download(artifact.id), at)); downloaded++; }
    // A result not in the archive yet is added (the first runs fill it, FILL_MINUTES at a time).
    if (!file && !archived && !archive.z[id] && artifact && Date.now() < fillEnd) { toArchive(id, await download(artifact.id), at); filled++; }
    if (!entry.playerColor) { notKept[id] = at; return; }
    entries.set(id, entry); sources[id] = at;
  };
  await Promise.all(Array.from({length: Math.max(8, cores * 2)}, async () => { while (next < ids.length) { const id = ids[next++]; try { await one(id); } catch (e) { failed++; console.log(`game ${id.slice(0, 12)}: ${e.message}`); } } }));
  // A pack built from a partial read would replace a good one with fewer games: stop, and the last pack stays.
  if (failed > Math.max(5, ids.length * .02)) { console.log(`PACK NOT BUILT: ${failed} of ${ids.length} games could not be read; the previous pack stays`); process.exit(1); }
  {
    // Never an archive with fewer games than the last one (a partial read): then the last one stays.
    const n = archiveSize(archive), missing = ids.filter(id => artifacts.has('game-' + id) && !archive.z[id]).length;
    fs.mkdirSync('pack', {recursive: true});
    if (n >= archived0) fs.writeFileSync('pack/records-archive.json', JSON.stringify(archive));
    console.log(`ARCHIVE ${n} games${n < archived0 ? ' (fewer than the last one: not saved)' : ''} · read from it ${fromArchive}, added ${n - archived0} (filled ${filled}), not in it yet ${missing}`);
  }
  // Level 1 engine check (lib/verify.mjs): results of the verify shards, then the engine for what is left
  // (when this job has one, for up to VERIFY_MINUTES). A rejected position is dropped; an unchecked one
  // stays without v, and the phone leaves it out of Level 1.
  const vsf = process.env.STOCKFISH ? engine() : null, vEnd = Date.now() + Number(process.env.VERIFY_MINUTES || 30) * 60000;
  let vFrom = 0, vNow = 0, vDropped = 0, vLeft = 0;
  const todo = [];
  for (const g of entries.values()) {
    if (g.cv !== CARDS_VERSION || !g.cards) continue;
    g.cards = g.cards.flatMap(c => {
      if (c.k !== 'prise' || c.v != null) return [c];
      const x = checks.get(g.id + ':' + c.p);
      if (x && x.f === c.f) { vFrom++; if (x.v == null) { vDropped++; return []; } return [{...c, v: x.v}]; }
      const copy = {...c}; todo.push({g, c: copy}); return [copy];
    });
  }
  // The engine checks the best first (with something to take by score, then the best "nothing free"), so the
  // positions the phone uses are checked first; what time leaves is checked by later runs.
  const withTarget = todo.filter(t => t.c.x.length).sort((a, b) => b.c.s - a.c.s), without = todo.filter(t => !t.c.x.length).sort((a, b) => b.c.s - a.c.s);
  const order = [];
  for (let i = 0; i < Math.max(withTarget.length, without.length); i++) { if (i < withTarget.length) order.push(withTarget[i]); if (i % 4 === 0 && i / 4 < without.length) order.push(without[i / 4]); }
  for (const t of without.slice(Math.ceil(withTarget.length / 4))) order.push(t);
  const dropped = new Set();
  let vFacts = 0, factsNew = 0;
  for (const t of order) {
    // The position's engine facts: kept from before, or computed now while the time lasts.
    const k = factKey(t.c.f);
    let f = facts.facts[k];
    if (f === undefined) {
      if (!vsf || Date.now() >= vEnd) { vLeft++; continue; }
      try { f = facts.facts[k] = await factOf(vsf, t.c.f); factsNew++; } catch { vLeft++; continue; }
    } else vFacts++;
    let v; try { v = await priseOf(vsf, t.c, f); } catch { vLeft++; continue; } // needs one more search and there is no engine
    vNow++;
    if (v == null) { vDropped++; dropped.add(t.c); } else t.c.v = v;
  }
  // Written every time, so the artifact is renewed (90 days) even when nothing changed.
  if (Object.keys(facts.facts).length >= facts0) fs.writeFileSync((fs.mkdirSync('pack', {recursive: true}), 'pack/position-facts.json'), JSON.stringify(facts));
  console.log(`FACTS ${Object.keys(facts.facts).length} positions (${factsNew} computed now) · Level 1 decided from saved facts ${vFacts}`);
  if (dropped.size) for (const g of entries.values()) if (g.cards) g.cards = g.cards.filter(c => !dropped.has(c));
  // One answer only (owner, 25 Dec 2026): an en prise position with something to take has exactly one correct
  // move, the engine's best, and it must be GAP or more better than the second best move of any kind (a capture
  // included). Taking another "free" piece that loses (a poisoned one) is then simply wrong. Positions with two
  // good moves are dropped; so are those with several captures and no saved engine facts to decide them.
  let oneKept = 0, oneNarrowed = 0, oneDropped = 0;
  for (const g of entries.values()) if (g.cards) g.cards = g.cards.filter(c => {
    if (c.k !== 'prise' || !c.x?.length || c.v == null) return true;
    const f = facts.facts[factKey(c.f)], top = f?.t;
    let best;
    if (top?.length) {
      best = top[0][0];
      if (!(c.m || []).includes(best) || (top.length > 1 && top[0][1] - top[1][1] < GAP)) { oneDropped++; return false; }
    } else if ((c.m || []).length === 1) best = c.m[0];
    else { oneDropped++; return false; }
    let mv; try { mv = new Chess(c.f).move({from: best.slice(0, 2), to: best.slice(2, 4), promotion: best[4]}); } catch { oneDropped++; return false; }
    const target = mv.flags.includes('e') ? mv.to[0] + mv.from[1] : mv.to;
    if ((c.m || []).length > 1 || c.x.length > 1) { oneNarrowed++; c.m = [best]; c.x = [target]; c.st = priseStep(c.f, c.x); }
    oneKept++; return true;
  });
  console.log(`ONE ANSWER: ${oneKept} en prise positions kept (${oneNarrowed} narrowed to their one answer) · ${oneDropped} dropped (two good moves, or not decided)`);
  const vKept = [...entries.values()].reduce((n, g) => n + (g.cards || []).filter(c => c.k === 'prise' && c.v != null).length, 0);
  console.log(`VERIFY Level 1: ${vKept} positions checked and kept · from the shards ${vFrom}, checked now ${vNow}, dropped ${vDropped}, not checked yet ${vLeft}`);
  const sorted = [...entries.values()].sort((a, b) => played(b) - played(a));
  // Review's list: the newest `window` blitz and slower games (bullet trains Taket!cs only). A light entry
  // that falls inside it (the window grew) is downloaded in full while its result is still there.
  const slow = sorted.filter(g => seconds(g.timeControl) >= 180);
  for (const [i, g] of slow.slice(0, window).entries()) if (g.light && artifacts.has('game-' + g.id)) { slow[i] = await build(archivedOf(g.id) || toArchive(g.id, await download(artifacts.get('game-' + g.id).id), artifacts.get('game-' + g.id).created_at)); downloaded++; }
  const list = slow.slice(0, window).filter(g => !g.light), inList = new Set(list.map(g => g.id));
  // Never fewer games than the last pack (a partial read): stop, and the previous pack stays.
  if (list.length < Math.min(window, previous.games.length) * .9) { console.log(`PACK NOT BUILT: ${list.length} games against ${previous.games.length} in the last pack; the previous pack stays`); process.exit(1); }
  const extra = sorted.filter(g => !inList.has(g.id)).slice(0, cardsWindow).map(g => g.light ? g : lightOf(g));
  const keptSources = Object.fromEntries(list.map(g => [g.id, sources[g.id]])), extraSources = Object.fromEntries(extra.map(g => [g.id, sources[g.id]]));
  for (const g of [...entries.values()]) if (!keptSources[g.id] && !extraSources[g.id]) notKept[g.id] = sources[g.id];
  // The phone gets the best cards of the store: per kind, the top EXTRA_TOP with a target and EXTRA_NONE without.
  const EXTRA_TOP = Number(args['extra-top'] || 1500), EXTRA_NONE = Number(args['extra-none'] || 300), EXTRA_TRAPS = 600, PRISE_TOP = {1: 5200, 2: 4800}, PRISE_NONE = 2400, pick = new Set();
  const all = extra.filter(g => g.cv === CARDS_VERSION).flatMap(g => (g.cards || []).map((c, i) => ({g, c, i}))).filter(x => x.c.k !== 'prise' || x.c.v != null);
  for (const k of new Set(all.map(x => x.c.k))) {
    const of = all.filter(x => x.c.k === k).sort((a, b) => b.c.s - a.c.s);
    // Taket!cs World 1 (owner, 25 Dec): its stages and boss share out many en prise positions, so the phone
    // gets far more of them: the best PRISE_TOP of each step (1 visible, 2 hidden) and PRISE_NONE without a target.
    if (k === 'prise') {
      for (const st of [1, 2]) for (const x of of.filter(x => x.c.x.length && !x.c.y && (x.c.st || 1) === st).slice(0, PRISE_TOP[st])) pick.add(x.g.id + ':' + x.i);
      for (const x of of.filter(x => !x.c.x.length && !x.c.y).slice(0, PRISE_NONE)) pick.add(x.g.id + ':' + x.i);
    } else {
      for (const x of of.filter(x => x.c.x.length).slice(0, EXTRA_TOP)) pick.add(x.g.id + ':' + x.i);
      for (const x of of.filter(x => !x.c.x.length && !x.c.y).slice(0, EXTRA_NONE)) pick.add(x.g.id + ':' + x.i);
    }
    // Level 1 Traps (pieces that look free, taking loses): their own share.
    for (const x of of.filter(x => x.c.y).slice(0, EXTRA_TRAPS)) pick.add(x.g.id + ':' + x.i);
  }
  const phoneExtra = extra.map(g => ({...g, cards: (g.cards || []).filter((c, i) => pick.has(g.id + ':' + i))})).filter(g => g.cards.length);
  // Repeated mistakes (lib/habits.mjs): what Review will count over the last games.
  { const h = list.filter(g => g.digest?.hv === HABIT_VERSION).map(g => ({id: g.id, at: played(g), habits: g.digest.habits.filter(x => costly(g, x))}));
    console.log(`HABITS ${h.length} of ${list.length} games read · ` + Object.keys(HABIT_NAME).map(k => { const r = habitRun(h, k); return `${k} ${r.items.length} in ${r.games} games`; }).join(' · ') + ' · without a drill ' + list.flatMap(g => (g.digest?.habits || []).filter((x, k, all) => !x.drill && !x.end && !all.some(y => y.ply === x.ply && y.drill) && !g.digest.mistakes.some(m => m.ply === x.ply && m.drill))).length); }
  const pack = {format: PACK_FORMAT, version: 1, builtAt: new Date().toISOString(), classification: CLASSIFICATION_VERSION, window, sources: keptSources, skipped: notKept, games: list, cardsWindow, extra: phoneExtra};
  fs.mkdirSync((args.out || 'training-pack.json').replace(/\/[^/]*$/, '') || '.', {recursive: true});
  fs.writeFileSync((args.out || 'training-pack.json').replace(/[^/]*$/, '') + 'taketics-store.json', JSON.stringify({builtAt: pack.builtAt, sources, entries: sorted.map(g => g.light ? g : lightOf(g))}));
  console.log(`STORE ${extra.length} games (bullet ${extra.filter(g => seconds(g.timeControl) < 180).length}, kept after their result expired ${kept90}) · ${extra.reduce((n, g) => n + (g.cards?.length || 0), 0)} cards · phone gets ${pick.size} cards from ${phoneExtra.length} games, ${(JSON.stringify(phoneExtra).length / 1024).toFixed(0)} KB`);
  fs.mkdirSync(args.out ? args.out.replace(/\/[^/]*$/, '') || '.' : '.', {recursive: true});
  fs.writeFileSync(args.out || 'training-pack.json', JSON.stringify(pack));
  // The second account's share, to see in the log that both accounts feed Taket!cs.
  const theirs = gs => gs.filter(g => [g.headers.White, g.headers.Black].some(n => String(n).toLowerCase() === SECOND)), cardsIn = gs => gs.reduce((n, g) => n + (g.cards?.length || 0), 0);
  console.log(`SECOND ${SECOND}: ${theirs(sorted).length} games (bullet ${theirs(sorted).filter(g => seconds(g.timeControl) < 180).length}), ${cardsIn(theirs(sorted))} cards · phone gets ${cardsIn(theirs(list))} from Review's list and ${cardsIn(theirs(phoneExtra))} from the store`);
  const mistakes = list.reduce((n, g) => n + g.digest.mistakes.length, 0), oldest = list.at(-1)?.headers;
  const since = list.filter(g => played(g) >= LINE_FROM);
  console.log(`CARDS ${list.reduce((n, g) => n + (g.cards?.length || 0), 0)} in ${list.filter(g => g.cards).length} games`);
  console.log(`LINES since ${new Date(LINE_FROM).toISOString().slice(0, 10)}: ${since.length} games, ${since.filter(g => g.digest.summary.complete).length} complete, ${since.filter(g => g.line?.uci).length} with a line`);
  console.log(`PACK ${list.length} analyzed games (newest ${window}, back to ${oldest?.UTCDate || oldest?.Date || '-'}) · ${mistakes} positions · reused ${reused}, downloaded ${downloaded}, this run ${fresh}, left out ${Object.keys(notKept).length}, failed ${failed} · ${(JSON.stringify(pack).length / 1024).toFixed(0)} KB`);
  for (const w of workers) w.terminate();
  vsf?.fail(new DOMException('Pack finished.', 'AbortError')); // the engine process would keep the job running
  process.exit(0);
}
else if (command === 'stop') {
  // Read-only study for Taket!cs Stop!: the mistakes of every saved game, how their punishment wins
  // material (and in how many moves), and whether a clean 10-move window fits around them. Writes nothing.
  const api = (path, opts = {}) => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {...opts, headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', ...(opts.headers || {})}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const artifacts = new Map();
  for (let page = 1; ; page++) {
    const list = (await (await api(`/actions/artifacts?per_page=100&page=${page}`)).json()).artifacts || [];
    for (const a of list) if (!a.expired && a.name.startsWith('game-') && (!artifacts.has(a.name) || a.created_at > artifacts.get(a.name).created_at)) artifacts.set(a.name, a);
    if (list.length < 100) break;
  }
  const all = [], ids = [...artifacts.values()], byId = new Map(); let next = 0, games = 0, empty = 0, failed = 0;
  await Promise.all(Array.from({length: 8}, async () => { while (next < ids.length) { const a = ids[next++]; try {
    const r = await api('/actions/artifacts/' + a.id + '/zip'); if (!r.ok) throw Error(String(r.status));
    const g = JSON.parse(unzip(Buffer.from(await r.arrayBuffer())));
    if (!g.playerColor || !summary(g).complete) continue; games++; byId.set(g.id, g);
    empty += emptyWindows(g);
    for (const x of stopMoments(g)) all.push({...x, game: g.id, date: g.headers.UTCDate || g.headers.Date, white: g.headers.White, black: g.headers.Black, tc: g.headers.TimeControl, link: g.headers.Link || g.headers.Site});
  } catch (e) { failed++; if (failed < 4) console.log('STOP read error ' + e.message); } } }));
  // Lines too short to judge (mostly ChessDB) are searched again with Stockfish, where a window fits.
  const before = all.filter(x => x.short).length;
  if (process.env.STOCKFISH) {
    const sf = engine(), redo = all.filter(x => x.short && (x.clean || x.clean7)); let done = 0, errors = 0;
    for (const x of redo) {
      try {
        const r = await sf.search(byId.get(x.game), x.p, {nodes: 3000000});
        const win = punishDepth(x.fen, r.lines[0].pv, byId.get(x.game).moves[x.p].color);
        delete x.short; delete x.none; Object.assign(x, win, {rechecked: true}); done++;
      } catch (e) { errors++; if (errors < 4) console.log('STOP recheck error ' + e.message); }
    }
    console.log(`STOP rechecked with Stockfish: ${done} of ${redo.length} short lines in a window (errors ${errors}); short lines overall before: ${before}`);
  }
  const count = f => all.filter(f).length, mat = x => x.depth >= 1;
  console.log(`STOP games ${games}, failed ${failed}, mistakes ${all.length} (theirs ${count(x => !x.owner)}, yours ${count(x => x.owner)})`);
  console.log(`STOP punishment wins material: ${count(mat)} · in 1 move ${count(x => x.depth === 1)}, 2 moves ${count(x => x.depth === 2)}, 3 moves ${count(x => x.depth === 3)} · mate ${count(x => x.mate)} · no material within 3 moves ${count(x => x.none)} · engine line too short ${count(x => x.short)}`);
  console.log(`STOP clean window (no other mistake in 10 moves): ${count(x => x.clean)} · clean and material: ${count(x => x.clean && mat(x))}`);
  console.log(`STOP climb 1 (theirs, clean, material): ${count(x => x.clean && mat(x) && !x.owner)} · climb 2 (both): ${count(x => x.clean && mat(x))} · climb 3 (both, 2-3 moves deep): ${count(x => x.clean && x.depth >= 2)} · empty windows ${empty}`);
  console.log(`STOP 7-move windows: clean ${count(x => x.clean7)} · clean and material ${count(x => x.clean7 && mat(x))} · climb 1 ${count(x => x.clean7 && mat(x) && !x.owner)} · climb 3 ${count(x => x.clean7 && x.depth >= 2)}`);
  console.log(`STOP found in the game by the punisher: ${count(x => mat(x) && x.found)} of ${count(mat)}`);
  // Samples: windows that only the Stockfish re-check made usable, newest games first.
  const recent = (a, b) => String(b.date).localeCompare(String(a.date));
  const pick = all.filter(x => x.rechecked && (x.clean || x.clean7) && mat(x)).sort(recent);
  const sample = [...pick.filter(x => x.depth >= 2).slice(0, 6), ...pick.filter(x => x.depth === 1 && !x.owner).slice(0, 4), ...pick.filter(x => x.depth === 1 && x.owner).slice(0, 2)];
  for (const x of sample) console.log('STOPX ' + JSON.stringify({clean: x.clean, clean7: x.clean7, game: x.game, date: x.date, white: x.white, black: x.black, tc: x.tc, link: x.link, ply: x.ply, number: x.number, mover: x.mover, owner: x.owner, move: x.move, label: x.label, loss: x.loss, fen: x.fen, line: x.san, depth: x.depth, net: x.net, found: x.found}));
}
else if (command === 'endgames') {
  // Read-only: counts the Endgame trainer's positions in the saved results (games played since
  // 1 December 2026). Prints totals by kind and ending type; writes nothing.
  const api = (path, opts = {}) => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {...opts, headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', ...(opts.headers || {})}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const artifacts = new Map();
  for (let page = 1; ; page++) {
    const list = (await (await api(`/actions/artifacts?per_page=100&page=${page}`)).json()).artifacts || [];
    for (const a of list) if (!a.expired && a.name.startsWith('game-') && (!artifacts.has(a.name) || a.created_at > artifacts.get(a.name).created_at)) artifacts.set(a.name, a);
    if (list.length < 100) break;
  }
  const played = g => Date.parse(((g.headers.UTCDate || g.headers.Date || '').replace(/\./g, '-')) + 'T' + (g.headers.UTCTime || g.headers.StartTime || '00:00:00') + 'Z') || 0;
  const all = [], dates = [], ids = [...artifacts.values()]; let next = 0, games = 0, endgameGames = 0, failed = 0;
  await Promise.all(Array.from({length: 8}, async () => { while (next < ids.length) { const a = ids[next++]; try {
    const r = await api('/actions/artifacts/' + a.id + '/zip'); if (!r.ok) throw Error(String(r.status));
    const record = JSON.parse(unzip(Buffer.from(await r.arrayBuffer())));
    const when = played(record); dates.push(when); if (when < (args.since ? Date.parse(args.since + 'T00:00:00Z') : ENDGAME_FROM)) continue; games++;
    const list = endgamePositions(record); if (list.length) endgameGames++; all.push(...list);
  } catch (e) { failed++; if (failed < 4) console.log('ENDGAMES read error ' + e.message); } } }));
  dates.sort((x, y) => x - y);
  console.log(`ENDGAMES records ${ids.length}, read ${dates.length}, played from ${new Date(dates[0] || 0).toISOString().slice(0, 10)} to ${new Date(dates.at(-1) || 0).toISOString().slice(0, 10)}`);
  console.log(`ENDGAMES games since ${args.since || '2026-12-01'}: ${games}, with positions: ${endgameGames}, failed reads: ${failed}`);
  for (const k of KINDS) {
    const of = all.filter(p => p.kind === k);
    console.log(`ENDGAMES ${k}: ${of.length} · ` + TYPES.map(t => `${t} ${of.filter(p => p.type === t).length}`).join(', ') + ` · goals ` + ['win', 'draw', 'mate'].map(g => `${g} ${of.filter(p => p.goal === g).length}`).join(', ') + ` · 7 pieces or fewer ${of.filter(p => p.pieces <= 7).length}`);
  }
}
else if (command === 'lines') {
  // Brilliant moves whose record keeps no second engine line (so the 0.50 gap rule cannot be checked):
  // one full MultiPV 3 search at that position, stored as the move's lines. Records from the archive
  // (shard i/n); each changed record is written to --out for upload. Nothing else changes.
  const api = (path, opts = {}) => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {...opts, headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', ...(opts.headers || {})}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const listing = await (await api('/actions/artifacts?per_page=10&name=records-archive')).json();
  const a = (listing.artifacts || []).filter(x => !x.expired).sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
  if (!a) throw Error('records-archive not listed: ' + JSON.stringify(listing).slice(0, 300));
  const archive = JSON.parse(unzip(Buffer.from(await (await api('/actions/artifacts/' + a.id + '/zip')).arrayBuffer())));
  const [si, sn] = String(args.shard || '0/1').split('/').map(Number), out = args.out || 'records', nodes = Number(args.nodes || 5e6);
  fs.mkdirSync(out, {recursive: true});
  const sf = engine(); let games = 0, plies = 0, dropped = 0;
  try {
    for (const id of Object.keys(archive.z).filter((_, j) => j % sn === si)) {
      let g; try { g = getRecord(archive, id); } catch { continue; }
      if (!Array.isArray(g.results)) continue;
      const todo = g.results.map((r, i) => i).filter(i => { const r = g.results[i]; try { return r?.best && classifyMove(g, i, r).label === 'Brilliant' && lineGap(r.lines, g.moves[i].uci) === null && r.best.score?.type === 'cp'; } catch { return false; } });
      if (!todo.length) continue;
      for (const i of todo) {
        let s; try { s = await sf.search(g, i, {nodes, multiPV: 3}); } catch (e) { console.log(`lines ${id} ply ${i + 1}: ${e.message}`); sf.rootKey = null; continue; }
        g.results[i] = {...g.results[i], lines: s.lines.map(l => ({...l, engine: s.engine, budget: s.budget, timestamp: s.timestamp})), linesFilled: {nodes, at: new Date().toISOString()}};
        const now = classifyMove(g, i, g.results[i]).label; plies++; if (now !== 'Brilliant') dropped++;
        console.log(`LINE ${g.headers?.White} - ${g.headers?.Black} ${Math.floor(i / 2) + 1}${i % 2 ? '...' : '.'}${g.moves[i].san}: gap ${lineGap(g.results[i].lines, g.moves[i].uci)} -> ${now}`);
      }
      games++; fs.writeFileSync(`${out}/${g.id || id}.json`, JSON.stringify(g));
    }
  } finally { sf.fail(new DOMException('done', 'AbortError')); }
  console.log(`LINES ${games} records, ${plies} moves searched, ${dropped} no longer Brilliant`);
}
else if (command === 'friend') {
  // Read-only: every rapid game of another Chess.com player in the latest N monthly archives, one
  // FRIENDGAME line each (base64 PGN), for offline Brilliant calibration. Used for the owner's friend.
  const user = String(args.user || '').toLowerCase(), months = Number(args.months || 5);
  if (!/^[a-z0-9_-]{2,40}$/.test(user)) throw Error('friend: --user required');
  const index = await getJSON(`https://api.chess.com/pub/player/${user}/games/archives`);
  for (const url of index.archives.slice(-months)) {
    const data = await getJSON(url);
    if (args.speeds === 'all') { // every time class, 40 games per line: FRIENDPACK <gzip+base64 of a JSON list>
      const list = data.games.filter(g => g.pgn).map(g => ({url: g.url, tc: g.time_class, rules: g.rules, rated: g.rated, end: g.end_time, acc: g.accuracies, pgn: g.pgn}));
      for (let i = 0; i < list.length; i += 40) console.log('FRIENDPACK ' + gzipSync(JSON.stringify(list.slice(i, i + 40))).toString('base64'));
      continue;
    }
    for (const g of data.games) if (g.rules === 'chess' && g.time_class === 'rapid' && g.pgn) console.log('FRIENDGAME ' + Buffer.from(g.pgn).toString('base64'));
  }
  process.exit(0);
}
else if (command === 'study') {
  // Research only: engine results for chosen plies of another player's public games, printed as STUDY lines
  // (gzip+base64). Saves no artifact, so nothing reaches the pack. --list: gzip+base64 of
  // [[chess.com game number, [plies]], ...]; --shard i/n.
  const user = String(args.user || '').toLowerCase();if (!/^[a-z0-9_-]{2,40}$/.test(user)) throw Error('study: --user required');
  const [si, sn] = String(args.shard || '0/1').split('/').map(Number), want = new Map(JSON.parse(gunzipSync(Buffer.from(fs.readFileSync(args.list, 'utf8').trim(), 'base64'))).filter((_, j) => j % sn === si).map(([id, p, pgn]) => [String(id), pgn ? {p, pgn} : p]));
  const total = want.size, found = [], given = [...want].filter(([, v]) => v.pgn); // an entry may bring its own PGN
  for (const [id, v] of given) { found.push([id, v.pgn, v.p]); want.delete(id); }
  const index = want.size ? await getJSON(`https://api.chess.com/pub/player/${user}/games/archives`) : {archives: []};
  for (const url of index.archives) for (const g of (await getJSON(url)).games) { const id = [String(g.url).split('/').pop(), g.uuid].find(x => want.has(x)); if (id) { found.push([id, g.pgn, want.get(id)]); want.delete(id); } }
  console.log(`STUDY games ${found.length}/${total}`);
  // An entry without plies: print its public PGN only (to choose the plies for a second run).
  for (const [id, pgn] of found.filter(f => !f[2].length)) console.log('STUDYPGN ' + gzipSync(JSON.stringify({id, pgn})).toString('base64'));
  found.splice(0, found.length, ...found.filter(f => f[2].length));
  const sf = engine(), end = Date.now() + Number(args.minutes || 280) * 60000, slim = l => l && {s: l.score, d: l.depth, pv: l.pv.slice(0, 14)};let n = 0, bad = 0;
  try {
    for (const [id, pgn, plies] of found) {
      if (Date.now() > end) { console.log('STUDY out of time'); break; }
      const game = (await importPGNs(pgn, user)).games[0], out = {};
      for (const p of [...new Set(plies.flatMap(p => [p, p + 1]))].filter(p => p < game.moves.length)) {
        try {
          const own = plies.includes(p), r = await analyzeMove(sf, game, p, null, PROFILES.cloud, game.playerColor);
          out[p] = {best: slim(r.best), played: slim(r.played), loss: r.loss, stable: r.stable, forced: r.forced, lines: own ? r.lines.map(slim) : undefined,
            searches: own ? r.searches.map(x => ({n: x.budget.nodes, m: x.budget.multiPV, l: x.lines.map(l => [l.pv[0], l.score.type, l.score.value, l.depth])})) : undefined};
        } catch (e) { bad++; sf.rootKey = null; console.log(`game ${id} ply ${p}: ${e.message}`); }
      }
      console.log('STUDY1 ' + gzipSync(JSON.stringify({id, out})).toString('base64')); n++;
    }
  } finally { sf.fail(new DOMException('done', 'AbortError')); }
  console.log(`STUDY done ${n}/${found.length}, ${bad} plies failed`);
  process.exit(0);
}
else if (command === 'pick') {
  // Read-only: from the records archive (one download), the chess.com games most useful to calibrate
  // Review against chess.com's Game Review: our Brilliant and Great moves, Misses, and close calls. Writes nothing.
  const api = (path, opts = {}) => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {...opts, headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json', ...(opts.headers || {})}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const listing = await (await api('/actions/artifacts?per_page=10&name=records-archive')).json();
  const a = (listing.artifacts || []).filter(x => !x.expired).sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
  if (!a) throw Error('records-archive not listed: ' + JSON.stringify(listing).slice(0, 300));
  const archive = JSON.parse(unzip(Buffer.from(await (await api('/actions/artifacts/' + a.id + '/zip')).arrayBuffer())));
  const rows = [], latest = [];
  const lost = [];
  let exitRepertoire = null;
  const [si, sn] = String(args.shard || '0/1').split('/').map(Number);
  for (const id of Object.keys(archive.z).filter((_, j) => j % sn === si)) {
    let g; try { g = getRecord(archive, id); } catch { continue; }
    // --links latest: the owner's most recent games with their 3 biggest swings (explanation pilot, read only).
    if (args.links === 'latest') {
      if (!/chess\.com/i.test(g.platform || '') || !g.playerColor || !Array.isArray(g.results) || g.drill) continue;
      const h = g.headers || {}, at = Date.parse(String(h.UTCDate || '').replace(/\./g, '-') + 'T' + (h.UTCTime || '00:00:00') + 'Z') || 0;
      if (/^(60|120|30)(\+|$)/.test(String(h.TimeControl))) continue;
      latest.push({at, g, id});
      continue;
    }
    // --links swings: winning chances after moves 10, 20, 30, the best and worst reached, and how it ended (365 days, no bullet).
    if (args.links === 'swings') {
      const h = g.headers || {}, name = String(g.playerColor === 'w' ? h.White : h.Black).toLowerCase(), date = String(h.UTCDate || h.Date || '').replace(/\./g, '-'), secs = String(h.TimeControl || '').split('+').map(Number);
      if (![OWNER, SECOND].includes(name) || g.drill || !Array.isArray(g.results) || !(secs[0] + 40 * (secs[1] || 0) >= 180) || !(Date.parse(date) > Date.now() - 365 * 86400000)) continue;
      const sec = c => c ? String(c).split(':').reduce((x, n) => x * 60 + Number(n), 0) : null, v = g.moves.map((m, i) => { const e = expected(g.results[i]?.best?.score); return e === null ? null : Math.round(m.color === g.playerColor ? e : 100 - e); });
      const own = g.moves.map((m, i) => [m, i]).filter(([m]) => m.color === g.playerColor), opp = g.moves.filter(m => m.color !== g.playerColor), first = f => { const k = v.findIndex(x => x !== null && f(x)); return k < 0 ? null : k; };
      console.log('SWING ' + JSON.stringify({d: date, l: String(h.Link || id).split('/').pop(), tc: h.TimeControl, a: name === OWNER ? 1 : 2, c: g.playerColor, res: h.Result, n: g.moves.length, me: +(g.playerColor === 'w' ? h.WhiteElo : h.BlackElo) || null, opp: +(g.playerColor === 'w' ? h.BlackElo : h.WhiteElo) || null, at: [20, 40, 60].map(k => v[k] ?? null), win: first(x => x >= 90), lose: first(x => x <= 10), max: Math.max(...v.filter(x => x !== null)), min: Math.min(...v.filter(x => x !== null)), last: v.at(-1), clock: sec(own.at(-1)?.[0].clock), oclock: sec(opp.at(-1)?.clock), time: /on time/i.test(h.Termination || ''), slow: own.filter(([m, i]) => i >= 16).length}));
      continue;
    }
    // --links slips: the two repeated mistakes of the last 365 days with their position, the reply and the result.
    if (args.links === 'slips') {
      const h = g.headers || {}, name = String(g.playerColor === 'w' ? h.White : h.Black).toLowerCase(), date = String(h.UTCDate || h.Date || '').replace(/\./g, '-');
      if (![OWNER, SECOND].includes(name) || g.drill || !g.moves?.length || !(Date.parse(date) > Date.now() - 365 * 86400000)) continue;
      const val = x => x ? (x.type === 'mate' ? '#' : '') + x.value : null;
      let slips = []; try { slips = habitsOf(g); } catch {}
      console.log('SLIP ' + JSON.stringify({d: date, t: h.UTCTime || h.EndTime, l: String(h.Link || id).split('/').pop(), tc: h.TimeControl, c: g.playerColor, res: h.Result, n: g.moves.length, end: String(h.Termination || '').replace(/^\S+ won/, 'won'), s: slips.map(x => { const m = g.moves[x.ply], r = g.results[x.ply], q = g.results[x.ply + 1]; return {i: x.ply, k: x.kind, fen: m.before, san: m.san, uci: m.uci, best: r.best.pv?.slice(0, 7), bs: val(r.best.score), ps: val(r.played.score), pv: r.played.pv?.slice(0, 7), reply: q?.best?.pv?.slice(0, 6), opp: g.moves[x.ply + 1]?.san}; })}));
      continue;
    }
    // --links exits: where the owner's games of the last 150 days leave the repertoire (lib/exits.mjs), every speed.
    if (args.links === 'exits') {
      const h = g.headers || {}, name = String(g.playerColor === 'w' ? h.White : h.Black).toLowerCase(), date = String(h.UTCDate || h.Date || '').replace(/\./g, '-');
      if (![OWNER, SECOND].includes(name) || g.drill || !g.moves?.length || g.moves.length < 6 || !(Date.parse(date) > Date.now() - 150 * 86400000)) continue;
      if (g.initialFen && !g.initialFen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq')) continue;
      try { console.log('EXIT ' + JSON.stringify({d: date, l: String(h.Link || id).split('/').pop(), tc: h.TimeControl, a: name === OWNER ? 1 : 2, c: g.playerColor, res: h.Result, elo: +(g.playerColor === 'w' ? h.BlackElo : h.WhiteElo) || null, n: g.moves.length, ...exitOf(g, exitRepertoire ??= loadRepertoire())})); } catch (error) { console.log('EXITSKIP ' + error.message); }
      continue;
    }
    // --links habits: the owner's repeated mistakes (lib/habits.mjs), both accounts, no bullet; one line per game.
    if (args.links === 'habits') {
      const h = g.headers || {}, name = String(g.playerColor === 'w' ? h.White : h.Black).toLowerCase(), secs = String(h.TimeControl || '').split('+').map(Number);
      if (![OWNER, SECOND].includes(name) || g.drill || !Array.isArray(g.results) || !g.moves?.length || !(secs[0] + 40 * (secs[1] || 0) >= 180)) continue;
      try {
        const x = gameHabits(g), S = {};
        for (const q of x) { const k = q.mine ? 'm' : 'o', s = S[k] ??= {n: 0, live: 0, e: []}; s.n++; if (q.live) s.live++; if (q.err) s.e.push([q.i, HABITS.indexOf(q.kind), q.n || 0, Math.round(q.lost), q.live ? 1 : 0, q.used, q.left, q.phase[0], q.piece]); }
        const t = q => q.used === null ? null : q.used < 4 ? 0 : q.used < 10 ? 1 : q.used < 30 ? 2 : 3, T = [[0, 0], [0, 0], [0, 0], [0, 0]];
        for (const q of x) if (q.mine && q.live && q.i >= 16 && t(q) !== null) { T[t(q)][0]++; if (q.err) T[t(q)][1]++; }
        console.log('HABIT ' + JSON.stringify({d: h.UTCDate || h.Date, l: String(h.Link || id).split('/').pop(), tc: h.TimeControl, a: name === OWNER ? 1 : 2, m: S.m, o: S.o, T}));
      } catch (error) { console.log('HABITSKIP ' + error.message); }
      continue;
    }
    // --links lost: games to review on Chess.com for calibration (read only): big drops in decided positions.
    if (args.links === 'lost') { try { const x = decidedDrops(g); if (x) lost.push(x); } catch {} continue; }
    // --links calib (owner, 29 Dec): where the grading rules fitted on the reviewed games (0.19 Brilliant, 0.20
    // lost side, 0.21 free-material Miss, 0.22 allowed mate) fire in a game, both sides, to pick held-out reviews.
    if (args.links === 'calib') {
      const h = g.headers || {}, name = String(g.playerColor === 'w' ? h.White : h.Black).toLowerCase(), date = String(h.UTCDate || h.Date || '').replace(/\./g, '-'), secs = String(h.TimeControl || '').split('+').map(Number);
      if (![OWNER, SECOND].includes(name) || g.drill || !Array.isArray(g.results) || !/chess\.com/i.test(g.platform || h.Site || '') || !(secs[0] + 40 * (secs[1] || 0) >= 180)) continue;
      const k = {br: [], great: [], lost: [], free: [], mateMiss: [], oppMiss: [], mate: []};
      g.results.forEach((r, i) => { let c; try { c = classifyMove(g, i, r); } catch { return; } const san = (Math.floor(i / 2) + 1) + (i % 2 ? '...' : '.') + g.moves[i].san, why = c.reason || '';
        if (c.label === 'Brilliant') k.br.push(san); else if (c.label === 'Great') k.great.push(san);
        if (/Already lost, and this gives/.test(why)) k.lost.push(san); if (/allows a forced mate/.test(why)) k.mate.push(san);
        if (/free material/.test(why)) k.free.push(san); else if (/^Mate in .* was on the board/.test(why)) k.mateMiss.push(san); else if (c.label === 'Miss') k.oppMiss.push(san); });
      const score = 3 * (k.br.length + k.lost.length + k.free.length + k.mate.length) + k.great.length + k.oppMiss.length + k.mateMiss.length;
      rows.push({calib: 1, at: Date.parse(date + 'T' + (h.UTCTime || '00:00:00') + 'Z') || 0, date, tc: h.TimeControl, color: g.playerColor, opp: g.playerColor === 'w' ? h.Black : h.White, res: h.Result, plies: g.moves.length, link: h.Link || '', k, score});
      continue;
    }
    const wantLink = args.links && String(args.links).split(',').some(k => (g.headers?.Link || '').includes(k));
    if (args.links && !wantLink) continue;
    if (!/chess\.com/i.test(g.platform || g.headers?.Site || '') || !g.playerColor || !Array.isArray(g.results)) continue;
    const n = {mine: {}, theirs: {}};
    g.results.forEach((r, i) => { let label; try { label = classifyMove(g, i, r).label; } catch { return; } if (!label || label === 'Not analyzed') return; const side = (i % 2 === 0) === (g.playerColor === 'w') ? 'mine' : 'theirs'; n[side][label] = (n[side][label] || 0) + 1; });
    if (wantLink) { console.log('PICKGAME ' + JSON.stringify({id, scores: g.results.map(r => r?.best && r?.played ? [r.best.score?.type[0] + r.best.score?.value, r.played.score?.type[0] + r.played.score?.value, r.best.pv?.[0]] : null), labels: g.results.map((r, i) => { try { return classifyMove(g, i, r).label; } catch { return null; } }), link: g.headers.Link, white: g.headers.White, black: g.headers.Black, date: g.headers.UTCDate || g.headers.Date, result: g.headers.Result, counts: n, brilliant: g.results.map((r, i) => { try { return classifyMove(g, i, r).label === 'Brilliant' ? {ply: i, san: g.moves[i].san, before: g.moves[i].before, uci: g.moves[i].uci, prevBefore: g.moves[i - 1]?.before, best: r.best?.score, played: r.played?.score, prev1: g.results[i - 1]?.best?.score, prev2: g.results[i - 2]?.best?.score, top: r.best?.pv?.[0] === g.moves[i].uci, pv: r.best?.pv?.slice(0, 4), pvLen: r.best?.pv?.length, bestMove: r.best?.pv?.[0], lines: (r.lines || []).map(l => [l.pv?.[0], l.score?.type, l.score?.value])} : null; } catch { return null; } }).filter(Boolean), san: g.moves.map(m => m.san)})); continue; }
    const c = (k, s) => (n.mine[k] || 0) * (s === 'theirs' ? 0 : 1) + (s === 'mine' ? 0 : (n.theirs[k] || 0));
    const h = g.headers || {};
    rows.push({id, date: h.UTCDate || h.Date, tc: h.TimeControl, color: g.playerColor, opp: g.playerColor === 'w' ? h.Black : h.White, res: h.Result, plies: g.moves?.length || 0, link: h.Link || '',
      br: c('Brilliant'), brMine: n.mine.Brilliant || 0, gr: c('Great'), miss: c('Miss'), bl: c('Blunder'), mi: c('Mistake'), inn: c('Inaccuracy'), tricky: c('Tricky')});
  }
  if (['habits', 'exits', 'slips', 'swings'].includes(args.links)) process.exit(0);
  if (args.links === 'calib') {
    const line = r => 'CALIB ' + JSON.stringify({d: r.date, tc: r.tc, c: r.color, vs: r.opp, res: r.res, n: r.plies, link: r.link, score: r.score, ...Object.fromEntries(Object.entries(r.k).filter(([, v]) => v.length))});
    const byDate = [...rows].sort((x, y) => y.at - x.at);
    console.log('CALIB latest'); for (const r of byDate.slice(0, 16)) console.log(line(r));
    console.log('CALIB best of the last 12 months'); for (const r of byDate.filter(r => r.at > Date.now() - 365 * 86400000).sort((x, y) => y.score - x.score).slice(0, 12)) console.log(line(r));
    process.exit(0);
  }
  if (args.links === 'lost') { for (const x of lost.sort((p, q) => q.n - p.n).slice(0, 25)) console.log('LOSTGAME ' + JSON.stringify(x)); process.exit(0); }
  if (args.links === 'latest') {
    const E = sc => !sc ? null : sc.type === 'mate' ? (sc.value > 0 ? 100 : 0) : sc.type === 'cp' ? 100 / (1 + Math.exp(-0.00368208 * Math.max(-1000, Math.min(1000, sc.value)))) : null;
    const seen = new Set();
    for (const {g, id} of latest.sort((x, y) => y.at - x.at)) {
      const link = g.headers.Link || id; if (seen.has(link)) continue; seen.add(link); if (seen.size > 6) break;
      const mine = (g.playerColor === 'w') ? 0 : 1;
      const swings = g.results.map((r, i) => { if (i % 2 !== mine || !r?.best?.score || !r?.played?.score) return null; const d = E(r.best.score) - E(r.played.score); return Number.isFinite(d) ? {i, d} : null; }).filter(Boolean).sort((x, y) => y.d - x.d).slice(0, 3).sort((x, y) => x.i - y.i);
      const moments = swings.map(({i, d}) => { const r = g.results[i], m = g.moves[i]; return {ply: i, san: m.san, uci: m.uci, before: m.before, clock: m.clock ?? null, drop: Math.round(d), best: {score: r.best.score, pv: r.best.pv?.slice(0, 10)}, played: {score: r.played.score, pv: r.played.pv?.slice(0, 10)}, lines: (r.lines || []).slice(0, 3).map(l => ({pv: l.pv?.slice(0, 8), score: l.score}))}; });
      const h = g.headers;
      let appPlies = null; try { appPlies = mistakePlies(g).map(m => m.ply); } catch (e) { appPlies = 'error ' + e.message; }
      console.log('LEARNGAME ' + Buffer.from(JSON.stringify({id, link, appPlies, date: h.UTCDate, time: h.UTCTime, tc: h.TimeControl, white: h.White, black: h.Black, whiteElo: h.WhiteElo, blackElo: h.BlackElo, result: h.Result, color: g.playerColor, san: g.moves.map(m => m.san), moments})).toString('base64'));
    }
    process.exit(0);
  }
  if (args.links) process.exit(0);
  const show = (title, list) => { console.log('PICK ' + title); for (const r of list.slice(0, 12)) console.log('PICK  ' + [r.date, r.tc, r.color === 'w' ? 'White' : 'Black', 'vs ' + r.opp, r.res, r.plies + ' plies', `!!${r.br}(mine ${r.brMine}) !${r.gr} miss${r.miss} ??${r.bl} ?${r.mi} ?!${r.inn} !?${r.tricky}`, r.link].join(' | ')); };
  console.log(`PICK ${rows.length} chess.com games in the archive`);
  show('Brilliant (ours), yours first', rows.filter(r => r.br).sort((x, y) => y.brMine - x.brMine || y.br - x.br || y.gr - x.gr));
  show('Great moves and Misses', rows.filter(r => r.plies >= 40).sort((x, y) => (y.gr + y.miss) - (x.gr + x.miss)));
  show('Every grade present (Great, Miss, Blunder, Mistake, Inaccuracy)', rows.filter(r => r.gr && r.miss && r.bl && r.mi && r.inn && r.plies >= 50 && r.plies <= 110).sort((x, y) => (y.gr + y.miss + y.mi + y.inn) - (x.gr + x.miss + x.mi + x.inn)));
  process.exit(0);
}
else if (command === 'count') {
  // Counts owner games per month and time class since a date; starts nothing.
  const from = Date.parse((args.since || '2024-12-01') + 'T00:00:00Z'), tally = {};
  const index = await getJSON(`https://api.chess.com/pub/player/${OWNER}/games/archives`);
  for (const archive of index.archives) {
    const [y, m] = archive.split('/').slice(-2).map(Number);
    if (Date.UTC(y, m, 1) <= from) continue;
    for (const g of (await getJSON(archive)).games) { if (g.rules !== 'chess' || g.end_time * 1000 < from) continue; const k = `${y}-${String(m).padStart(2, '0')} chess.com ${g.time_class}`; tally[k] = (tally[k] || 0) + 1; }
  }
  const lichess = await getJSON(`https://lichess.org/api/games/user/${OWNER}?since=${from}&moves=false&ongoing=false`, 'application/x-ndjson');
  for (const g of lichess) { const d = new Date(g.createdAt), k = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')} lichess ${g.speed}`; tally[k] = (tally[k] || 0) + 1; }
  for (const k of Object.keys(tally).sort()) console.log('COUNT', k, tally[k]);
}
else if (command === 'verify') {
  // Engine check of Level 1 (en prise) positions for shard i/n of the saved games (lib/verify.mjs). Writes
  // verify/tk-verify.json: {"<game id>:<ply>": {f, v}} (v null = rejected). The pack merges every shard.
  const api = path => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json'}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const download = async id => { for (let attempt = 0; ; attempt++) { const r = await api('/actions/artifacts/' + id + '/zip'); if (r.ok) return JSON.parse(unzip(Buffer.from(await r.arrayBuffer()))); if (attempt >= 6) throw Error('artifact ' + id + ': ' + r.status); await new Promise(res => setTimeout(res, 30000 * 2 ** attempt)); } };
  const artifacts = new Map();
  for (let page = 1; ; page++) {
    let r;
    for (let attempt = 0; ; attempt++) { r = await api(`/actions/artifacts?per_page=100&page=${page}`); if (r.ok || attempt >= 6) break; await new Promise(res => setTimeout(res, 30000 * 2 ** attempt)); }
    if (!r.ok) { console.log(`VERIFY NOT RUN: the list of results could not be read (${r.status})`); process.exit(1); }
    const list = (await r.json()).artifacts || [];
    for (const a of list) if (!a.expired && a.name.startsWith('game-') && (!artifacts.has(a.name) || a.created_at > artifacts.get(a.name).created_at)) artifacts.set(a.name, a);
    if (list.length < 100) break;
  }
  const [i, n] = String(args.shard || '0/1').split('/').map(Number);
  const mine = [...artifacts.values()].sort((a, b) => a.name.localeCompare(b.name)).filter((a, k) => k % n === i);
  const deadline = Date.now() + Number(args.minutes || 240) * 60000, repertoire = loadRepertoire(), sf = engine(), out = {};
  let next = 0, games = 0, kept = 0, rejected = 0, none = 0, failed = 0;
  const entries = [], sources = {};
  const queue = [], fetchOne = () => { if (next < mine.length) { const a = mine[next++]; queue.push(download(a.id).then(record => ({record, a}), e => { failed++; return {record: null, a}; })); } };
  for (let k = 0; k < 8; k++) fetchOne();
  while (queue.length && Date.now() < deadline) {
    const {record, a} = await queue.shift(); fetchOne();
    if (!record?.playerColor) continue;
    let entry; try { entry = packEntry(record, repertoire); } catch { failed++; continue; }
    games++;
    const cards = [];
    for (const c of entry.cards || []) {
      if (c.k !== 'prise') { cards.push(c); continue; }
      let v = null; try { v = await verifyPrise(sf, c); } catch { v = null; }
      out[entry.id + ':' + c.p] = {f: c.f, v};
      if (v == null) { rejected++; continue; }
      if (c.x.length) kept++; else none++;
      cards.push({...c, v});
    }
    // The light entry the pack keeps for Taket!cs (so the pack does not download this game again).
    if (entry.cv === CARDS_VERSION) { entries.push({id: entry.id, playerColor: entry.playerColor, timeControl: entry.timeControl, headers: {Date: entry.headers.Date, UTCDate: entry.headers.UTCDate, UTCTime: entry.headers.UTCTime, White: entry.headers.White, Black: entry.headers.Black}, cv: entry.cv, cards, light: 1}); sources[entry.id] = a.created_at; }
  }
  fs.mkdirSync('verify', {recursive: true});
  fs.writeFileSync('verify/tk-verify.json', JSON.stringify({version: VERIFY_VERSION, cv: CARDS_VERSION, shard: `${i}/${n}`, results: out, entries, sources}));
  console.log(`VERIFY shard ${i}/${n}: ${games} of ${mine.length} games · kept ${kept} with a free piece, ${none} with nothing free · rejected ${rejected} · failed ${failed}${Date.now() >= deadline ? ' · stopped at the time limit' : ''}`);
}
else if (command === 'archive') {
  // Builds the archive (lib/archive.mjs) for shard i/n of the saved results, on several machines at once:
  // downloads every game-<id> result not in records-archive yet. Writes archive/records-archive-part.json;
  // the pack merges the parts into records-archive.
  const api = path => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json'}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const download = async id => { for (let attempt = 0; ; attempt++) { let r; try { r = await api('/actions/artifacts/' + id + '/zip'); } catch { r = {ok: false, status: 0}; } if (r.ok) return JSON.parse(unzip(Buffer.from(await r.arrayBuffer()))); if (attempt >= 7) throw Error('artifact ' + id + ': ' + r.status); await new Promise(res => setTimeout(res, 15000 * 2 ** Math.min(attempt, 5))); } };
  const artifacts = new Map();
  for (let page = 1; ; page++) {
    let r;
    for (let attempt = 0; ; attempt++) { try { r = await api(`/actions/artifacts?per_page=100&page=${page}`); } catch { r = {ok: false, status: 0}; } if (r.ok || attempt >= 8) break; await new Promise(res => setTimeout(res, 30000 * 2 ** Math.min(attempt, 3))); }
    if (!r.ok) { console.log(`ARCHIVE NOT BUILT: the list of results could not be read (${r.status})`); process.exit(1); }
    const list = (await r.json()).artifacts || [];
    for (const a of list) if (!a.expired && (!artifacts.has(a.name) || a.created_at > artifacts.get(a.name).created_at)) artifacts.set(a.name, a);
    if (list.length < 100) break;
  }
  let have = emptyArchive();
  if (artifacts.get('records-archive')) { try { have = await download(artifacts.get('records-archive').id); } catch (e) { console.log('records-archive not read: ' + e.message); } }
  const [i, n] = String(args.shard || '0/1').split('/').map(Number), part = emptyArchive();
  const mine = [...artifacts.values()].filter(a => a.name.startsWith('game-')).sort((a, b) => a.name.localeCompare(b.name)).filter((_, k) => k % n === i)
    .filter(a => !(isArchive(have) && have.z[a.name.slice(5)] && have.at[a.name.slice(5)] === a.created_at));
  let next = 0, done = 0, failed = 0; const started = Date.now();
  await Promise.all(Array.from({length: 8}, async () => { while (next < mine.length) { const a = mine[next++];
    try { const record = await download(a.id); if (record?.id === a.name.slice(5)) { putRecord(part, record.id, record, a.created_at); done++; } else failed++; } catch (e) { failed++; console.log(a.name.slice(0, 17) + ': ' + e.message); }
    if ((done + failed) % 250 === 0) console.log(`  ${done + failed} of ${mine.length} · ${Math.round((Date.now() - started) / 60000)} min`); } }));
  fs.mkdirSync('archive', {recursive: true});
  const text = JSON.stringify(part); fs.writeFileSync('archive/records-archive-part.json', text);
  console.log(`ARCHIVE shard ${i}/${n}: ${done} of ${mine.length} results · failed ${failed} · ${(text.length / 1048576).toFixed(0)} MB · ${Math.round((Date.now() - started) / 60000)} min`);
  process.exit(0);
}
else if (command === 'facts') {
  // Engine facts (lib/facts.mjs) for the Taket!cs positions of every game that need the engine (en prise,
  // blunder check, defended still falls, winning move), shard i/n, best positions first, for --minutes.
  // Reads only the taketics-store (every game's cards) and position-facts: no game is downloaded.
  // Writes facts/facts-part.json; the pack merges every part into position-facts.
  const api = path => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json'}});
  const unzip = buffer => {
    let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
    const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
    return (method === 8 ? inflateRawSync(data) : data).toString('utf8');
  };
  const latest = async name => {
    for (let attempt = 0; ; attempt++) {
      const r = await api('/actions/artifacts?per_page=10&name=' + name);
      if (r.ok) { const a = ((await r.json()).artifacts || []).filter(x => !x.expired).sort((x, y) => y.created_at.localeCompare(x.created_at))[0]; if (!a) return null;
        const z = await api('/actions/artifacts/' + a.id + '/zip'); if (z.ok) return JSON.parse(unzip(Buffer.from(await z.arrayBuffer()))); }
      if (attempt >= 6) throw Error(name + ' could not be read');
      await new Promise(res => setTimeout(res, 30000 * 2 ** Math.min(attempt, 4)));
    }
  };
  const store = args.store ? JSON.parse(fs.readFileSync(args.store, 'utf8')) : await latest('taketics-store');
  if (!store) { console.log('FACTS NOT RUN: no taketics-store'); process.exit(1); }
  const have = args.facts ? fs.existsSync(args.facts) && JSON.parse(fs.readFileSync(args.facts, 'utf8')) : await latest('position-facts');
  const known = have?.version === FACTS_VERSION ? have.facts : {};
  // Best first: en prise with something to take, en prise with nothing, then the winning move, defended still
  // falls and blunder check, each by score. One search per position, whatever kinds share it.
  const RANK = {prise: 0, move: 2, guard: 3, check: 4}, seen = new Set(), list = [];
  for (const g of store.entries || []) if (g.cv === CARDS_VERSION) for (const c of g.cards || []) {
    if (!(c.k in RANK)) continue;
    const k = factKey(c.f); if (known[k] !== undefined || seen.has(k)) continue; seen.add(k);
    list.push({k, c, r: RANK[c.k] + (c.k === 'prise' && !c.x.length ? 1 : 0)});
  }
  list.sort((a, b) => a.r - b.r || b.c.s - a.c.s || a.k.localeCompare(b.k));
  const [i, n] = String(args.shard || '0/1').split('/').map(Number), mine = list.filter((_, j) => j % n === i);
  const deadline = Date.now() + Number(args.minutes || 60) * 60000, sf = engine(), out = {};
  let done = 0, failed = 0;
  for (const t of mine) {
    if (Date.now() >= deadline) break;
    try { const f = await factOf(sf, t.c.f); if (f && t.c.k === 'prise') await priseOf(sf, t.c, f); out[t.k] = f; done++; } catch { failed++; sf.rootKey = null; }
  }
  sf.fail(new DOMException('Facts finished.', 'AbortError'));
  fs.mkdirSync('facts', {recursive: true});
  fs.writeFileSync('facts/facts-part.json', JSON.stringify({version: FACTS_VERSION, shard: `${i}/${n}`, facts: out}));
  const by = k => mine.filter(t => t.c.k === k).length;
  console.log(`FACTS shard ${i}/${n}: ${done} of ${mine.length} positions (all shards ${list.length} without facts; en prise ${by('prise')}, winning move ${by('move')}, defended ${by('guard')}, blunder check ${by('check')}) · failed ${failed}${done + failed < mine.length ? ' · stopped at the time limit' : ''}`);
  process.exit(0);
}
else if (command === 'census') {
  // Read-only: Taket!cs positions per level in the store (every analyzed game), as the phone's Rounds would
  // take them (kind, size of the position), with and without a target. Writes nothing.
  const api = path => fetch('https://api.github.com/repos/' + process.env.GITHUB_REPOSITORY + path, {headers: {Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json'}});
  let store = null;
  for (let page = 1; !store; page++) {
    const list = (await (await api(`/actions/artifacts?per_page=100&page=${page}`)).json()).artifacts || [];
    store = list.filter(a => a.name === 'taketics-store' && !a.expired).sort((a, b) => b.created_at.localeCompare(a.created_at))[0] || null;
    if (list.length < 100) break;
  }
  if (!store) { console.log('CENSUS no taketics-store'); process.exit(1); }
  const buffer = Buffer.from(await (await api('/actions/artifacts/' + store.id + '/zip')).arrayBuffer());
  let at = buffer.length - 22; while (at >= 0 && buffer.readUInt32LE(at) !== 0x06054b50) at--;
  const central = buffer.readUInt32LE(at + 16), method = buffer.readUInt16LE(central + 10), size = buffer.readUInt32LE(central + 20), local = buffer.readUInt32LE(central + 42);
  const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28), data = buffer.subarray(start, start + size);
  const {entries} = JSON.parse((method === 8 ? inflateRawSync(data) : data).toString('utf8'));
  const {LEVELS, kindsOf} = await import('./lib/taketics.mjs');
  const cards = entries.filter(g => g.cv === CARDS_VERSION).flatMap(g => g.cards || []);
  const suits = (level, c) => kindsOf(level).includes(c.k) && (c.k === 'count' || c.k === 'move' || c.x.length <= (c.k === 'prise' || c.k === 'guard' ? 3 : 4));
  console.log(`CENSUS store ${store.created_at} · ${entries.length} games, ${entries.filter(g => g.cv === CARDS_VERSION).length} with current cards · ${cards.length} cards`);
  // The cap: per game, kind and side to move (t), the best 4 with a target are kept. How many games reach it?
  for (const k of ['prise', 'loose', 'count', 'check', 'guard', 'move']) {
    let full = 0, any = 0, prio = 0;
    for (const g of entries) for (const t of ['t', 'a']) { const n = (g.cards || []).filter(c => c.k === k && c.t === t && c.x.length).length; if (n) any++; if (n >= 4) full++; }
    prio = cards.filter(c => c.k === k && c.x.length && c.r).length;
    console.log(`CENSUS cap ${k}: ${any} game sides with a target, ${full} at the cap of 4 · ${prio} positions from a real blunder (r)`);
  }
  for (let level = 1; level <= 7; level++) {
    const ok = cards.filter(c => suits(level, c)), games = new Set();
    for (const g of entries) if ((g.cards || []).some(c => suits(level, c))) games.add(g.id);
    console.log(`CENSUS level ${level} ${LEVELS[level].name}: ${ok.length} positions (${ok.filter(c => c.x.length).length} with something to find, ${ok.filter(c => !c.x.length).length} where the answer is none) from ${games.size} games`);
  }
}
else if (command === 'report') {
  // Human-readable dump of one record (classification, evaluations, best moves, accuracy).
  const record = JSON.parse(fs.readFileSync(args.record || 'record.json', 'utf8'));
  const rows = compareOpening(record, loadRepertoire(), record.playerColor).rows, book = new Set();
  for (const r of rows) { if (!r.matched) break; book.add(r.ply); }
  setBook(record.id, book);
  const s = summary(record), h = record.headers;
  console.log(`${h.White} (${h.WhiteElo}) - ${h.Black} (${h.BlackElo}) ${h.Result} ${h.Date} ${h.TimeControl} ${h.Link || ''}`);
  const san = (i, code) => { try { return new Chess(record.moves[i].before).move({from: code.slice(0, 2), to: code.slice(2, 4), promotion: code[4]}).san; } catch { return code; } };
  record.moves.forEach((m, i) => {
    const r = record.results[i]; if (!isUsableResult(r)) return console.log(`${i + 1} ${m.san} -- not analyzed`);
    const sign = m.color === 'w' ? 1 : -1, g = classifyMove(record, i, r);
    console.log(`R ${i + 1}\t${m.before.split(' ')[5]}${m.color === 'w' ? '.' : '...'}${m.san}\t${g.label}\tloss ${r.loss.toFixed(1)}\tafter ${formatScore(r.played.score, sign)}\tbest ${san(i, r.best.pv[0])} ${formatScore(r.best.score, sign)}\twin ${expected(r.played.score).toFixed(1)}/${expected(r.best.score).toFixed(1)}${r.practice ? '\tgood ' + r.practice.accepted.map(a => a.san).join(',') : ''}\t${rows[i]?.label || ''}`);
  });
  for (const c of ['w', 'b']) console.log(`S ${c} accuracy ${s.stats[c].accuracy?.toFixed(1)} acpl ${s.stats[c].acpl?.toFixed(0)} ${JSON.stringify(s.stats[c].counts)}`);
}
else if (command === 'deep') {
  // Stored records (--records dir) or one (--record file): the deep recheck, until --minutes run out.
  const files = args.record ? [args.record] : fs.readdirSync(args.records || 'stored').filter(f => f.endsWith('.json')).map(f => `${args.records || 'stored'}/${f}`);
  const out = args.out || 'records', deadline = Date.now() + Number(args.minutes || 270) * 60000;
  fs.mkdirSync(out, {recursive: true});
  const sf = engine(), started = Date.now();
  let done = 0, plies = 0, skipped = 0;
  try {
    for (const f of files) {
      const record = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (record.deep?.v === DEEP_VERSION) { skipped++; continue; }
      if (Date.now() > deadline) break;
      console.log(`G ${record.headers.White} - ${record.headers.Black} ${record.headers.Date}`);
      const r = await deepRecheck(record, {sf, deadline});
      if (!r.done) break;
      plies += r.changes.length; done++;
      if (args.processed) fs.appendFileSync(args.processed, 'game-' + record.id + '\n');
      if (!r.changes.length) continue; // nothing to save: the stored record stays as it is
      record.analysisStatus = summary(record).complete ? 'Analyzed' : 'Analysis error';
      fs.writeFileSync(`${out}/${record.id}.json`, JSON.stringify(record));
    }
  } finally { sf.fail(new DOMException('Analysis finished.', 'AbortError')); }
  console.log(`DEEP ${done} records, ${plies} plies, ${skipped} already done, ${files.length - done - skipped} left, ${Math.round((Date.now() - started) / 60000)} min`);
}
else if (command === 'probe') {
  // Depth study: re-evaluate chosen moves of a stored record with growing node budgets.
  const record = JSON.parse(fs.readFileSync(args.record || 'record.json', 'utf8'));
  const plies = String(args.plies).split(',').map(Number), budgets = String(args.nodes || '600000,5000000,30000000,100000000').split(',').map(Number);
  const sf = engine();
  sf.hash = Number(args.hash || 1024);
  try {
    for (const p of plies) {
      const i = p - 1, m = record.moves[i], sign = m.color === 'w' ? 1 : -1;
      for (const nodes of budgets) {
        sf.rootKey = null;
        const t = Date.now(), c = await compareCandidates(sf, record, i, [m.uci], nodes), played = c.scores.get(m.uci), d = c.compared.lines[0];
        const sanBest = new Chess(m.before).move({from: c.best.pv[0].slice(0, 2), to: c.best.pv[0].slice(2, 4), promotion: c.best.pv[0][4]}).san;
        const lossV = expected(c.best.score) - expected(played.score);
        console.log(`P ${p}\t${m.san}\t${(nodes / 1e6).toFixed(1)}M\tdepth ${d.depth}\tbest ${sanBest} ${formatScore(c.best.score, sign)}\tplayed ${formatScore(played.score, sign)}\tloss ${lossV.toFixed(1)}\t${((Date.now() - t) / 1000).toFixed(0)}s`);
      }
    }
  } finally { console.log('engine', sf.identity); sf.fail(new DOMException('done', 'AbortError')); }
}

else if (command === 'refine') {
  const record = await withChessDB(JSON.parse(fs.readFileSync(args.record || 'record.json', 'utf8')));
  if (args.engine && fs.existsSync(args.engine)) {
    // The first saved record holds the original Stockfish scores.
    const engine = JSON.parse(fs.readFileSync(args.engine, 'utf8'));
    engine.results.forEach((r, i) => { if (r?.best && r.evalSource !== 'chessdb' && record.results[i]?.evalSource === 'chessdb') record.results[i].engineScores = {best: r.best.score, played: r.played?.score, loss: r.loss, bestMove: r.best.pv?.[0]}; });
  }
  fs.writeFileSync(args.out || 'record.json', JSON.stringify(record));
  console.log(`${record.headers.White} - ${record.headers.Black}: ${record.chessdb?.replaced ?? 0} positions from ChessDB`);
}
else if (command === 'chessdb') {
  // Coverage study: which positions of a stored record ChessDB knows, and how its scores compare.
  const {queryAll, lookup} = await import('./lib/chessdb.mjs');
  const record = JSON.parse(fs.readFileSync(args.record || 'record.json', 'utf8')), h = record.headers;
  console.log(`G ${h.White} - ${h.Black} ${h.Date}`);
  let known = 0, both = 0, changed = 0;
  for (let i = 0; i < record.moves.length; i++) {
    const m = record.moves[i], r = record.results[i], entry = await queryAll(m.before), hit = lookup(entry, m.uci);
    if (entry.known) known++;
    if (!hit?.played) { console.log(`C ${i + 1}\t${m.san}\t${entry.known ? 'known, played move missing' : 'unknown ' + (entry.status || '')}`); continue; }
    both++;
    const sign = m.color === 'w' ? 1 : -1, dbLoss = Math.max(0, expected(hit.best.score) - expected(hit.played.score));
    const ours = isUsableResult(r) ? r.loss : null, grade = v => v === null ? '-' : v < 2 ? 'Exc' : v < 5 ? 'Good' : v < 10 ? 'Inacc' : v < 20 ? 'Mist' : 'Blun';
    if (ours !== null && grade(ours) !== grade(dbLoss)) changed++;
    console.log(`C ${i + 1}\t${m.san}\tdb best ${hit.best.san} ${formatScore(hit.best.score, sign)} played ${formatScore(hit.played.score, sign)} loss ${dbLoss.toFixed(1)} ${grade(dbLoss)}\tours best ${r?.best ? formatScore(r.best.score, sign) : '-'} played ${r?.played ? formatScore(r.played.score, sign) : '-'} loss ${ours?.toFixed(1)} ${grade(ours)}`);
  }
  console.log(`CS ${h.White} - ${h.Black}: ${record.moves.length} plies, known ${known}, played move scored ${both}, grade band changes ${changed}`);
}
