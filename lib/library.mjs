// Light copies of games ("stubs") for a large library.
// A stub keeps everything the game list, the counts and "Mistakes to train" need, but not the moves,
// the analysis or the PGN. The full game stays in Google Drive (review-main-game-<id>.json) and is
// loaded when the game is opened. A stub is never written over a full game record.
import {Chess} from 'chess.js';
import {classifyMove,setBook} from './classification.mjs';
import {isUsableResult,summary} from './scoring.mjs';
export const isStub=g=>Boolean(g?.stub);
// Version of the digest: an older light copy is rebuilt from its full game (app.mjs).
export const DIGEST_VERSION=3;
export const staleStub=g=>isStub(g)&&g.digest?.v!==DIGEST_VERSION;
const HEAVY=['moves','results','originalPGN','chessdb','autoAnalysis'];

// summaryOf: the full summary (scoring.mjs); mistakesOf: [{ply,loss}] of the owner's Mistakes and Blunders.
export function stubOf(game,{summaryOf,mistakesOf}){
  if(isStub(game))return game;
  const stub={...game,stub:true};for(const k of HEAVY)delete stub[k];
  if(stub.cloudAnalysis){const {missing,...rest}=stub.cloudAnalysis;stub.cloudAnalysis=rest;}
  stub.digest={v:DIGEST_VERSION,moves:game.moves.length,summary:summaryOf(game),
    mistakes:mistakesOf(game).map(({ply,loss})=>({ply,loss,before:game.moves[ply].before,color:game.moves[ply].color,drill:drillOf(game,ply)}))};
  return stub;
}
// Self-contained training: what one mistake needs to be trained without the full game: the moves up
// to it, its engine result (without the raw searches) and the previous move's loss (for "Miss").
const PV_KEEP=12,DROP=new Set(['searches','explanation','rejected','near','requestId','comparisonPolicy','reviewPolicy']);
// Engine bookkeeping that training does not read is dropped, and so are empty (null) fields.
const trim=r=>r?JSON.parse(JSON.stringify(r,function(k,v){if(DROP.has(k)||(v===null&&!Array.isArray(this)))return undefined;return k==='pv'&&Array.isArray(v)?v.slice(0,PV_KEEP):v;})):null;
export function drillOf(game,ply){
  return {initialFen:game.initialFen,uci:game.moves.slice(0,ply+1).map(m=>m.uci),result:trim(game.results[ply]),previousLoss:game.results[ply-1]?.loss??null};
}
// A training game built from a drill: the game's headers and the moves up to the mistake, nothing after
// it (no spoilers in the move strip). Never saved: it lives only while the position is trained.
export function drillGame(base,ply,drill){
  const board=new Chess(drill.initialFen),moves=[];
  for(const [i,code] of drill.uci.entries()){
    const before=board.fen(),m=board.move({from:code.slice(0,2),to:code.slice(2,4),...(code[4]?{promotion:code[4]}:{})});
    moves.push({ply:i,uci:code,san:m.san,color:m.color,before,after:board.fen(),clock:null});
  }
  const results=new Array(moves.length);if(ply>0)results[ply-1]={loss:drill.previousLoss};results[ply]=drill.result;
  const {digest,stub,packOnly,moves:_m,results:_r,...rest}=base;
  return {...rest,initialFen:drill.initialFen,moves,results,drill:true};
}
// Enough of a game for cardFor() (training.mjs): the position and side of one mistake.
export const mistakeGame=(g,m)=>({id:g.id,moves:{[m.ply]:{before:m.before,color:m.color}}});

// Index records: stubs grouped by the first character of the game id (16 groups), so adding a game
// rewrites one small record.
export const indexGroup=id=>String(id)[0]||'0';
export function indexRecords(stubs,empty){
  const groups=new Map();
  for(const s of stubs){const k=indexGroup(s.id);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(s);}
  return [...groups].sort(([a],[b])=>a.localeCompare(b)).map(([k,list])=>['index-'+k,{...empty(),reviewIndex:list.sort((a,b)=>a.id.localeCompare(b.id))}]);
}

// ---------- Training positions, the same on the phone and in the cloud (chessophy-analyzer copies this file).
// Mistakes to train: the owner's Mistakes and Blunders only (a Miss is a Mistake or Blunder that let the
// opponent's error go).
export const TRAIN_GRADES=new Set(['Mistake','Miss','Blunder']);
// Book moves: the opening moves while the game follows the repertoire (stops at the first move outside it).
export function bookPlies(game,repertoire){
  const plies=new Set();if(!repertoire||!game.playerColor)return plies;
  for(const [ply,m] of game.moves.entries()){if(!repertoire.lookup(m.before,game.playerColor).allowed.some(a=>a.uci===m.uci))break;plies.add(ply);}
  return plies;
}
export function mistakePlies(game){
  return game.moves.map((m,i)=>m.color===game.playerColor&&isUsableResult(game.results[i])&&TRAIN_GRADES.has(classifyMove(game,i,game.results[i]).label)?{ply:i,loss:game.results[i].loss}:null).filter(Boolean);
}
// The training pack (built daily in the cloud): for each analyzed game of the last 500, what the list and
// "Mistakes to train" need: headers, summary and the self-contained Mistakes and Blunders.
const PACK_KEYS=['id','platform','playerColor','headers','result','timeControl','timeClass','playedAt','sourceKey'];
export function packEntry(game,repertoire){
  setBook(game.id,bookPlies(game,repertoire));
  const stub=stubOf(game,{summaryOf:summary,mistakesOf:mistakePlies}),entry={};
  for(const k of PACK_KEYS)if(stub[k]!==undefined)entry[k]=stub[k];
  entry.digest=stub.digest;return entry;
}
export const PACK_FORMAT='chessophy-training-pack';
