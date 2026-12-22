// The archive of every saved result (artifact records-archive): each record gzipped on its own (base64), so
// the file stays about a tenth of the records' size (7,300 records: ~110 MB, not ~1 GB, which no single
// JavaScript string can hold) and a record is unpacked only when it is used.
import {gzipSync, gunzipSync} from 'node:zlib';
export const ARCHIVE_VERSION = 2;
export const emptyArchive = () => ({format: 'chessophy-records', version: ARCHIVE_VERSION, at: {}, z: {}});
export const isArchive = a => a?.format === 'chessophy-records' && a.version === ARCHIVE_VERSION && a.z && a.at;
export const putRecord = (a, id, record, at) => { a.z[id] = gzipSync(JSON.stringify(record)).toString('base64'); a.at[id] = at; };
export const getRecord = (a, id) => a.z[id] ? JSON.parse(gunzipSync(Buffer.from(a.z[id], 'base64'))) : null;
export const archiveSize = a => Object.keys(a.z).length;
// Adds `b` to `a`: a record of `b` wins when `a` has none or an older one.
export function mergeArchive(a, b) { if (!isArchive(b)) return a; for (const id of Object.keys(b.z)) if (!a.z[id] || (b.at[id] || '') > (a.at[id] || '')) { a.z[id] = b.z[id]; a.at[id] = b.at[id]; } return a; }
