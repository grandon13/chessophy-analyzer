// ChessDB (chessdb.cn) cloud database: deep, backed-up evaluations for known
// positions. Scores are centipawns for the side to move, like UCI scores.
const URL_BASE = 'https://www.chessdb.cn/cdb.php';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function toScore(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v), sign = Math.sign(v) || 1;
  if (a >= 29000) return {type: 'mate', value: sign * Math.max(1, Math.ceil((30000 - a) / 2))};
  if (a >= 20000) return {type: 'cp', value: sign * 1000}; // tablebase win
  return {type: 'cp', value: v};
}

const rankValue = s => s.type === 'mate' ? (s.value > 0 ? 1e6 - s.value : -1e6 - s.value) : s.value;

let last = 0;
export async function queryAll(fen, {retries = 3} = {}) {
  for (let attempt = 0; ; attempt++) {
    const wait = 250 - (Date.now() - last); if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const r = await fetch(`${URL_BASE}?action=queryall&json=1&board=${encodeURIComponent(fen)}`, {headers: {'User-Agent': 'chessophy-review-analyzer'}});
      if (!r.ok) throw Error('HTTP ' + r.status);
      const data = await r.json();
      if (data.status === 'ok' && Array.isArray(data.moves)) {
        const moves = data.moves.map(m => ({uci: m.uci, san: m.san, score: toScore(m.score), rank: m.rank, note: m.note})).filter(m => m.score)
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

// Best and played move scores for one position, when ChessDB has both.
export function lookup(entry, playedUci) {
  if (!entry?.known) return null;
  const best = entry.moves[0], played = entry.moves.find(m => m.uci === playedUci);
  return {best, played: played || null};
}

export async function queryPV(fen) {
  const wait = 250 - (Date.now() - last); if (wait > 0) await sleep(wait);
  last = Date.now();
  try {
    const r = await fetch(`${URL_BASE}?action=querypv&json=1&board=${encodeURIComponent(fen)}`, {headers: {'User-Agent': 'chessophy-review-analyzer'}});
    const data = await r.json();
    return data.status === 'ok' && Array.isArray(data.pv) ? data.pv : null;
  } catch { return null; }
}

// Replace a record's engine scores with ChessDB scores wherever ChessDB knows
// the position and scores the played move. Lines, loss, grade and the Learn
// answers follow the new scores; positions ChessDB does not know keep the engine.
export async function refineRecord(record, {legalPV, grade, loss, acceptDecision, mateTransition, log = () => {}}) {
  let replaced = 0;
  for (let i = 0; i < record.moves.length; i++) {
    const m = record.moves[i], r = record.results[i];
    if (!r?.best || !r?.played) continue;
    const entry = await queryAll(m.before), hit = lookup(entry, m.uci);
    if (!hit?.played) continue;
    let bestPV = r.best.pv;
    if (hit.best.uci !== r.best.pv?.[0]) { const pv = await queryPV(m.before); bestPV = pv?.[0] === hit.best.uci ? pv : [hit.best.uci]; }
    let playedPV = r.played.pv?.[0] === m.uci ? r.played.pv : [m.uci];
    if (hit.best.uci === m.uci) playedPV = bestPV;
    const best = {...r.best, score: hit.best.score, pv: bestPV, bound: null}, played = {...r.played, score: hit.played.score, pv: playedPV, bound: null};
    const value = loss(best.score, played.score);
    const next = {...r, best, played, loss: value, grade: grade(best.score, played.score, hit.best.uci === m.uci, true), stable: true,
      lines: entry.moves.slice(0, 5).map(x => ({score: x.score, pv: x.uci === hit.best.uci ? bestPV : [x.uci], depth: null, bound: null})),
      tags: [mateTransition(best.score, played.score)].filter(Boolean),
      evalSource: 'chessdb', engineScores: {best: r.best.score, played: r.played.score, loss: r.loss, bestMove: r.best.pv?.[0]},
      explanation: {...r.explanation, bestLine: legalPV(record, i, bestPV), playedLine: legalPV(record, i, playedPV)},
      timestamp: new Date().toISOString()};
    if (r.practice || (m.color === record.playerColor && value >= 5)) {
      const base = r.practice || {policy: 'practice-chessdb-v1', tolerance: 4, accepted: [], near: [], rejected: [], best: {}, searches: []};
      const accepted = [], rejected = [];
      for (const x of entry.moves) { const d = acceptDecision(hit.best.score, x.score, base.tolerance || 4); if (d.uncertain) continue; (d.accepted ? accepted : rejected).push(x); }
      const known = new Set(entry.moves.map(x => x.uci));
      next.practice = {...base, source: 'chessdb', accepted: accepted.map(x => ({uci: x.uci, san: x.san})),
        rejected: [...new Set([...rejected.map(x => x.uci), ...base.rejected.filter(u => !known.has(u))])],
        near: base.near.filter(u => !known.has(u)), best: {...base.best, uci: hit.best.uci, san: hit.best.san, line: legalPV(record, i, bestPV.slice(0, 10))}};
    }
    record.results[i] = next; replaced++;
    log(`ply ${i + 1} ${m.san}: engine loss ${r.loss.toFixed(1)} → ChessDB ${value.toFixed(1)}`);
  }
  record.chessdb = {replaced, at: new Date().toISOString()};
  return record;
}
