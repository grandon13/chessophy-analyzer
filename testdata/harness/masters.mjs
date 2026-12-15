// Freezes Lichess masters-database counts for the opening positions of the reviewed games
// (position after each move, until the first one below the Book threshold).
import fs from 'node:fs';
import {Chess} from 'chess.js';
const DIR = new URL('../chesscom/', import.meta.url), OUT = new URL('./masters-snapshot.json', import.meta.url);
const snap = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const key = fen => fen.split(' ').slice(0, 4).join(' ');
for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.json'))) {
  const d = JSON.parse(fs.readFileSync(new URL(f, DIR), 'utf8')); if (!d.moves) continue;
  const c = new Chess();
  for (const m of d.moves) {
    c.move(m.move.replace(/^\d+\.+/, ''));
    const k = key(c.fen());
    if (snap[k] === undefined) { const r = await (await fetch('https://explorer.lichess.ovh/masters?moves=0&topGames=0&fen=' + encodeURIComponent(c.fen()))).json(); snap[k] = r.white + r.draws + r.black; await sleep(700); }
    if (snap[k] < 50) break;
  }
}
fs.writeFileSync(OUT, JSON.stringify(snap, null, 0)); console.log(Object.keys(snap).length);
