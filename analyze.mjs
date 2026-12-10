// Cloud analysis for Chessophy Review. Runs only when the owner asks for it
// (Review button or a one-off backfill) and writes one record per game into
// a workflow artifact named game-<id>; the Review preview downloads it.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {importPGNs} from './lib/game.mjs';
import {UciEngine, PROFILES} from './lib/uci.mjs';
import {analyzeMove, practiceSet} from './lib/pipeline.mjs';
import {createRepertoire} from './lib/repertoire.mjs';
import {summary, isUsableResult} from './lib/scoring.mjs';
import {NativeWorker} from './lib/native-worker.mjs';

export const OWNER = 'grandon13';
export const PRACTICE_THRESHOLD = 5; // Inaccuracy or worse by the owner.
const args = Object.fromEntries(process.argv.slice(3).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1]] : null).filter(Boolean));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function loadRepertoire() {
  const raw = fs.readFileSync(new URL('./data/practice-cards.json', import.meta.url), 'utf8');
  return createRepertoire(JSON.parse(raw), sha(raw));
}

export async function parseOwnerGame(pgn) {
  const {games, errors} = await importPGNs(pgn, OWNER);
  if (!games.length) throw Error('Invalid PGN: ' + (errors[0]?.message || 'no game'));
  const game = games[0];
  if (!game.playerColor) throw Error('Only games played by ' + OWNER + ' are analyzed.');
  return game;
}

export function engine() {
  const file = process.env.STOCKFISH || 'stockfish';
  const e = new UciEngine({workerFactory: () => new NativeWorker(file), threads: Number(process.env.THREADS || 2), hash: 256, timeout: 240000, engineBuild: 'native'});
  try { e.provenance = {binarySha256: sha(fs.readFileSync(file))}; } catch { e.provenance = {}; }
  return e;
}

export async function analyzeGame(pgn, {shard = 0, shards = 1, log = console.log} = {}) {
  const game = await parseOwnerGame(pgn), repertoire = loadRepertoire(), sf = engine(), profile = PROFILES.cloud;
  const results = Array(game.moves.length).fill(null), started = Date.now();
  try {
    for (let i = shard; i < game.moves.length; i += shards) {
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
  record.cloudAnalysis = {complete: s.complete, engine: parts[0]?.engine, profile: PROFILES.cloud.id, shards: parts.length,
    seconds: Math.max(...parts.map(p => p.seconds)), runId: process.env.GITHUB_RUN_ID || null, finishedAt: new Date().toISOString()};
  if (!s.complete) record.cloudAnalysis.missing = results.map((r, i) => isUsableResult(r) ? null : i).filter(i => i !== null);
  return record;
}

// ---- Providers: only the owner's completed public games since a date.
async function getJSON(url, accept = 'application/json') {
  const r = await fetch(url, {headers: {Accept: accept, 'User-Agent': 'chessophy-review-analyzer'}});
  if (!r.ok) throw Error(url + ' → ' + r.status);
  return accept.includes('ndjson') ? (await r.text()).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : r.json();
}
export async function ownerGamesSince(since) {
  const from = Date.parse(since + 'T00:00:00Z'), pgns = [];
  const index = await getJSON(`https://api.chess.com/pub/player/${OWNER}/games/archives`);
  for (const archive of index.archives) {
    const [y, m] = archive.split('/').slice(-2).map(Number);
    if (Date.UTC(y, m, 1) <= from) continue; // month ends before the start date
    const data = await getJSON(archive);
    pgns.push(...data.games.filter(g => g.rules === 'chess' && g.end_time * 1000 >= from && g.pgn).map(g => g.pgn));
  }
  const lichess = await getJSON(`https://lichess.org/api/games/user/${OWNER}?since=${from}&pgnInJson=true&clocks=true&evals=false&opening=true&ongoing=false`, 'application/x-ndjson');
  pgns.push(...lichess.filter(g => !['created', 'started'].includes(g.status) && g.pgn).map(g => g.pgn));
  return pgns;
}

// ---- CLI
const command = process.argv[2];
if (command === 'game') {
  const pgn = args['pgn-file'] ? fs.readFileSync(args['pgn-file'], 'utf8') : Buffer.from(process.env.PGN_B64 || '', 'base64').toString('utf8');
  const part = await analyzeGame(pgn, {shard: Number(args.shard || 0), shards: Number(args.shards || 1)});
  fs.writeFileSync(args.out || 'part.json', JSON.stringify(part));
  console.log(`shard ${part.shard + 1}/${part.shards} done in ${part.seconds}s`);
} else if (command === 'merge') {
  const pgn = args['pgn-file'] ? fs.readFileSync(args['pgn-file'], 'utf8') : Buffer.from(process.env.PGN_B64 || '', 'base64').toString('utf8');
  const game = await parseOwnerGame(pgn);
  const parts = fs.readdirSync(args.dir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(args.dir + '/' + f, 'utf8')));
  if (parts.some(p => p.id !== game.id)) throw Error('Shard does not belong to this game.');
  const record = mergeShards(game, parts);
  fs.writeFileSync(args.out || 'record.json', JSON.stringify(record));
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `game_id=${game.id}\n`);
  console.log(`game ${game.id.slice(0, 12)} ${record.analysisStatus} · ${record.cloudAnalysis.seconds}s`);
  if (!record.cloudAnalysis.complete) process.exitCode = 1;
} else if (command === 'pending') {
  // Owner games since a date, one line each: <game id> <base64 PGN>. The workflow skips ids that already have a result.
  const pgns = await ownerGamesSince(args.since || '2026-12-01'), lines = [];
  for (const pgn of pgns) { try { const g = await parseOwnerGame(pgn); lines.push(g.id + ' ' + Buffer.from(pgn).toString('base64')); } catch (e) { console.error(e.message); } }
  fs.writeFileSync(args.out || 'pending.txt', lines.join('\n') + (lines.length ? '\n' : ''));
  console.log(`${pgns.length} games since ${args.since || '2026-12-01'}`);
}
