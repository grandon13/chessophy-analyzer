// Deep recheck: which stored records this part downloads. The games of the training pack (the newest
// analyzed games, --pack) whose artifact changed since the last deep run (--done, {name: artifact time}).
// stdin: "created_at id name" per artifact (newest first). Prints "id name" for part --part of --parts.
import fs from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) => a.startsWith('--') ? [a.slice(2), all[i + 1]] : null).filter(Boolean));
const pack = JSON.parse(fs.readFileSync(args.pack, 'utf8')), done = fs.existsSync(args.done || '') ? JSON.parse(fs.readFileSync(args.done, 'utf8')) : {};
const wanted = new Set(pack.games.map(g => 'game-' + g.id)), seen = new Map();
for (const line of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean)) { const [at, id, name] = line.split(' '); if (wanted.has(name) && !seen.has(name)) seen.set(name, {at, id}); }
const todo = [...seen].filter(([name, a]) => done[name] !== a.at).sort(([a], [b]) => a.localeCompare(b));
const part = Number(args.part || 0), parts = Number(args.parts || 1);
for (const [k, [name, a]] of todo.entries()) if (k % parts === part) console.log(a.id, name, a.at);
console.error(`${todo.length} of ${seen.size} pack records to check, part ${part}/${parts}`);
