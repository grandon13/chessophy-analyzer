// Book moves: opening theory for both sides, as chess.com marks it. A move is Book while every move
// before it was Book and the position it reaches occurs in at least MIN_GAMES games of the Lichess
// masters database. Checked against 7 chess.com reviews: it reproduces every Book mark.
export const BOOK_SOURCE = 'lichess-masters', MIN_GAMES = 50;
export function bookPlies(game, count) {
  const plies = [];
  for (const [ply, m] of game.moves.entries()) { const n = count(m.after); if (!(n >= MIN_GAMES)) break; plies.push(ply); }
  return plies;
}

// Masters-database counts, one request per position (cached for the run), until the game leaves theory.
const URL_MASTERS = process.env.MASTERS_URL || 'https://explorer.lichess.ovh/masters', seen = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let last = 0;
async function mastersCount(fen) {
  const k = fen.split(' ').slice(0, 4).join(' ');
  if (seen.has(k)) return seen.get(k);
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = 1000 - (Date.now() - last); if (wait > 0) await sleep(wait);
    last = Date.now();
    try {
      const r = await fetch(`${URL_MASTERS}?moves=0&topGames=0&fen=${encodeURIComponent(fen)}`, {headers: {'User-Agent': 'chessophy-review-analyzer'}});
      if (r.status === 429) { await sleep(60000); continue; }
      if (!r.ok) return null;
      const d = await r.json(), n = (d.white || 0) + (d.draws || 0) + (d.black || 0);
      seen.set(k, n); return n;
    } catch { await sleep(2000); }
  }
  return null;
}
// The game's Book plies, or null when the database could not be reached (the record keeps no Book).
export async function mastersBook(game) {
  const counts = new Map();
  for (const m of game.moves) { const n = await mastersCount(m.after); if (n === null) return null; counts.set(m.after, n); if (n < MIN_GAMES) break; }
  return {source: BOOK_SOURCE, minGames: MIN_GAMES, plies: bookPlies(game, fen => counts.get(fen))};
}
