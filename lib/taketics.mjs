// Taketics: see what can be taken. Positions come from the owner's own games (lineOf, library.mjs).
// Seven levels on Dan Heisman's ladder (Back to Basics: Tactics): en prise, loose, counting, blunder check,
// defended but still falling, the winning move, everything against the clock. A round is ROUND positions.
// A position is perfect when it is answered exactly: every target tapped and nothing else (None when there
// is none), the right capture or move played, or the right Yes / No. Up: STREAK rounds in a row with UP or more perfect. Down: STREAK
// rounds in a row with DOWN or fewer, never during the first GRACE rounds at a level.
// UP is per level: 10 on Level 1 (few pieces, no clock), 9 on Levels 2-4, 8 on Levels 5-7.
import {Chess} from './game.mjs';
import {phasesOf} from './scoring.mjs';

export const ROUND=10,UP={1:10,2:9,3:9,4:9,5:8,6:8,7:8},DOWN=4,STREAK=3,GRACE=3,CLOCK=15,MAX_LEVEL=7,BLUNDER=10;
export const LEVELS=[null,
  {n:1,name:'En prise',kind:'prise'},
  {n:2,name:'Loose pieces',kind:'loose'},
  {n:3,name:'Counting',kind:'count'},
  {n:4,name:'Blunder check',kind:'check'},
  {n:5,name:'Defended, still falls',kind:'guard'},
  {n:6,name:'Winning move',kind:'move'},
  {n:7,name:'Everything',kind:'mixed',clock:CLOCK}];
// How each kind is answered: tap the targets, play a move, or Yes / No about one piece.
export const ANSWER={prise:'move',move:'move',count:'yesno',loose:'tap',check:'tap',guard:'tap'};
// Positions without a target in a round of ten (None, Nothing free or No is the answer), per level.
const NONE={1:2,2:2,3:5,4:3,5:2,6:0,7:2};
// Steps inside a level (owner, 23 Dec 2026): Level 1 climbs Visible, Hidden, then Traps (a piece that looks
// free but taking it loses: Nothing free is the answer). A level without steps has one.
export const STEPS={1:3},STEP_NAME={1:[null,'Visible','Hidden','Traps']};
const NONE_STEP={1:{3:4}};
export const stepsOf=level=>STEPS[level]||1;
// Bullet (under 3 minutes, increment x40): its blunders are partly the clock, so they rank below.
export const bulletOf=tc=>{if(tc==null||/\/|^-$/.test(String(tc)))return false;const [b,i=0]=String(tc).split('+').map(Number);return Number.isFinite(b)&&b+40*i<180;};
const BULLET=5;
const VALUE={p:1,n:3,b:3,r:5,q:9,k:0},ORDER={p:1,n:3,b:3,r:5,q:9,k:100};
const other=c=>c==='w'?'b':'w';
const pieces=b=>b.board().flat().filter(Boolean);
const guards=(b,sq,color)=>{try{return b.attackers(sq,color);}catch{return [];}};
const officers=b=>pieces(b).filter(p=>'nbrq'.includes(p.type)).length;
const moveOf=code=>({from:code.slice(0,2),to:code.slice(2,4),...(code[4]?{promotion:code[4]}:{})});

// Loose: a knight, bishop, rook or queen that cannot be taken back once it is taken (owner's rule, 20 Dec 2026).
// Attacked: every legal capture is tried; one that cannot be retaken legally makes it loose, so a guard
// hidden behind the capturer (an x-ray: Qd5xc4 opens f7-c4 for Qf7) defends it, and a pinned guard does not.
// Not attacked (or no legal capture): an enemy piece is imagined on its square; loose when nothing of its
// own colour can legally take it there.
const retakes=(b,sq)=>guards(b,sq,b.turn()).some(from=>b.moves({square:from,verbose:true}).some(m=>m.to===sq&&m.captured));
function looseAt(fen,sq,color){
  const enemy=withTurn(fen,other(color));
  const caps=enemy?guards(enemy,sq,enemy.turn()).flatMap(from=>enemy.moves({square:from,verbose:true}).filter(m=>m.to===sq&&m.captured)):[];
  if(caps.length)return caps.some(m=>{enemy.move(m);const back=retakes(enemy,sq);enemy.undo();return !back;});
  const b=new Chess(fen);b.remove(sq);b.put({type:'n',color:other(color)},sq);
  const p=b.fen().split(' ');p[1]=color;p[3]='-';
  let own;try{own=new Chess(p.join(' '));}catch{return !guards(b,sq,color).length;}
  return !retakes(own,sq);
}
export function looseOf(fen){const b=new Chess(fen);return pieces(b).filter(p=>'nbrq'.includes(p.type)&&looseAt(fen,p.square,p.color)).map(p=>p.square).sort();}

// Static exchange on one square: what the side to move gains by capturing there (0 when it should not).
// The cheapest legal capturer goes first, so pins and checks count.
function swap(b,sq){
  // Only the pieces attacking the square are asked for their moves (much faster than every legal move).
  const caps=guards(b,sq,b.turn()).flatMap(from=>b.moves({square:from,verbose:true}).filter(m=>m.to===sq&&m.captured&&!m.flags.includes('e')));
  if(!caps.length)return 0;
  caps.sort((x,y)=>ORDER[x.piece]-ORDER[y.piece]||(y.promotion==='q')-(x.promotion==='q'));
  const m=caps[0],gain=VALUE[m.captured]+(m.promotion?VALUE[m.promotion]-1:0);
  b.move(m);const back=swap(b,sq);b.undo();
  return Math.max(0,gain-back);
}
// The same position with the other side to move (its threats), or null when that is not a legal position.
function withTurn(fen,turn){
  const p=fen.split(' ');if(p[1]===turn)return new Chess(fen);
  p[1]=turn;p[3]='-';try{const b=new Chess(p.join(' '));return b.isCheck()&&!b.moves().length?null:b;}catch{return null;}
}
// Pieces of `color` the other side wins by taking now (pawns included).
export function winnableOf(fen,color){
  const b=withTurn(fen,other(color));if(!b)return [];
  // The side that would take must not leave its own king in check: chess.js only lists legal moves.
  return pieces(b).filter(p=>p.color===color&&p.type!=='k'&&guards(b,p.square,other(color)).length).filter(p=>swap(b,p.square)>0).map(p=>p.square).sort();
}
// After a capture (opponent to move): does it expose any of `me`'s material that was safe before (e.g. a pinned
// capturer uncovers the queen), or allow mate at once? What was already hanging before the capture does not count.
function costly(b,me,before){
  if(winnableOf(b.fen(),me).some(sq=>!before.has(sq)))return true;
  return b.moves({verbose:true}).some(m=>{b.move(m);const mate=b.isCheckmate();b.undo();return mate;});
}
// En prise (Heisman): the opponent's pieces, pawns included, that the side to move can take and that cannot
// be taken back. The answers are the captures of the most valuable of them that are not retaken.
export function enPriseOf(fen){
  const b=new Chess(fen),me=b.turn(),out=[],before=new Set(winnableOf(fen,me));
  for(const p of pieces(b)){
    if(p.color===me||p.type==='k'||!guards(b,p.square,me).length)continue;
    const caps=guards(b,p.square,me).flatMap(from=>b.moves({square:from,verbose:true}).filter(m=>m.to===p.square&&m.captured&&!m.flags.includes('e')));
    // Free means free: not taken back, and the capture costs nothing elsewhere (no piece of yours can then be
    // won, e.g. a pinned capturer that uncovers your queen, and no mate in one).
    const free=caps.filter(m=>{b.move(m);const ok=!retakes(b,p.square)&&!costly(b,me,before);b.undo();return ok;});
    if(free.length)out.push({square:p.square,value:VALUE[p.type],moves:free.map(m=>m.from+m.to+(m.promotion||''))});
  }
  const top=Math.max(0,...out.map(x=>x.value));
  return {targets:out.map(x=>x.square).sort(),answers:out.filter(x=>x.value===top).flatMap(x=>x.moves).sort()};
}
// Counting: one of the opponent's pieces that the side to move attacks and that is defended. Can it be won
// (the exchange played out, cheapest capturer first)? The most valuable such piece is asked.
export function countOf(fen){
  const b=new Chess(fen),me=b.turn();
  const asked=pieces(b).filter(p=>p.color!==me&&p.type!=='k'&&guards(b,p.square,me).length&&guards(b,p.square,p.color).length)
    .map(p=>({square:p.square,value:VALUE[p.type],wins:swap(b,p.square)>0})).sort((a,b)=>b.value-a.value||a.square.localeCompare(b.square));
  return asked[0]||null;
}
// Defended, still falls: pieces of either side that can be won although something guards them (the guard
// is too weak, pinned or overworked). Only positions where every piece that can be won is defended.
export function guardedOf(fen){
  const b=new Chess(fen),all=[...winnableOf(fen,'w'),...winnableOf(fen,'b')];
  if(all.some(sq=>{const p=b.get(sq);return !guards(b,sq,p.color).length||looseAt(fen,sq,p.color);}))return null;
  return all.sort();
}
// A line played out (up to 4 plies): what `side` wins. Targets are the squares (in the starting position)
// of the other side's pieces it takes, when it comes out at least 2 points ahead.
export function lineGain(fen,codes,side){
  const b=new Chess(fen),loser=other(side),origin=new Map(pieces(b).filter(p=>p.color===loser).map(p=>[p.square,p.square]));
  const took={w:0,b:0},targets=[];
  for(const code of codes.slice(0,4)){
    let m;try{m=b.move(moveOf(code));}catch{break;}
    if(m.captured){
      took[m.color]+=VALUE[m.captured];
      const at=m.flags.includes('e')?m.to[0]+m.from[1]:m.to;
      if(m.color===side&&origin.has(at)){targets.push({square:origin.get(at),value:VALUE[m.captured]});origin.delete(at);}
    }
    if(m.color===loser&&origin.has(m.from)){origin.set(m.to,origin.get(m.from));origin.delete(m.from);}
  }
  const net=took[side]-took[loser];if(net<2)return {net,targets:[]};
  const big=targets.filter(t=>t.value>=3);
  return {net,targets:(big.length?big:targets).map(t=>t.square).sort()};
}

// Every usable position of a game: at the owner's turn ('turn') and right after the owner's move ('after').
// entry: {id, playerColor, line} (a pack entry, or {id, playerColor, line: lineOf(game)} for a full game).
export function itemsOf(entry){
  const L=entry?.line,owner=entry?.playerColor;if(!L?.uci||!owner)return [];
  const b=new Chess(L.fen||undefined),moves=[];
  for(const code of L.uci.split(' ')){const before=b.fen();let m;try{m=b.move(moveOf(code));}catch{break;}moves.push({before,after:b.fen(),san:m.san,uci:code,color:m.color,captured:m.captured||null});}
  const phase=phasesOf({moves}),out=[],num=i=>Math.floor(i/2)+1+(moves[i].color==='w'?'.':'...'),bullet=bulletOf(entry.timeControl??entry.headers?.TimeControl);
  // Dropped pieces: the opponent took a knight or more of yours right after a move of yours that lost
  // BLUNDER% or more, and it was not taken back. Loose pieces of the moves before it rank first (Level 2).
  const drops=[];
  for(const [j,m] of moves.entries())if(j&&m.color!==owner&&m.captured&&'nbrq'.includes(m.captured)&&(L.loss?.[j-1]??0)>=BLUNDER&&moves[j+1]?.uci.slice(2,4)!==m.uci.slice(2,4))drops.push({j,sq:m.uci.slice(2,4),loss:L.loss[j-1]});
  const dropsAt=i=>drops.filter(d=>d.j>i&&d.j<=i+6).map(d=>{let sq=d.sq;for(let k=d.j-1;k>=i;k--)if(moves[k].color===owner&&moves[k].uci.slice(2,4)===sq)sq=moves[k].uci.slice(0,2);return {sq,loss:d.loss};});
  for(const [i,m] of moves.entries()){
    if(m.color!==owner||i<4)continue;
    const loss=L.loss?.[i]??null,prevLoss=i?L.loss?.[i-1]??null:null;
    const base={gameId:entry.id,owner,ply:i,phase:phase[i],loss,lastTo:i?moves[i-1].uci.slice(2,4):null,best:(L.best?.[i]||'').split(' ').filter(Boolean),reply:(L.reply?.[i]||'').split(' ').filter(Boolean),
      hung:(prevLoss??0)>=BLUNDER,bullet,drop:dropsAt(i),next:moves[i+1]?{uci:moves[i+1].uci,label:num(i+1)+moves[i+1].san}:null};
    if(!new Chess(m.before).isCheck())out.push({...base,key:entry.id+':'+i+':t',t:'turn',fen:m.before,game:{uci:m.uci,label:num(i)+m.san},
      prio:(loss??0)>=BLUNDER||(prevLoss??0)>=BLUNDER});
    if(i+1<moves.length||!new Chess(m.after).isGameOver())out.push({...base,key:entry.id+':'+i+':a',t:'after',fen:m.after,last:m.uci,played:num(i)+m.san,prio:(loss??0)>=BLUNDER});
  }
  return out;
}

// What a position asks at a kind of level: {targets, answers?, ask?} or null when it does not suit the kind.
export function questionOf(item,kind){
  if(item.t!=='turn'&&kind!=='check')return null;
  if(kind==='prise'){const winnable=winnableOf(item.fen,other(item.owner)),e=enPriseOf(item.fen);
    // Only clean positions: nothing that can be won besides what is en prise.
    if(winnable.some(sq=>!e.targets.includes(sq)))return null;
    // Poisoned pieces stay out: with something to take, the engine's best move must be one of the captures.
    // A poisoned piece (free on the board, but the engine's best move does not take it) is a trap: Nothing free.
    if(e.targets.length&&!e.answers.includes(item.best[0]))return {targets:[],lure:e.targets,lureMoves:e.answers};
    return {targets:e.targets,answers:e.answers};}
  if(kind==='count'){const c=countOf(item.fen);if(!c||!item.best[0])return null;
    // The count must agree with the engine: Yes when its best move takes there, No when it does not.
    if(c.wins!==(item.best[0].slice(2,4)===c.square))return null;
    return {targets:c.wins?[c.square]:[],ask:c.square};}
  if(kind==='guard'){const t=guardedOf(item.fen);return t?{targets:t}:null;}
  if(kind==='move'){if(item.best.length<3)return null;const g=lineGain(item.fen,item.best,item.owner);return g.targets.length?{targets:g.targets,answers:[item.best[0]]}:null;}
  const t=targetsOf(item,kind);return t?{targets:t}:null;
}
export function targetsOf(item,kind){
  if(kind==='loose')return item.t==='turn'?looseOf(item.fen):null;
  if(kind==='win')return item.t==='turn'?[...winnableOf(item.fen,'w'),...winnableOf(item.fen,'b')].sort():null;
  if(kind==='check')return item.t==='after'?winnableOf(item.fen,item.owner):null;
  if(kind==='away'){
    if(item.t==='turn')return item.best.length>=3?lineGain(item.fen,item.best,item.owner).targets:null;
    return item.reply.length>=3?lineGain(item.fen,item.reply,other(item.owner)).targets:null;
  }
  return null;
}
// ---------- Cards: the positions worth asking, ranked (built once per game; in the cloud for the pack).
// One card per position and kind. A loose or winnable piece often stays so for several moves: those moves
// are one moment (an episode) and keep one card. Per game and kind: the best PER_GAME cards with a target
// and the best position without one (where something is attacked but nothing can be won).
export const CARDS_VERSION=6,DECK=500,RECENT=.3,RECENT_DAYS=30,AGAIN_MAX=2,AGAIN_DAYS=[3,7,14,30];
// En prise has no cap: every moment is a candidate, and the engine check (cloud) keeps the real ones.
const PER_GAME=4,PER_GAME_KIND={prise:Infinity},KINDS=['prise','loose','count','check','guard','move'];
// Positions without a target kept per game and kind (Counting needs as many No as Yes).
const NONE_PER_GAME={count:3};
const dist=(a,b)=>Math.max(Math.abs(a.charCodeAt(0)-b.charCodeAt(0)),Math.abs(a[1]-b[1]));
// Score: from a real blunder first, then how much is at stake, how hidden it is and how clear the answer is.
function scoreOf(item,kind,targets,b){
  const taker=kind==='check'?other(item.owner):null;
  if(kind==='prise'&&(targets.length||item.lure))return priseScore(item,targets,b)-(item.bullet?BULLET:0);
  if(kind==='loose'){const d=(item.drop||[]).filter(x=>targets.includes(x.sq));
    // Before you dropped it: a loose piece of yours that your opponent took a few moves later.
    if(d.length)return Math.round((30+Math.min(10,Math.max(...d.map(x=>x.loss))/5)+Math.max(...d.map(x=>VALUE[b.get(x.sq)?.type]||0))/3-(item.bullet?BULLET:0))*10)/10;}
  let s=item.prio?4:0;
  if(kind==='count'){const at=b.get(item.ask);return s+(at?Math.min(3,VALUE[at.type]/3):0)+(guards(b,item.ask,item.owner).length>=2?.5:0);}
  if(!targets.length){
    // A good None: something is attacked, but nothing can be won.
    const tempting=pieces(b).filter(p=>p.type!=='k'&&p.type!=='p'&&guards(b,p.square,other(p.color)).length).length;
    return tempting?s+Math.min(2,tempting*.5):-1;
  }
  const values=targets.map(sq=>VALUE[b.get(sq)?.type]||0),top=Math.max(...values);
  s+=top>=9?2:top>=5?1.5:top>=3?1:.3;
  s+=targets.length<=2?1:0;
  // Loose pieces: one that is also attacked matters more; a rook or piece still at home matters less.
  if(kind==='loose')for(const sq of targets){const at=b.get(sq);if(!at)continue;if(guards(b,sq,other(at.color)).length)s+=.5;else if(sq[1]===(at.color==='w'?'1':'8'))s-=.5;}
  // Hidden: every piece that can take it is far away (3+ squares) or a knight.
  const hidden=targets.filter(sq=>{const at=b.get(sq);if(!at)return false;const by=guards(b,sq,taker||other(at.color)).map(f=>b.get(f));
    return by.length&&by.every((p,i)=>p.type==='n'||(p.type!=='p'&&p.type!=='k'&&dist(guards(b,sq,taker||other(at.color))[i],sq)>=3));});
  s+=hidden.length?1:0;
  // Obvious: the piece that just moved there (a plain recapture or a piece that walked into it) for the taker.
  if(kind!=='check'&&item.lastTo&&targets.includes(item.lastTo))s-=.5;
  // It happened in the game: the reply took it (blunder check) or the owner did not take it.
  if(kind==='check'&&item.next&&targets.includes(item.next.uci.slice(2,4)))s+=1;
  if(kind!=='check'&&item.t==='turn'&&item.game&&!targets.includes(item.game.uci.slice(2,4))&&item.prio)s+=1;
  return Math.round((s-(item.bullet?BULLET:0))*10)/10;
}
export function cardsOf(entry){
  const items=itemsOf(entry),out=[];
  for(const kind of KINDS)for(const t of ['turn','after']){
    const list=[],traps=[];let prev=null;
    for(const item of items.filter(x=>x.t===t)){
      const q=questionOf(item,kind);if(!q){prev=null;continue;}
      const targets=q.targets,b=new Chess(item.fen),card={...item,kind,targets,answers:q.answers,ask:q.ask,lure:q.lure,lureMoves:q.lureMoves,score:scoreOf({...item,ask:q.ask,lure:q.lure,lureMoves:q.lureMoves},kind,targets,b),o:officers(b)};
      // Level 1's step: 1 visible, 2 hidden (only a knight or a far piece takes it), 3 a trap.
      if(kind==='prise')card.step=q.lure?3:targets.length?(hiddenOf(b,targets)?2:1):0;
      if(q.lure){traps.push(card);prev=null;continue;}
      const same=prev&&targets.length&&prev.targets.join()===targets.join()&&item.ply-prev.ply<=2;
      if(same){if(card.score>list.at(-1).score)list[list.length-1]=card;}else list.push(card);
      prev=card;
    }
    out.push(...list.filter(c=>c.targets.length).sort((a,b)=>b.score-a.score).slice(0,PER_GAME_KIND[kind]??PER_GAME));
    // Winning move: there is always a move to find, so no position without one.
    if(kind!=='move')out.push(...list.filter(c=>!c.targets.length&&c.score>=0).sort((a,b)=>b.score-a.score).slice(0,NONE_PER_GAME[kind]||1));
    // Traps: every one is a candidate; the engine check keeps those where taking clearly loses.
    out.push(...traps);
  }
  return out.map(c=>pack(c));
}
// En prise (owner's rule, 22 Dec 2026; re-ranked 23 Dec): tiers from what happened in your game. 30 you did
// not take it (your blind spot), plus up to 10 for how much the move you played instead lost; 20 your
// opponent had just hung it; 10 otherwise. Then the piece (queen 4, rook 3, bishop or knight 2, pawn .5),
// +1 hidden, -.5 obvious (the piece that just moved there); bullet ranks 5 lower (scoreOf).
// A trap (lure: it looks free, taking it loses): 30 plus the loss when you took the bait, 10 otherwise.
// The engine check (cloud, card.v) decides if it is kept.
const hiddenOf=(b,targets)=>targets.some(sq=>{const at=b.get(sq);if(!at)return false;const from=guards(b,sq,other(at.color));
  return from.length&&from.every(f=>{const p=b.get(f);return p.type==='n'||(p.type!=='p'&&p.type!=='k'&&dist(f,sq)>=3);});});
function priseScore(item,targets,b){
  const lost=Math.min(10,(item.loss??0)/5);
  if(item.lure){const bait=item.game&&item.lureMoves.includes(item.game.uci);
    const top=Math.max(...item.lure.map(sq=>VALUE[b.get(sq)?.type]||0));
    return Math.round(((bait?30+lost:10)+(top>=9?4:top>=5?3:top>=3?2:.5))*10)/10;}
  const took=item.game&&targets.includes(item.game.uci.slice(2,4));
  let s=!took&&item.game?30+lost:item.hung?20:10;
  const top=Math.max(...targets.map(sq=>VALUE[b.get(sq)?.type]||0));
  s+=top>=9?4:top>=5?3:top>=3?2:.5;
  if(hiddenOf(b,targets))s+=1;
  if(item.lastTo&&targets.includes(item.lastTo))s-=.5;
  return Math.round(s*10)/10;
}
// Compact form (the pack carries it); unpack() restores what a round needs.
const pack=c=>({p:c.ply,t:c.t==='turn'?'t':'a',k:c.kind,f:c.fen,x:c.targets,s:c.score,o:c.o,h:c.phase,...(c.answers?{m:c.answers}:{}),...(c.ask?{q:c.ask}:{}),
  ...(c.prio?{r:1}:{}),...(c.game?{g:c.game.label,gu:c.game.uci}:{}),...(c.played?{d:c.played,l:c.last}:{}),...(c.next?{n:c.next.label,nu:c.next.uci}:{}),...(c.v!=null?{v:c.v}:{}),...(c.step?{st:c.step}:{}),...(c.lure?{y:c.lure,ym:c.lureMoves}:{})});
export function unpack(card,entry,at){
  const t=card.t==='t'?'turn':'after';
  return {key:`${entry.id}:${card.p}:${card.t}:${card.k}`,gameId:entry.id,owner:entry.playerColor,at,ply:card.p,t,kind:card.k,fen:card.f,targets:card.x,
    score:card.s,officers:card.o,phase:card.h,prio:Boolean(card.r),answers:card.m||null,ask:card.q||null,game:card.g?{label:card.g,uci:card.gu}:null,played:card.d||null,last:card.l||null,
    next:card.n?{label:card.n,uci:card.nu}:null,verified:card.v??null,step:card.st||0,lure:card.y||null,lureMoves:card.ym||null};
}
// When a game was played (ms), for "recent".
export function playedAtOf(entry){
  if(Number.isFinite(entry?.playedAt))return entry.playedAt;
  const h=entry?.headers||{},v=Date.parse((h.UTCDate||h.Date||'').replace(/\./g,'-')+'T'+(h.UTCTime||h.StartTime||'00:00:00')+'Z');
  return Number.isFinite(v)?v:0;
}

// Does a card suit the level? (kind, size of the position and number of targets)
export const kindsOf=level=>LEVELS[level].kind==='mixed'?['prise','count','check','guard','move']:[LEVELS[level].kind];
function suits(level,card,step=1){
  if(!kindsOf(level).includes(card.kind))return false;
  // Steps (Level 1): Visible and Hidden ask their own free pieces with plain Nothing free positions; Traps
  // asks every free piece, and its Nothing free positions are the traps. Traps stay out of other levels.
  if(card.lure&&!(stepsOf(level)>1&&step===3))return false;
  if(stepsOf(level)>1&&card.kind==='prise'){
    if(card.targets.length&&step<3&&(card.step||1)!==step)return false; // cards from before the steps count as Visible
    if(!card.targets.length&&!card.lure&&step===3)return false;
  }
  // En prise: only positions the engine confirmed (cloud check: taking is clearly the only good move).
  if(card.kind==='prise'&&card.verified==null)return false;
  return card.kind==='count'||card.kind==='move'||card.targets.length<=(card.kind==='prise'||card.kind==='guard'?3:4);
}
// A level's deck: its best DECK cards (real blunders rank first through the score). Everything (Level 7)
// mixes the kinds evenly.
export function deckOf(cards,level,step=1){
  const best=list=>list.sort((a,b)=>b.score-a.score||a.key.localeCompare(b.key));
  const ok=cards.filter(c=>suits(level,c,step));
  if(LEVELS[level].kind!=='mixed')return best(ok).slice(0,DECK);
  const per=Math.ceil(DECK/kindsOf(level).length);
  return best(kindsOf(level).flatMap(k=>best(ok.filter(c=>c.kind===k)).slice(0,per)));
}
// Is a missed card due again? Back after 3, 7, 14 and 30 days (box 0..3), never on the day it was missed.
export const dueAgain=(m,now)=>!m.at||now-m.at>=AGAIN_DAYS[Math.min(m.box||0,AGAIN_DAYS.length-1)]*864e5;

// One round. Missed cards that are due first (up to AGAIN_MAX); then unseen cards of the level's deck,
// RECENT of them from games of the last RECENT_DAYS days and the rest from older games, best first with a
// little chance; one card per game. When the deck has been seen: every missed card, then the oldest seen.
// A phase (Opening, Middlegame, Endgame) narrows it.
export function buildRound(cards,level,state={},{phase=null,rand=Math.random,size=ROUND,now=Date.now()}={}){
  const seen=state.seen||{},missed=new Map((state.missed||[]).filter(m=>m.level===level).map(m=>[m.key,m]));
  const step=Math.min(state.step||1,stepsOf(level));
  const deck=deckOf(cards,level,step).filter(c=>!phase||c.phase===phase),inDeck=new Set(deck.map(c=>c.key));
  // A missed card stays askable even when better cards push it out of the deck.
  const extra=cards.filter(c=>missed.has(c.key)&&!inDeck.has(c.key)&&(!phase||c.phase===phase)&&suits(level,c,step));
  const wantNone=Math.round((NONE_STEP[level]?.[step]??NONE[level])*size/ROUND),out=[],games=new Set(),used=new Set();let none=0;
  const take=c=>{
    if(out.length>=size||used.has(c.key)||games.has(c.gameId))return false;
    if(!c.targets.length){if(none>=wantNone)return false;none++;}
    else if(out.length-none>=size-wantNone)return false;
    out.push(c);used.add(c.key);games.add(c.gameId);return true;
  };
  // Best first, with a little chance: each card's score gets a random nudge of up to 1.5.
  const ranked=list=>list.map(c=>({c,r:c.score+rand()*1.5})).sort((a,b)=>b.r-a.r).map(a=>a.c);
  let again=0;
  for(const c of ranked([...deck,...extra].filter(c=>missed.has(c.key)&&dueAgain(missed.get(c.key),now))))if(again<AGAIN_MAX&&take(c))again++;
  const fresh=deck.filter(c=>!seen[c.key]&&!missed.has(c.key)),recent=c=>now-(c.at||0)<=RECENT_DAYS*864e5;
  const wantRecent=Math.round((size-out.length)*RECENT);
  let n=0;for(const c of ranked(fresh.filter(recent))){if(n>=wantRecent)break;if(take(c))n++;}
  for(const c of ranked(fresh.filter(c=>!recent(c))))take(c);
  for(const c of ranked(fresh))take(c);
  // The deck has been seen: every missed card first, then the cards seen longest ago.
  for(const c of ranked([...deck,...extra].filter(c=>missed.has(c.key))))take(c);
  for(const c of deck.filter(c=>seen[c.key]&&!missed.has(c.key)).sort((a,b)=>seen[a.key]-seen[b.key]))take(c);
  // Still short (a small deck): any card of the deck, then a second card of a game if far from the first.
  const rest=[...deck].sort((a,b)=>(seen[a.key]||0)-(seen[b.key]||0));
  for(const c of rest){if(out.length>=size)break;if(!used.has(c.key)&&!games.has(c.gameId)){out.push(c);used.add(c.key);games.add(c.gameId);}}
  for(const c of rest){if(out.length>=size)break;if(!used.has(c.key)&&out.every(o=>o.gameId!==c.gameId||(Math.abs(o.ply-c.ply)>=8&&o.targets.join()!==c.targets.join()))){out.push(c);used.add(c.key);}}
  return out.map(c=>({c,r:rand()})).sort((a,b)=>a.r-b.r).map(a=>a.c);
}
// After a round: the missed list. A card missed again waits longer; one answered perfectly leaves.
export function missedAfter(list,results,level,now=Date.now()){
  const m=new Map((list||[]).map(x=>[x.key+'|'+x.level,x]));
  for(const {key,perfect} of results){const k=key+'|'+level,had=m.get(k);
    if(perfect)m.delete(k);else m.set(k,{key,level,at:now,box:had?Math.min((had.box||0)+1,AGAIN_DAYS.length-1):0});}
  return [...m.values()].slice(-300);
}
// A position answered by a move (en prise, winning move): perfect when it is one of the answers;
// Nothing free (null) is right only when there is nothing to take.
export function judgeMove(card,uci){
  const ok=uci===null?!card.targets.length:(card.answers||[]).includes(uci);
  return {found:ok?card.targets:[],wrong:[],missed:ok?[]:card.targets,perfect:ok,move:uci};
}
// Counting: Yes (it can be won) or No.
export function judgeYes(card,yes){
  const ok=yes===card.targets.length>0;
  return {found:ok&&yes?card.targets:[],wrong:[],missed:ok?[]:card.targets,perfect:ok,yes};
}
// A position answered by taps: perfect when the taps are exactly the targets.
export function judge(targets,taps){
  const t=new Set(targets),p=new Set(taps);
  const found=[...p].filter(s=>t.has(s)),wrong=[...p].filter(s=>!t.has(s)),missed=[...t].filter(s=>!p.has(s));
  return {found,wrong,missed,perfect:!wrong.length&&!missed.length};
}
// After a round: the level moves only on a streak. Returns the new state and the change (-1, 0, +1).
export function afterRound(state,perfect){
  const s={level:1,step:1,up:0,down:0,rounds:0,...state};s.rounds++;
  s.up=perfect>=UP[s.level]?s.up+1:0;
  s.down=s.rounds>GRACE&&perfect<=DOWN?s.down+1:0;
  let change=0;
  // A level with steps climbs them first; down goes back a step, then a level (to its last step).
  if(s.up>=STREAK&&s.step<stepsOf(s.level)){s.step++;change=1;}
  else if(s.up>=STREAK&&s.level<MAX_LEVEL){s.level++;s.step=1;change=1;}
  else if(s.down>=STREAK&&s.step>1){s.step--;change=-1;}
  else if(s.down>=STREAK&&s.level>1){s.level--;s.step=stepsOf(s.level);change=-1;}
  if(change){s.up=0;s.down=0;s.rounds=0;}
  return {state:s,change};
}
// Days in a row with at least one round, up to today (or yesterday).
export function streakOf(days,today){
  const set=new Set(days),d=new Date(today+'T12:00:00Z');if(!set.has(today))d.setUTCDate(d.getUTCDate()-1);
  let n=0;while(set.has(d.toISOString().slice(0,10))){n++;d.setUTCDate(d.getUTCDate()-1);}
  return n;
}
// Real games, month by month: pieces (knight or more) the owner left to be taken (a move losing BLUNDER% or
// more whose punishing reply takes a piece that could be won), and free pieces the owner did not take.
export function realGames(entries){
  const months=new Map();
  for(const e of entries){
    const L=e.line,owner=e.playerColor;if(!L?.uci||!owner)continue;
    const b=new Chess(L.fen||undefined),codes=L.uci.split(' ');let hung=0,missed=0;
    for(const [i,code] of codes.entries()){
      const before=b.fen();let m;try{m=b.move(moveOf(code));}catch{break;}
      if((L.loss?.[i]??0)<BLUNDER)continue;
      if(m.color===owner){
        const reply=(L.reply?.[i]||'').split(' ')[0],free=winnableOf(b.fen(),owner);
        const hit=reply&&new Chess(b.fen()).get(reply.slice(2,4));
        if(hit&&hit.color===owner&&'nbrq'.includes(hit.type)&&free.includes(reply.slice(2,4)))hung++;
        const best=(L.best?.[i]||'').split(' ')[0],target=best&&new Chess(before).get(best.slice(2,4));
        if(target&&target.color!==owner&&'nbrq'.includes(target.type)&&winnableOf(before,other(owner)).includes(best.slice(2,4)))missed++;
      }
    }
    const h=e.headers||{},month=(h.UTCDate||h.Date||'').replace(/\./g,'-').slice(0,7);if(!month)continue;
    const r=months.get(month)||{month,games:0,hung:0,missed:0};r.games++;r.hung+=hung;r.missed+=missed;months.set(month,r);
  }
  return [...months.values()].sort((a,b)=>a.month.localeCompare(b.month));
}
// The step of an en prise position (1 visible, 2 hidden) for the given targets (used when the pack narrows the targets).
export const priseStep=(fen,targets)=>hiddenOf(new Chess(fen),targets)?2:1;
