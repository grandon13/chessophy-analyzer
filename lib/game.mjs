import { Chess } from 'chess.js';

export { Chess };
export const ALGORITHM = 'review-0.3.0';
export const uci = move => move.from + move.to + (move.promotion || '');
export const moveObject = code => ({from: code.slice(0, 2), to: code.slice(2, 4), ...(code[4] ? {promotion: code[4]} : {})});
export function positionKey(fen) { return new Chess(fen).fen().split(' ').slice(0, 4).join(' '); }
export function atPosition(game, ply) {
  const board = new Chess(game.initialFen);
  for (let i = 0; i < ply; i++) board.move(moveObject(game.moves[i].uci));
  return board;
}
export function legalPV(game, ply, pv) {
  const board = atPosition(game, ply), result = [];
  for (const code of pv) {
    try { const m = board.move(moveObject(code)); if (!m) return null; result.push(m.san); }
    catch { return null; }
  }
  return result;
}
export async function digest(text) {
  const bytes = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
}
// Split only at a new header block after movetext, never inside a variation or comment.
export function splitPGN(raw) {
  const lines = String(raw).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let current = [], inMoves = false, braces = 0;
  const games = [];
  for (const line of lines) {
    const header = braces === 0 && /^\s*\[\w+\s+"/.test(line);
    if (header && inMoves) { games.push(current.join('\n').trim()); current = []; inMoves = false; }
    current.push(line);
    if (!header && line.trim() && !/^\s*[;%]/.test(line)) inMoves = true;
    if (!header) for (const c of line.replace(/;.*$/, '')) { if (c === '{') braces++; else if (c === '}') braces = Math.max(0, braces - 1); }
  }
  if (current.join('').trim()) games.push(current.join('\n').trim());
  return games;
}
export function parseGame(raw, handle = 'grandon13') {
  const chess = new Chess();
  chess.loadPgn(raw, {strict: false});
  const headers = chess.getHeaders();
  const variant = (headers.Variant || 'standard').toLowerCase();
  if (!['standard', 'chess', 'normal'].includes(variant)) throw new Error('Unsupported variant: ' + headers.Variant);
  if (!['1-0', '0-1', '1/2-1/2'].includes(headers.Result)) throw new Error('Only completed games with a result can be imported.');
  const history = chess.history({verbose: true});
  if (!history.length) throw new Error('This PGN has no moves.');
  const initialFen = history[0].before;
  const board = new Chess(initialFen), comments = chess.getComments();
  const clocks = new Map(comments.map(c => [c.fen, c.comment.match(/\[%clk\s+([^\]]+)\]/)?.[1] || null]));
  const moves = history.map((m, ply) => {
    const before = board.fen(); board.move(moveObject(uci(m)));
    return {ply, uci: uci(m), san: m.san, color: m.color, before, after: board.fen(), clock: clocks.get(m.after) || null};
  });
  const link = headers.Link || headers.Site || '';
  const lichess = link.match(/lichess\.org\/(?:game\/(?:export\/)?)?([a-zA-Z0-9]{8})(?:[a-zA-Z0-9]{4})?(?:\/|$|\?)/);
  // Chess.com links carry a number or, now, a UUID (28ed0e40-f5a1-…). The whole id tells games apart;
  // the game's id keeps using the leading digits, as before, so existing games and cloud analyses keep their ids.
  const chesscom = link.match(/chess\.com\/game\/(?:live|daily)\/([0-9a-zA-Z-]+)/);
  const identitySource = lichess?.[1] || chesscom?.[1].match(/^\d+/)?.[0] || null;
  const platform = lichess ? 'Lichess' : chesscom || /chess\.com/i.test(link) ? 'Chess.com' : 'PGN';
  const sourceId = lichess?.[1] || chesscom?.[1] || null;
  const user = handle.toLowerCase();
  const playerColor = headers.White?.toLowerCase() === user ? 'w' : headers.Black?.toLowerCase() === user ? 'b' : null;
  const date = headers.UTCDate || headers.Date || '';
  return {originalPGN: raw, headers, initialFen, moves, platform, sourceId, identitySource, playerColor, date,
    timeControl: headers.TimeControl || '?', result: headers.Result, finalFen: board.fen(),
    importedAt: new Date().toISOString(), analysisStatus: 'Imported', reviewed: false, results: Array(moves.length).fill(null), notes: ''};
}
export async function identify(game) {
  const h = game.headers;
  const identity = [positionKey(game.initialFen), game.moves.map(m => m.uci).join(' '), h.White?.toLowerCase(), h.Black?.toLowerCase(), game.date.replace(/\./g, '-')].join('|');
  const legacyId=await digest(identity);
  // Distinguish repeated short games against the same opponent on the same day.
  // Keep the old digest so existing local records and backups stay compatible.
  const timedIdentity=[identity,h.UTCDate||h.Date||'',h.UTCTime||h.StartTime||'',(game.identitySource!==undefined?game.identitySource:game.sourceId)||''].join('|');
  return {...game,id:await digest(timedIdentity),legacyId,identityVersion:2,sourceKey:game.sourceId?`${game.platform}:${game.sourceId}`:null};
}
export async function importPGNs(raw, handle) {
  const games = [], errors = [];
  for (const [index, pgn] of splitPGN(raw).entries()) {
    try { games.push(await identify(parseGame(pgn, handle))); }
    catch (error) { errors.push({index: index + 1, message: error.message}); }
  }
  if (!games.length && !errors.length) errors.push({index: 1, message: 'Paste a PGN or select a PGN file.'});
  return {games, errors};
}
