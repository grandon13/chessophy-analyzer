// ChessDB (chessdb.cn): the primary source of evaluations for Review.
// Scores are centipawns for the side to move, like UCI scores. Positions it
// does not know yet are queued; ChessDB analyses them within minutes.
import {Chess, atPosition, legalPV, moveObject} from './game.mjs';
import {expected, loss, grade, mateTransition, acceptDecision} from './scoring.mjs';
import {material} from './pipeline.mjs';
import {exactScores} from './lichess-tb.mjs';

const URL_BASE = process.env.CHESSDB_URL || 'https://www.chessdb.cn/cdb.php';
export const CHESSDB_POLICY = 'chessdb-first-v6';
// ChessDB's centipawn scale is compressed in clear positions. Fitted on 463 paired chess.com evaluations
// from 7 reviewed games (each game checked with the others' fit): cp * (1 + |cp|/2500);
// +1.00 -> +1.04, +3.00 -> +3.36, +5.00 -> +6.00, +10.00 -> +14.00.
export const calibrate = v => Math.round(v * (1 + Math.min(Math.abs(v), 1000) / 2500));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function toScore(value, note = '') {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v), sign = Math.sign(v) || 1;
  if (a >= 29000) return {type: 'mate', value: sign * Math.max(1, Math.ceil((30000 - a) / 2))};
  // Tablebase win (25000 minus plies to zeroing, not to mate): kept apart so Stockfish scores the ply.
  if (a >= 20000) return {type: 'cp', value: sign * 1000, tablebase: true};
  if (/\((W|D|L)-\d+\)/.test(note || '')) return {type: 'cp', value: v, tablebase: true}; // tablebase draw
  return {type: 'cp', value: calibrate(v), raw: v};
}
// The score of a move is minus the score of the position it leads to.
export const negate = s => s.type === 'mate' ? {type: 'mate', value: s.value > 0 ? -s.value : -s.value + 1} : {...s, value: -s.value};
const rankValue = s => s.type === 'mate' ? (s.value > 0 ? 1e6 - s.value : -1e6 - s.value) : s.value;

let last = 0, source = null, open = 0;
const waiting = [];
// Tests answer from a frozen snapshot instead of the network.
export function useSource(fn) { source = fn; }
// Up to IN_FLIGHT requests at once, started at least GAP ms apart (ChessDB answered 8 at once without refusals).
const IN_FLIGHT = 6, GAP = 80;
async function call(action, fen) {
  if (source) return source(action, fen);
  if (open >= IN_FLIGHT) await new Promise(r => waiting.push(r));
  open++;
  try {
    const wait = GAP - (Date.now() - last); last = Math.max(Date.now(), last + GAP); if (wait > 0) await sleep(wait);
    const r = await fetch(`${URL_BASE}?action=${action}&json=1&board=${encodeURIComponent(fen)}`, {headers: {'User-Agent': 'chessophy-review-analyzer'}});
    if (!r.ok) throw Error('HTTP ' + r.status);
    return await r.json();
  } finally { open--; waiting.shift()?.(); }
}
// Runs fn over items, `width` at a time.
export async function eachAtOnce(items, fn, width = IN_FLIGHT) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(width, items.length)}, async () => { while (next < items.length) { const k = next++; await fn(items[k], k); } }));
}
export async function queryAll(fen, {retries = 3} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const data = await call('queryall', fen);
      if (data.status === 'ok' && Array.isArray(data.moves)) {
        const moves = data.moves.map(m => ({uci: m.uci, san: m.san, score: toScore(m.score, m.note), rank: m.rank, note: m.note})).filter(m => m.score)
          .sort((a, b) => rankValue(b.score) - rankValue(a.score));
        return {known: moves.length > 0, moves};
      }
      if (data.status === 'rate limit exceeded') throw Error('rate limit');
      return {known: false, moves: [], status: data.status};
    } catch (error) {
      if (attempt >= retries) return {known: false, moves: [], status: 'error: ' + error.message};
      await sleep(1500 * (attempt + 1));
    }
  }
}
export async function queryPV(fen) {
  try { const data = await call('querypv', fen); return data.status === 'ok' && Array.isArray(data.pv) ? data.pv : null; }
  catch { return null; }
}
export async function queue(fen) { try { await call('queue', fen); } catch {} }

export function lookup(entry, playedUci) {
  if (!entry?.known) return null;
  return {best: entry.moves[0], played: entry.moves.find(m => m.uci === playedUci) || null};
}

// Score of one move: from the position's move list, else minus the best score
// of the position the move leads to.
async function moveScore(entry, fen, uci) {
  const listed = entry.moves.find(m => m.uci === uci);
  if (listed) return listed.score;
  const board = new Chess(fen);
  try { board.move(moveObject(uci)); } catch { return null; }
  if (board.isCheckmate()) return {type: 'mate', value: 1};
  if (board.isStalemate() || board.isInsufficientMaterial()) return {type: 'draw', value: 0};
  const child = await queryAll(board.fen());
  return child.known ? negate(child.moves[0].score) : null;
}

function practiceFrom(entry, best, base) {
  const accepted = [], rejected = [];
  for (const x of entry.moves) { const d = acceptDecision(best.score, x.score, base.tolerance || 4); if (d.uncertain) continue; (d.accepted ? accepted : rejected).push(x); }
  const known = new Set(entry.moves.map(x => x.uci));
  // The solution shows the five best good moves; other good moves are checked on the phone if played.
  return {...base, source: 'chessdb', accepted: accepted.slice(0, 5).map(x => ({uci: x.uci, san: x.san})),
    rejected: [...new Set([...rejected.map(x => x.uci), ...(base.rejected || []).filter(u => !known.has(u))])],
    near: [...new Set([...accepted.slice(5).map(x => x.uci), ...(base.near || []).filter(u => !known.has(u))])]};
}

// A complete Review result for one ply from ChessDB, or null while ChessDB
// cannot score the played move (and every prepared repertoire move).
export async function chessdbResult(game, i, {repertoire = null, color = game.playerColor, previous = null, practiceLoss = 5} = {}) {
  const m = game.moves[i], board = atPosition(game, i), legal = board.moves().length;
  const entry = await queryAll(m.before);
  if (!entry.known) return null;
  await exactEntry(entry, m.before);
  let playedScore = await moveScore(entry, m.before, m.uci);
  if (playedScore?.tablebase && pieceCount(m.before) <= 7) { const exact = entry.exact?.get(m.uci); if (exact) playedScore = exact; }
  // A move as good as the top move is a best move (ChessDB lists ties in any order).
  const tie = playedScore && entry.moves.find(x => x.uci === m.uci && rankValue(x.score) >= rankValue(entry.moves[0].score));
  const best = tie || entry.moves[0];
  if (!playedScore) return null;
  if (expected(playedScore) > expected(best.score) + 0.5) return null; // tree still settling
  const own = m.color === color, prepared = own && repertoire ? repertoire.lookup(m.before, color).allowed : [];
  const preparedValues = [];
  for (const p of prepared) { const s = await moveScore(entry, m.before, p.uci); if (!s) return null; preparedValues.push({score: s, pv: [p.uci], uci: p.uci, san: p.san, role: p.role}); }
  let bestPV = previous?.best?.pv?.[0] === best.uci ? previous.best.pv : null;
  if (!bestPV) { const pv = await queryPV(m.before); bestPV = pv?.[0] === best.uci ? pv : [best.uci]; }
  let playedPV = [m.uci];
  if (best.uci === m.uci) playedPV = bestPV;
  else { const pv = await queryPV(atPosition(game, i + 1).fen()); if (pv) playedPV = [m.uci, ...pv]; }
  const bestScore = rankValue(playedScore) > rankValue(best.score) ? playedScore : best.score;
  const value = loss(bestScore, playedScore), delta = preparedValues.length ? Math.max(...preparedValues.map(p => expected(p.score))) - expected(playedScore) : null;
  const line = (score, pv) => ({score, pv, depth: null, bound: null, requestId: 'chessdb'});
  const result = {ply: i, algorithm: CHESSDB_POLICY, profile: 'chessdb', scoreModel: 'lichess-logistic-clip1000-v1', source: 'cloud', evalSource: 'chessdb',
    best: line(bestScore, bestPV), played: line(playedScore, playedPV), loss: value, grade: grade(bestScore, playedScore, best.uci === m.uci, true),
    lines: entry.moves.slice(0, 5).map(x => line(x.score, x.uci === best.uci ? bestPV : x.uci === m.uci ? playedPV : [x.uci])),
    stable: true, verified: true, stabilityChecked: false, reviewPolicy: CHESSDB_POLICY, forced: legal === 1, tags: [mateTransition(bestScore, playedScore)].filter(Boolean),
    repertoire: prepared.length ? {version: repertoire.version, prepared: preparedValues, stable: true, delta} : null,
    searches: [], comparisonPolicy: 'ChessDB move list; unlisted moves scored from the resulting position',
    explanation: {bestLine: legalPV(game, i, bestPV), playedLine: legalPV(game, i, playedPV), material: material(board)}, timestamp: new Date().toISOString()};
  // Endgames of 7 pieces or fewer: the exact result of each move decides the grade (see classification).
  if (pieceCount(m.before) <= 7 && entry.moves.every(x => x.score.tablebase || x.score.type === 'mate')) {
    const b = outcome(entry.moves[0].score);
    result.tablebase = {best: b, played: outcome(playedScore), keep: entry.moves.filter(x => outcome(x.score) === b).map(x => x.uci), source: 'chessdb-tablebase', mates: entry.exact ? 'lichess-dtm' : null};
    if (RANK[result.tablebase.played] >= RANK[b]) result.loss = 0;
  }
  if (own && (value >= practiceLoss || (delta !== null && delta > 2))) {
    result.practice = {...practiceFrom(entry, best, {policy: 'practice-chessdb-v1', tolerance: 4, searches: []}),
      best: {uci: best.uci, san: best.san, line: legalPV(game, i, bestPV.slice(0, 10))}, timestamp: result.timestamp};
  }
  return result;
}

// Endgame tablebase (7 pieces or fewer): the exact result of the best move and of the played move,
// and every move that keeps the best result. Stockfish gives the numbers; this gives the verdict.
const TB_NOTE = /\((W|D|L)-\d+\)/;
const outcome = s => s.type === 'mate' ? (s.value > 0 ? 'win' : 'loss') : s.value > 0 ? 'win' : s.value < 0 ? 'loss' : 'draw';
export const pieceCount = fen => fen.split(' ')[0].replace(/[^a-zA-Z]/g, '').length;
export async function tablebaseVerdict(fen, uci) {
  if (pieceCount(fen) > 7) return null;
  const entry = await queryAll(fen);
  if (!entry.known || !entry.moves.every(m => TB_NOTE.test(m.note || '') || m.score.type === 'mate')) return null;
  const listed = entry.moves.find(m => m.uci === uci), played = listed ? listed.score : await moveScore(entry, fen, uci);
  if (!played) return null;
  const best = outcome(entry.moves[0].score);
  return {best, played: outcome(played), keep: entry.moves.filter(m => outcome(m.score) === best).map(m => m.uci), source: 'chessdb-tablebase'};
}
const RANK = {win: 2, draw: 1, loss: 0};
// Engine results of tablebase positions get the exact verdict: a move that keeps the best result loses
// nothing (and needs no practice); one that changes it loses 50 per step (win to draw, draw to loss).
export async function attachTablebase(record, {color = record.playerColor, log = () => {}} = {}) {
  let n = 0;
  for (let i = 0; i < record.moves.length; i++) {
    const r = record.results[i], m = record.moves[i];
    if (!r?.best || r.evalSource === 'chessdb' || r.tablebase || pieceCount(m.before) > 7) continue;
    const v = await tablebaseVerdict(m.before, m.uci);
    if (!v) continue;
    r.tablebase = v; n++;
    const steps = RANK[v.best] - RANK[v.played];
    if (steps <= 0) { r.loss = 0; if (r.practice) delete r.practice; }
    else r.loss = Math.max(r.loss, 50 * steps);
  }
  if (n) log(`tablebase verdicts: ${n} plies`);
  return n;
}

// Mates ChessDB cannot count: a move that checkmates is mate in 1, and in endgames of 7 pieces or fewer
// the Lichess tablebase gives the exact distance to mate where it has one (ChessDB's tablebase gives
// distance to zeroing, not to mate). The move list is then sorted again.
async function exactEntry(entry, fen) {
  for (const x of entry.moves) { const b = new Chess(fen); try { b.move(moveObject(x.uci)); if (b.isCheckmate()) x.score = {type: 'mate', value: 1}; } catch {} }
  if (pieceCount(fen) <= 7 && entry.moves.some(x => x.score.tablebase && x.score.value !== 0)) {
    const exact = await exactScores(fen);
    if (exact) { entry.exact = exact; for (const x of entry.moves) if (x.score.tablebase && x.score.value !== 0 && exact.get(x.uci)) x.score = exact.get(x.uci); }
  }
  entry.moves.sort((a, b) => rankValue(b.score) - rankValue(a.score));
}

// Queue every position of the game, then collect results until all are known
// or the wait runs out. Returns the results and the plies still missing.
export async function analyzeWithChessDB(game, {repertoire = null, waitMs = 10 * 60 * 1000, roundMs = 30000, log = () => {}} = {}) {
  const results = Array(game.moves.length).fill(null), started = Date.now();
  // Every position is queued first (ChessDB then re-examines it at once; reading without it gives older,
  // shallower scores), then read, several at a time.
  const fens = [...game.moves.map(m => m.before), atPosition(game, game.moves.length).fen()];
  await eachAtOnce(fens, queue);
  log(`queued ${fens.length} positions`);
  for (let round = 1; ; round++) {
    await eachAtOnce(results.map((r, i) => r ? null : i).filter(i => i !== null), async i => { results[i] = await chessdbResult(game, i, {repertoire}); });
    const missing = results.map((r, i) => r ? null : i).filter(i => i !== null);
    log(`round ${round}: ${results.length - missing.length}/${results.length} from ChessDB after ${Math.round((Date.now() - started) / 1000)}s`);
    if (!missing.length || Date.now() - started + roundMs > waitMs) return {results, missing, seconds: Math.round((Date.now() - started) / 1000)};
    await eachAtOnce(missing.map(i => game.moves[i].before), queue);
    await sleep(roundMs);
  }
}

// Re-save a stored record: every ply ChessDB can score is replaced; the
// engine scores stay in engineScores.
export async function refineRecord(record, {repertoire = null, log = () => {}} = {}) {
  let replaced = 0;
  for (let i = 0; i < record.moves.length; i++) {
    const r = record.results[i];
    if (r?.algorithm === CHESSDB_POLICY) continue;
    const next = await chessdbResult(record, i, {repertoire, previous: r});
    if (!next) continue;
    if (r?.engineScores) next.engineScores = r.engineScores;
    else if (r?.best && r.evalSource !== 'chessdb') next.engineScores = {best: r.best.score, played: r.played?.score, loss: r.loss, bestMove: r.best.pv?.[0]};
    record.results[i] = next; replaced++;
    log(`ply ${i + 1} ${record.moves[i].san}: ${r?.loss?.toFixed(1) ?? '-'} → ChessDB ${next.loss.toFixed(1)}`);
  }
  record.chessdb = {replaced, policy: CHESSDB_POLICY, at: new Date().toISOString()};
  return record;
}
