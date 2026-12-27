// The owner's repeated mistakes, over all stored games (read-only). What kind of error each Mistake, Miss or
// Blunder was, for the owner and, as a yardstick, for the opponents in the same games.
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
    const g=freeGain(m.after,answer[0])-Math.max(0,new Chess(m.before).get(m.uci.slice(2,4))?V[new Chess(m.before).get(m.uci.slice(2,4)).type]:0);
    const on=answer[0].slice(2,4)===m.uci.slice(2,4);
    if(g>=2)return {kind:on?'Moved a piece onto an attacked square':'Left a piece to be taken',n:g,fresh:givesPiece(m.before,m.uci)};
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
