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
