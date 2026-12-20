// Stop! (Taket!cs design, docs/TAKETICS_DESIGN.md in the app): windows of about 10 moves from a game with
// exactly one moment to punish. Read-only study for now: which moments exist and how deep the punishment is.
import {Chess} from 'chess.js';
import {isUsableResult} from './scoring.mjs';
import {classifyMove} from './classification.mjs';

export const BIG=10,WINDOW=20,EDGE=5; // a mistake loses 10% or more; 20 plies; the moment not in the first/last 5
const VALUE={p:1,n:3,b:3,r:5,q:9,k:0};
const moveOf=code=>({from:code.slice(0,2),to:code.slice(2,4),...(code[4]?{promotion:code[4]}:{})});

// Playing the engine's line from fen: after how many of `side`'s moves (and the reply that follows, when the
// line has it) `side` is at least 2 points of material ahead. {depth, net, san} or {short} / {none}.
export function punishDepth(fen,pv,side){
  const b=new Chess(fen),san=[];let net=0,own=0;
  for(let i=0;i<pv.length&&own<=3;i++){
    let m;try{m=b.move(moveOf(pv[i]));}catch{break;}
    san.push(m.san);
    if(m.captured)net+=(m.color===side?1:-1)*VALUE[m.captured];
    if(m.promotion)net+=(m.color===side?1:-1)*(VALUE[m.promotion]-1);
    if(m.color===side)own++;
    if(own>3)break;
    if(b.isCheckmate()&&m.color===side)return {depth:own,net:99,san,mate:true};
    // Judged after the opponent's reply (or at the end of the line).
    const replyDone=m.color!==side||i===pv.length-1;
    if(replyDone&&own>=1&&net>=2)return {depth:own,net,san};
  }
  return pv.length<4?{short:true,san}:{none:true,san};
}

const label=(g,i)=>{try{return classifyMove(g,i,g.results[i]).label;}catch{return null;}};
const big=(g,i)=>isUsableResult(g.results[i])&&g.results[i].loss>=BIG&&['Mistake','Blunder'].includes(label(g,i));

// Every mistake of the game with its punishment and whether a clean window fits around it.
export function stopMoments(g){
  const n=g.moves.length,out=[];
  const usable=i=>isUsableResult(g.results[i]);
  const bigs=new Set();for(let i=0;i<n;i++)if(big(g,i))bigs.add(i);
  for(const m of bigs){
    const p=m+1;if(p>=n||!usable(p))continue;
    const side=g.moves[p].color,best=g.results[p].best,mateScore=best.score?.type==='mate'&&best.score.value>0;
    const win=punishDepth(g.moves[p].before,best.pv,side);
    // A window [s, s+WINDOW) holding m at least EDGE plies from both ends, with no other mistake and no
    // unanalyzed move in it (the punisher's own next move, m+1, is replaced by your answer).
    const fits=(size,edge)=>{
      for(let s=Math.max(0,m-(size-1-edge));s<=m-edge;s++){
        if(s+size>n)break;
        let ok=true;for(let i=s;i<s+size&&ok;i++){if(i===m||i===p)continue;if(!usable(i)||bigs.has(i))ok=false;}
        if(ok)return true;
      }
      return false;
    };
    const clean=fits(WINDOW,EDGE),clean7=fits(14,4);
    out.push({ply:m,mover:g.moves[m].color,owner:g.moves[m].color===g.playerColor,loss:Math.round(g.results[m].loss),
      label:label(g,m),fen:g.moves[p].before,move:g.moves[m].san,number:g.moves[m].before.split(' ')[5],
      p,found:usable(p)&&g.results[p].loss<5,clean,clean7,mate:mateScore||Boolean(win.mate),...win});
  }
  return out;
}
// Stretches of WINDOW plies with no mistake at all (the empty windows of the hardest climb).
export function emptyWindows(g){
  const n=g.moves.length;let count=0;
  for(let s=10;s+WINDOW<=n;s+=WINDOW){let ok=true;for(let i=s;i<s+WINDOW&&ok;i++)if(!isUsableResult(g.results[i])||big(g,i))ok=false;if(ok)count++;}
  return count;
}
