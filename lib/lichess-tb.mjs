// Exact mate distances in endgames of 7 pieces or fewer, from the Lichess tablebase (DTM where the
// tablebase has it). ChessDB's tablebase gives distance to zeroing, not to mate, so it cannot count mates.
const BASE = process.env.LICHESS_TB_URL || 'https://tablebase.lichess.ovh/standard';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let last = 0, shown = false, source = null;
// Tests answer from a frozen snapshot instead of the network.
export function useSource(fn) { source = fn; }
export async function probe(fen, {log = () => {}} = {}) {
  if (source) return source(fen);
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = 150 - (Date.now() - last); if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const r = await fetch(`${BASE}?fen=${encodeURIComponent(fen)}`, {headers: {'User-Agent': 'chessophy-review-analyzer'}});
      if (r.status === 429) { await sleep(60000); continue; }
      if (!r.ok) return null;
      const data = await r.json();
      if (!shown) { shown = true; log('lichess tablebase sample: ' + JSON.stringify(data).slice(0, 600)); }
      return data;
    } catch { await sleep(2000); }
  }
  return null;
}
// A move's mate score for the player who makes it (the app's convention: mate n = mates in n moves,
// counting this one; -n = is mated after n moves of the opponent). The move entries describe the
// position after the move, from the opponent's side: 'loss' means the mover wins.
export function moveMate(m) {
  if (m?.dtm === null || m?.dtm === undefined) return null;
  const d = Math.abs(m.dtm);
  if (m.category === 'loss') return {type: 'mate', value: Math.ceil((d + 1) / 2)};
  if (m.category === 'win') return {type: 'mate', value: -Math.max(1, Math.ceil(d / 2))};
  return null;
}
// Exact mate scores of the best move and of the played move, or null when the tablebase has no mate
// distance for this position (a draw, or no DTM for this material).
export async function exactMate(fen, uci, opts) {
  const data = await probe(fen, opts);
  if (!data?.moves?.length) return null;
  const scored = data.moves.map(m => ({uci: m.uci, san: m.san, score: moveMate(m)}));
  const played = scored.find(m => m.uci === uci);
  if (!played?.score || scored.some(m => !m.score && !['draw', 'cursed-win', 'blessed-loss'].includes(data.moves.find(x => x.uci === m.uci)?.category))) return null;
  const rank = s => !s ? 0 : s.value > 0 ? 1e6 - s.value : -1e6 - s.value;
  const best = scored.reduce((a, b) => rank(b.score) > rank(a.score) ? b : a);
  if (!best.score) return null;
  return {best, played};
}

// Exact mate scores of every move of a position (uci -> score), or null when the tablebase gives no
// mate distances here. Drawn moves are left out (the ChessDB draw stays).
export async function exactScores(fen, opts) {
  const data = await probe(fen, opts);
  if (!data?.moves?.length) return null;
  const map = new Map();
  for (const m of data.moves) { const s = moveMate(m); if (s) map.set(m.uci, s); }
  const decisive = data.moves.filter(m => m.category === 'win' || m.category === 'loss');
  return decisive.length && decisive.every(m => map.has(m.uci)) ? map : null;
}
