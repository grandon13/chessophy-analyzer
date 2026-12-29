// Light copies of games ("stubs") for a large library.
// A stub keeps everything the game list, the counts and "Mistakes to train" need, but not the moves,
// the analysis or the PGN. The full game stays in Google Drive (review-main-game-<id>.json) and is
// loaded when the game is opened. A stub is never written over a full game record.
import {Chess} from 'chess.js';
import {classifyMove,setBook} from './classification.mjs';
import {isUsableResult,summary,phasesOf} from './scoring.mjs';
import {positionKey} from './game.mjs';
import {cardsOf,CARDS_VERSION} from './taketics.mjs';
import {habitsOf,HABIT_VERSION} from './habits.mjs';
export {HABIT_VERSION};
export const isStub=g=>Boolean(g?.stub);
// Version of the digest: an older light copy is rebuilt from its full game (app.mjs).
export const DIGEST_VERSION=6;
export const staleStub=g=>isStub(g)&&g.digest?.v!==DIGEST_VERSION;
const HEAVY=['moves','results','originalPGN','chessdb','autoAnalysis'];

// summaryOf: the full summary (scoring.mjs); mistakesOf: [{ply,loss,major}] (digestMistakes below).
// deviationsOf (optional): the owner's departures from the repertoire (deviationsOf below).
export function stubOf(game,{summaryOf,mistakesOf,deviationsOf=null,habits=null}){
  if(isStub(game))return game;
  const stub={...game,stub:true};for(const k of HEAVY)delete stub[k];
  if(stub.cloudAnalysis){const {missing,...rest}=stub.cloudAnalysis;stub.cloudAnalysis=rest;}
  const phase=phasesOf(game);
  stub.digest={v:DIGEST_VERSION,moves:game.moves.length,summary:summaryOf(game),
    mistakes:mistakesOf(game).map(({ply,loss,major})=>({ply,loss,...(major===false?{major}:{}),phase:phase[ply],before:game.moves[ply].before,color:game.moves[ply].color,drill:drillOf(game,ply)})),
    deviations:deviationsOf?deviationsOf(game):null};
  // Repeated mistakes (habits.mjs), each with what it needs to be trained without the full game.
  if(habits){stub.digest.hv=HABIT_VERSION;stub.digest.habits=habits(game).map((h,k,all)=>({...h,before:game.moves[h.ply].before,color:game.moves[h.ply].color,...(h.end||stub.digest.mistakes.some(m=>m.ply===h.ply)||all.findIndex(x=>x.ply===h.ply)<k?{}:{drill:drillOf(game,h.ply)})}));}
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
// Learn from mistakes (Noel Studer's 3x3): at most LEARN_MAX (3) positions per game, the biggest losses (win %) among the owner's
// Mistakes, Misses and Blunders (10% or more). From level 1 (afterwards.mjs: you find the key moments
// reliably) also Inaccuracies of LEVEL_LOSS or more. Never a Good or Excellent move. The same error
// repeated on the owner's next move (the same best move still on the board, or the same winning mate
// still missed) takes one place: the bigger loss. The digest keeps the level-1 candidates (major:false
// for an Inaccuracy) so the phone picks by level without the full game.
export const TRAIN_GRADES=new Set(['Mistake','Miss','Blunder']);
export const LEARN_MAX=3,LEVEL_LOSS=8,PAWN_DROP=100,OPEN_EVAL=300;
// A clean pawn: an Inaccuracy that leaves you a full pawn (1.00) or more worse than the best move, while the
// game is still open (the best move keeps it under ±3.00), trains like a Mistake. A gambit or a sound
// sacrifice barely moves the evaluation, so it never counts.
export const pawnDrop=r=>r.best?.score?.type==='cp'&&r.played?.score?.type==='cp'&&Math.abs(r.best.score.value)<OPEN_EVAL&&r.best.score.value-r.played.score.value>=PAWN_DROP;
// Book moves: the opening moves while the game follows the repertoire (stops at the first move outside it).
export function bookPlies(game,repertoire){
  const plies=new Set();if(!repertoire||!game.playerColor)return plies;
  for(const [ply,m] of game.moves.entries()){if(!repertoire.lookup(m.before,game.playerColor).allowed.some(a=>a.uci===m.uci))break;plies.add(ply);}
  return plies;
}
export function pickLearn(list,level=0,max=LEARN_MAX){
  const byLoss=(a,b)=>b.loss-a.loss,ok=list.filter(x=>x.major!==false||(level>=1&&x.loss>=LEVEL_LOSS));
  return [...ok.filter(x=>x.major!==false).sort(byLoss),...ok.filter(x=>x.major===false).sort(byLoss)].slice(0,max).sort((a,b)=>a.ply-b.ply);
}
export const mistakePlies=(game,max=LEARN_MAX,level=0)=>pickLearn(learnCandidates(game),level,max);
// The digest keeps the level-1 choice; the level-0 choice is always part of it (Mistakes and worse first).
export const digestMistakes=game=>pickLearn(learnCandidates(game),1);
export function learnCandidates(game){
  const own=[];
  for(const [i,m] of game.moves.entries()){
    const r=game.results[i];if(m.color!==game.playerColor||!isUsableResult(r))continue;
    const label=classifyMove(game,i,r).label;
    if(TRAIN_GRADES.has(label)||label==='Inaccuracy')own.push({ply:i,loss:r.loss,major:TRAIN_GRADES.has(label)||pawnDrop(r),best:r.best.pv?.[0],mate:r.best.score.type==='mate'&&r.best.score.value>0});
  }
  // Repeats: consecutive own moves (two plies apart) with the same best move, or both missing a mate.
  const kept=[];
  for(const x of own){
    const prev=kept[kept.length-1];
    if(prev&&x.ply-prev.lastPly===2&&(x.best===prev.best||(x.mate&&prev.mate))){
      prev.lastPly=x.ply;prev.best=x.best;
      if(x.major>prev.major||(x.major===prev.major&&x.loss>prev.loss))Object.assign(prev,{ply:x.ply,loss:x.loss,major:x.major});
      continue;
    }
    kept.push({...x,lastPly:x.ply});
  }
  return kept.filter(x=>x.major||x.loss>=LEVEL_LOSS).map(({ply,loss,major})=>({ply,loss,major}));
}
// The owner's departures from the repertoire (read only): where the repertoire has a move for the owner
// and another move was played. The repertoire is never changed.
export function deviationsOf(game,repertoire){
  if(!repertoire||!game.playerColor)return null;
  const out=[];
  for(const [ply,m] of game.moves.entries()){
    if(m.color!==game.playerColor)continue;
    const here=repertoire.lookup(m.before,game.playerColor);
    if(!here.own||!here.allowed.length)continue;
    if(here.allowed.some(a=>a.uci===m.uci))continue;
    // The moves up to it, so the position can be trained without the game (left-repertoire.mjs).
    out.push({ply,key:positionKey(m.before),played:m.uci,prepared:here.allowed.map(a=>a.uci),...(!game.initialFen||game.initialFen===START?{line:game.moves.slice(0,ply+1).map(m=>m.uci).join(' ')}:{})});
  }
  return {version:repertoire.version,list:out};
}
// The training pack (built daily in the cloud): for each analyzed game of the last 500, what the list and
// "Mistakes to train" need: headers, summary and the self-contained Mistakes and Blunders.
const PACK_KEYS=['id','platform','playerColor','headers','result','timeControl','timeClass','playedAt','sourceKey'];
export function packEntry(game,repertoire){
  setBook(game.id,bookPlies(game,repertoire));
  const stub=stubOf(game,{summaryOf:summary,mistakesOf:digestMistakes,deviationsOf:g=>deviationsOf(g,repertoire),habits:habitsOf}),entry={};
  for(const k of PACK_KEYS)if(stub[k]!==undefined)entry[k]=stub[k];
  entry.digest=stub.digest;
  if(stub.digest.summary.complete&&playedOf(game)>=LINE_FROM)entry.line=lineOf(game);
  // Taketics cards for every analyzed game (older games are the forgotten, better puzzles).
  if(stub.digest.summary.complete&&game.playerColor){entry.cards=cardsOf({id:game.id,playerColor:game.playerColor,timeControl:game.timeControl??game.headers?.TimeControl,line:lineOf(game)});entry.cv=CARDS_VERSION;}
  return entry;
}
// Taketics (taketics.mjs): the moves and a short engine record of every analyzed game since LINE_FROM.
// Per ply: the loss (win %), the best line (4 plies) and the reply line after the move played (4 plies).
export {CARDS_VERSION};
export const LINE_VERSION=1,LINE_FROM=Date.UTC(2026,11,1);
const START='rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
function playedOf(g){
  if(Number.isFinite(g.playedAt))return g.playedAt;
  const h=g.headers||{},v=Date.parse((h.UTCDate||h.Date||'').replace(/\./g,'-')+'T'+(h.UTCTime||h.StartTime||'00:00:00')+'Z');
  return Number.isFinite(v)?v:0;
}
export function lineOf(game){
  if(!game?.moves?.length||!Array.isArray(game.results))return null;
  const r=game.moves.map((m,i)=>isUsableResult(game.results[i])?game.results[i]:null);
  return {v:LINE_VERSION,...(game.initialFen&&game.initialFen!==START?{fen:game.initialFen}:{}),uci:game.moves.map(m=>m.uci).join(' '),
    loss:r.map(x=>x?Math.round(x.loss*10)/10:null),
    best:r.map(x=>x?(x.best.pv||[]).slice(0,4).join(' '):''),
    reply:r.map((x,i)=>x&&x.played?.pv?.[0]===game.moves[i].uci?x.played.pv.slice(1,5).join(' '):'')};
}
export const PACK_FORMAT='chessophy-training-pack';
