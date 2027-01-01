// The owner's repeated mistakes. habitsOf: the two that Review names and Learn trains (the phone and the
// training pack use it). gameHabits: every kind of error, both sides (read-only study, mode=pick links=habits).
import {Chess,moveObject} from './game.mjs';
import {classifyMove,freeGain,givesPiece} from './classification.mjs';
import {expected} from './score-model.mjs';
import {phasesOf} from './scoring.mjs';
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
// ---------- Repeated mistakes (owner, 1 Jan 2027: the categories of the "why I'm losing" chart, with an in-game habit
// and a study step for each). Every Mistake, Miss or Blunder of yours gets the kinds the engine can tell; an error can
// have several (a one-move blunder in time trouble). A game already lost (under 15% with the best move) or won all the
// same (over 90% after the move) has nothing to learn; a missed mate counts only when it cost the game (27 Dec).
// The same kind on your next move is the same slip: it counts once. What the engine cannot tell (no plan, strategy,
// focus, theory you forgot) only you can mark, in Look (CAUSES).
export const HABIT_VERSION=3,HABIT_GAMES=30;
export const CAUSES=[
  {key:'principles',short:'Opening principles',phase:'Opening',name:'Opening principles',tip:'Before attacking: centre, development, king safety.',study:'repertoire'},
  {key:'panic',short:'Opening panic',phase:'Opening',name:'Opening panic',tip:'An unexpected move: slow down and ask what it does.',study:'repertoire'},
  {key:'memory',short:'Memorization',phase:'Opening',name:'Opening memorization',tip:'Not sure of the theory? Do not play it from memory.',study:'repertoire',own:true},
  {key:'blunder',short:'One-move blunder',phase:'Middlegame',name:'One-move blunder',tip:'Before you put a piece down, count its attackers and defenders.',study:'taketics'},
  {key:'threat',short:'Missed threat',phase:'Middlegame',name:"Missed opponent's threat",tip:'Before your move: what is the most annoying thing they can do next?',study:'woodpecker'},
  {key:'winning',short:'Missed win',phase:'Middlegame',name:'Missed my winning move',tip:'Every move: scan your checks, captures and threats.',study:'woodpecker'},
  {key:'calc',short:'Calculation',phase:'Middlegame',name:'Calculation mistake',tip:'Calculate one move further and look at the final position.',study:'woodpecker'},
  {key:'strategy',short:'Strategy',phase:'Middlegame',name:'Strategic principles',tip:'Would your pieces want this move? Does it improve your position?',study:'karpov',own:true},
  {key:'plan',short:'No plan',phase:'Middlegame',name:'Lack of a plan',tip:'Any plan beats none: point a few pieces at one target.',study:'karpov',own:true},
  {key:'theory',short:'Endgame theory',phase:'Endgame',name:'Endgame theory',tip:'Recognise the known position, then trust the technique.',study:'lichess'},
  {key:'endplay',short:'Endgame play',phase:'Endgame',name:'Endgame strategy',tip:'Keep calculating to the end: king activity, pawn breaks.',study:'lichess'},
  {key:'time',short:'Time trouble',phase:'Other',name:'Time trouble',tip:'Give yourself a time budget for each phase.',study:null},
  {key:'focus',short:'Focus',phase:'Other',name:'Focus',tip:'At the critical moment, stop and give it your full attention.',study:null,own:true},
];
export const CAUSE=Object.fromEntries(CAUSES.map(c=>[c.key,c]));
export const HABIT_NAME={...Object.fromEntries(CAUSES.filter(c=>!c.own).map(c=>[c.key,c.name])),won:'Won games you let go'};
const TACTIC={'Moved a piece onto an attacked square':'blunder','Left a piece to be taken':'threat','Left a pawn to be taken':'threat','Allowed mate':'threat','Allowed a tactic':'threat','Allowed an attack on the king':'threat',
  'Missed mate':'winning','Missed a free piece':'winning','Missed a free pawn':'winning','Missed a tactic':'winning','Deeper than one move':'calc'},ERRORS=new Set(['Mistake','Miss','Blunder']);
const minors=fen=>fen.split(' ')[0].replace(/[^nbrqNBRQ]/g,'').length;
// Your clock when you played move i (what it shows after the move), and the game's starting time; null without clocks.
function clockAt(game,i){
  const base=Number(String(game.headers?.TimeControl||game.timeControl||'').split('+')[0]);if(!Number.isFinite(base)||base<=0)return null;
  const left=sec(game.moves[i].clock);return left===null?null:{left,base};
}
// The kinds of the error at ply i (the engine's view), [] when it has none.
export function kindsOf(game,i,phase){
  const r=game.results[i],m=game.moves[i],out=[];let h=null;try{h=habitOf(game,i);}catch{}
  const tactic=h&&TACTIC[h.kind];
  if(tactic==='winning'&&h.kind==='Missed mate'){if(h.n<=3)out.push({kind:'winning',mate:h.n});}
  else if(tactic&&!(['Moved a piece onto an attacked square','Left a piece to be taken'].includes(h.kind)&&!(h.net>=2)))out.push({kind:tactic});
  if(phase==='Opening'){
    // Panic: within your first two moves after the opponent left the book, or after their move out of book.
    let out_=-1;for(let k=0;k<i;k++)if(game.moves[k].color!==m.color){let l=null;try{l=classifyMove(game,k,game.results[k]).label;}catch{}if(l&&l!=='Book'){out_=k;break;}}
    if(out_>=0&&i-out_<=3)out.push({kind:'panic'});else if(!out.length)out.push({kind:'principles'});
  }
  if(phase==='Endgame')out.push({kind:minors(m.before)<=2?'theory':'endplay'});
  const c=clockAt(game,i);if(c&&c.left<c.base*0.1)out.push({kind:'time'});
  return out;
}
export function habitsOf(game){
  const out=[],last={};
  if(!game?.playerColor||!Array.isArray(game.results))return out;
  const phase=phasesOf(game);
  for(const [i,m] of game.moves.entries()){
    const r=game.results[i];if(m.color!==game.playerColor||!r?.best?.score||!r?.played?.score||r.best.bound||r.played.bound)continue;
    if(!ERRORS.has(classifyMove(game,i,r).label))continue;
    const lost=expected(r.best.score)<15||expected(r.played.score)>90;
    for(const k of kindsOf(game,i,phase[i])){
      if(lost&&!k.mate)continue;
      const again=last[k.kind]===i-2;last[k.kind]=i;if(again)continue;
      out.push({ply:i,...k,loss:r.loss});
    }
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
export const costly=(game,habit)=>!habit.mate||(game.headers?.Result||game.result)!==(game.playerColor==='w'?'1-0':'0-1');
// games: [{id,at,habits:[{ply,kind}]}]. The slips of one kind in the last HABIT_GAMES games up to `upTo` (a game
// id; without it, up to now), newest first, and how many games that is.
export function habitRun(games,kind,upTo=null){
  const list=[...games].sort((a,b)=>b.at-a.at||String(a.id).localeCompare(String(b.id))),k=upTo===null?0:list.findIndex(g=>g.id===upTo);
  if(k<0)return {items:[],games:0};
  const span=list.slice(k,k+HABIT_GAMES);
  return {items:span.flatMap(g=>g.habits.filter(h=>h.kind===kind).sort((a,b)=>b.ply-a.ply).map(h=>({gameId:g.id,ply:h.ply,...(h.end?{end:true}:{})}))),games:span.length};
}
