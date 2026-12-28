// The owner's repeated mistakes. habitsOf: the two that Review names and Learn trains (the phone and the
// training pack use it). gameHabits: every kind of error, both sides (read-only study, mode=pick links=habits).
import {Chess,moveObject} from './game.mjs';
import {classifyMove,freeGain,givesPiece} from './classification.mjs';
import {expected} from './score-model.mjs';
export const HABITS=['Allowed mate','Missed mate','Left a piece to be taken','Moved a piece onto an attacked square','Left a pawn to be taken','Missed a free piece','Missed a free pawn','Allowed a tactic','Missed a tactic','Allowed an attack on the king','Deeper than one move','Opening move','Endgame move','Quiet position'];
const V={p:1,n:3,b:3,r:5,q:9,k:0};
// Material balance (side to move at `fen`) after the line, stopping only when the last move was not a capture.
function lineGain(fen,pv,max=9){
  const c=new Chess(fen),me=c.turn();let sum=0,quiet=0;
  for(let i=0;i<Math.min(pv.length,max);i++){let m;try{m=c.move(moveObject(pv[i]));}catch{break;}if(!m)break;
    if(m.captured)sum+=(m.color===me?1:-1)*V[m.captured];if(m.promotion)sum+=(m.color===me?1:-1)*(V[m.promotion]-1);
    if(!m.captured)quiet=sum;}
  // Stored lines are often short: count what the side to move at the end simply takes.
  let hang=0;const turn=c.turn();for(const m of c.moves({verbose:true}))if(m.captured)hang=Math.max(hang,freeGain(c.fen(),m.from+m.to+(m.promotion||'')));
  const all=sum+(turn===me?1:-1)*hang;
  return Math.abs(all)<Math.abs(quiet)?all:quiet||all;
}
export function habitOf(game,i){
  const r=game.results[i],m=game.moves[i],b=r.best.score,p=r.played.score,best=r.best.pv?.[0],next=game.results[i+1];
  if(p.type==='mate'&&p.value<0&&!(b.type==='mate'&&b.value<0))return {kind:'Allowed mate'};
  if(b.type==='mate'&&b.value>0&&!(p.type==='mate'&&p.value>0))return {kind:'Missed mate',n:b.value};
  const reply=(r.played.pv?.[0]===m.uci?r.played.pv.slice(1):null)||[],answer=reply.length?reply:next?.best?.pv||[];
  const mine=freeGain(m.before,m.uci);
  if(answer.length){
    const took0=new Chess(m.before).get(m.uci.slice(2,4)),g=freeGain(m.after,answer[0])-(took0?V[took0.type]:0);
    const on=answer[0].slice(2,4)===m.uci.slice(2,4);
    if(g>=2)return {net:lineGain(m.after,answer)-(took0?V[took0.type]:0),kind:on?'Moved a piece onto an attacked square':'Left a piece to be taken',n:g,fresh:givesPiece(m.before,m.uci)};
    if(g>=1)return {kind:'Left a pawn to be taken',n:g};
  }
  if(best){const g=freeGain(m.before,best);if(g>mine&&g>=2)return {kind:'Missed a free piece',n:g};if(g>mine&&g>=1)return {kind:'Missed a free pawn',n:g};}
  // Two full lines compared: what the opponent wins after the move, what the best line would have won.
  const took=new Chess(m.before).get(m.uci.slice(2,4)),gives=answer.length?lineGain(m.after,answer)-(took?V[took.type]:0):0,wins=r.best.pv?.length?lineGain(m.before,r.best.pv):0;
  if(gives+wins>=2)return {kind:gives>=wins?'Allowed a tactic':'Missed a tactic',n:gives+wins};
  const c=new Chess(m.after);let checks=0;for(const [k,u] of answer.slice(0,7).entries()){let x;try{x=c.move(moveObject(u));}catch{break;}if(k%2===0&&/[+#]/.test(x.san))checks++;}
  if(checks>=2)return {kind:'Allowed an attack on the king',n:checks};
  if(b.type==='cp'&&p.type==='cp'&&b.value-p.value>=300)return {kind:'Deeper than one move'};
  if(i<20)return {kind:'Opening move'};
  return {kind:m.before.split(' ')[0].replace(/[^nbrqNBRQ]/g,'').length<=6?'Endgame move':'Quiet position'};
}
const sec=c=>{if(!c)return null;const a=String(c).split(':').map(Number);return a.some(n=>!Number.isFinite(n))?null:a.reduce((x,n)=>x*60+n,0);};
export function gameHabits(game){
  const [base,inc]=String(game.headers?.TimeControl||'').split('+').map(Number),out=[];
  game.moves.forEach((m,i)=>{
    const r=game.results[i];if(!r?.best||!r?.played)return;
    let label;try{label=classifyMove(game,i,r).label;}catch{return;}if(label==='Not analyzed')return;
    const now=sec(m.clock),prev=i>=2?sec(game.moves[i-2].clock):Number.isFinite(base)?base:null,used=now===null||prev===null?null:Math.max(0,prev-now+(inc||0));
    const before=expected(r.best.score),after=expected(r.played.score),live=before>=15&&before<=90,err=['Mistake','Miss','Blunder'].includes(label);
    const pieces=m.before.split(' ')[0].replace(/[^nbrqNBRQ]/g,'').length;
    let h=null;if(err)try{h=habitOf(game,i);}catch{h={kind:'Quiet position'};}
    out.push({i,mine:m.color===game.playerColor,err,label,live,lost:Math.max(0,before-after),used,left:now,phase:i<20?'opening':pieces<=6?'endgame':'middlegame',piece:(new Chess(m.before).get(m.uci.slice(0,2))||{}).type,...(h||{})});
  });
  return out;
}
// ---------- The two habits Review names and Learn trains (owner, 27 Dec 2026).
// piece: a piece (2 points or more, net) your opponent can simply take, unless the game was already lost
// (under 15% with the best move) or stays won all the same (over 90% after it). mate: a mate in 3 or less not played.
// The same habit on your next move is the same slip: it counts once.
export const HABIT_VERSION=2,HABIT_GAMES=30,HABIT_NAME={piece:'Left a piece to be taken',mate:'Missed a mate',won:'Won games you let go'};
const KIND={'Left a piece to be taken':'piece','Moved a piece onto an attacked square':'piece','Missed mate':'mate'},ERRORS=new Set(['Mistake','Miss','Blunder']);
export function habitsOf(game){
  const out=[],last={};
  if(!game?.playerColor||!Array.isArray(game.results))return out;
  for(const [i,m] of game.moves.entries()){
    const r=game.results[i];if(m.color!==game.playerColor||!r?.best?.score||!r?.played?.score||r.best.bound||r.played.bound)continue;
    if(!ERRORS.has(classifyMove(game,i,r).label))continue;
    let h=null;try{h=habitOf(game,i);}catch{continue;}
    const kind=KIND[h.kind];if(!kind)continue;
    if(kind==='mate'&&h.n>3)continue;
    // A piece that is won back in the next moves was traded, not left.
    if(kind==='piece'&&!(h.net>=2))continue;
    if(kind==='piece'&&(expected(r.best.score)<15||expected(r.played.score)>90))continue;
    const again=last[kind]===i-2;last[kind]=i;if(again)continue;
    out.push({ply:i,kind,loss:r.loss});
  }
  const won=letGo(game);if(won)out.push(won);
  return out.sort((a,b)=>a.ply-b.ply);
}
// A game you had won (a 90% chance or more on your move) and did not win: once per game, on the move that let it
// go: your biggest loss from the last such position until you were under 50%. Still winning when it ended (your
// clock ran out, say): counted on your last move (`end`), with nothing to train.
export const WON_AT=90;
export function letGo(game){
  const result=game.headers?.Result||game.result;
  if(!['1-0','0-1','1/2-1/2'].includes(result)||result===(game.playerColor==='w'?'1-0':'0-1'))return null;
  const own=game.moves.flatMap((m,i)=>{const r=game.results[i];if(m.color!==game.playerColor||!r?.best?.score||!r?.played?.score)return [];
    const before=expected(r.best.score),after=expected(r.played.score);return [{ply:i,before,after,loss:Math.max(0,before-after)}];});
  const from=own.findLastIndex(x=>x.before>=WON_AT);if(from<0)return null;
  let worst=null;for(const x of own.slice(from)){if(!worst||x.loss>worst.loss)worst=x;if(x.after<50)break;}
  return worst.loss>=5?{ply:worst.ply,kind:'won',loss:worst.loss}:{ply:own.at(-1).ply,kind:'won',loss:0,end:true};
}
// A missed mate counts, and is trained, only when it cost the game: you drew or lost (owner, 27 Dec). A piece always counts.
export const costly=(game,habit)=>habit.kind!=='mate'||(game.headers?.Result||game.result)!==(game.playerColor==='w'?'1-0':'0-1');
// games: [{id,at,habits:[{ply,kind}]}]. The slips of one kind in the last HABIT_GAMES games up to `upTo` (a game
// id; without it, up to now), newest first, and how many games that is.
export function habitRun(games,kind,upTo=null){
  const list=[...games].sort((a,b)=>b.at-a.at||String(a.id).localeCompare(String(b.id))),k=upTo===null?0:list.findIndex(g=>g.id===upTo);
  if(k<0)return {items:[],games:0};
  const span=list.slice(k,k+HABIT_GAMES);
  return {items:span.flatMap(g=>g.habits.filter(h=>h.kind===kind).sort((a,b)=>b.ply-a.ply).map(h=>({gameId:g.id,ply:h.ply,...(h.end?{end:true}:{})}))),games:span.length};
}
