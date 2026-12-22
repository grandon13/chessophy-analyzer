// Builds pack entries (lib/library.mjs packEntry) on its own core: the pack hands each record to one of
// several of these, so a full rebuild uses every core of the machine (~0.5 s of CPU per game).
import {parentPort} from 'node:worker_threads';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {packEntry} from './library.mjs';
import {createRepertoire} from './repertoire.mjs';
const raw = fs.readFileSync(new URL('../data/practice-cards.json', import.meta.url), 'utf8');
const repertoire = createRepertoire(JSON.parse(raw), createHash('sha256').update(raw).digest('hex'));
parentPort.on('message', ({k, record}) => {
  try { parentPort.postMessage({k, entry: packEntry(record, repertoire)}); }
  catch (error) { parentPort.postMessage({k, error: error.message}); }
});
