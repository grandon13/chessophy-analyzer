// Taketics: see what can be taken. Positions come from the owner's own games (lineOf, library.mjs).
// Seven levels; a round is ROUND positions; a position is perfect when every target is tapped and nothing
// else (None when there is no target). Up: STREAK rounds in a row with UP or more perfect. Down: STREAK
// rounds in a row with DOWN or fewer, never during the first GRACE rounds at a level.
// UP is per level: 10 on Level 1 (few pieces, no clock), 9 on Levels 2-4, 8 on Levels 5-7.
import {Chess} from './game.mjs';
import {phasesOf} from './scoring.mjs';

export const ROUND=10,UP={1:10,2:9,3:9,4:9,5:8,6:8,7:8},DOWN=4,STREAK=3,GRACE=3,CLOCK=15,MAX_LEVEL=7,BLUNDER=10;
export const LEVELS=[null,
  {n:1,name:'Loose pieces',kind:'loose',size:'quiet'},
  {n:2,name:'Loose pieces',kind:'loose',size:'busy'},
  {n:3,name:'Can be won',kind:'win'},
  {n:4,name:'Blunder check',kind:'check'},
  {n:5,name:'Blunder check',kind:'check',clock:CLOCK},
  {n:6,name:'One move away',kind:'away'},
  {n:7,name:'Everything',kind:'mixed',clock:CLOCK}];
// Positions without a target in a round of ten (None is the answer), per level.
const NONE={1:0,2:2,3:2,4:3,5:3,6:3,7:2};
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
  const phase=phasesOf({moves}),out=[],num=i=>Math.floor(i/2)+1+(moves[i].color==='w'?'.':'...');
  for(const [i,m] of moves.entries()){
    if(m.color!==owner||i<4)continue;
    const loss=L.loss?.[i]??null,prevLoss=i?L.loss?.[i-1]??null:null;
    const base={gameId:entry.id,owner,ply:i,phase:phase[i],loss,lastTo:i?moves[i-1].uci.slice(2,4):null,best:(L.best?.[i]||'').split(' ').filter(Boolean),reply:(L.reply?.[i]||'').split(' ').filter(Boolean),
      next:moves[i+1]?{uci:moves[i+1].uci,label:num(i+1)+moves[i+1].san}:null};
    if(!new Chess(m.before).isCheck())out.push({...base,key:entry.id+':'+i+':t',t:'turn',fen:m.before,game:{uci:m.uci,label:num(i)+m.san},
      prio:(loss??0)>=BLUNDER||(prevLoss??0)>=BLUNDER});
    if(i+1<moves.length||!new Chess(m.after).isGameOver())out.push({...base,key:entry.id+':'+i+':a',t:'after',fen:m.after,last:m.uci,played:num(i)+m.san,prio:(loss??0)>=BLUNDER});
  }
  return out;
}

// What a position asks at a kind of level. kind: loose | win | check | away.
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
export const CARDS_VERSION=2,DECK=500,RECENT=.3,RECENT_DAYS=30,AGAIN_MAX=2,AGAIN_DAYS=[3,7,14,30];
const PER_GAME=4,KINDS=['loose','win','check','away'];
const dist=(a,b)=>Math.max(Math.abs(a.charCodeAt(0)-b.charCodeAt(0)),Math.abs(a[1]-b[1]));
// Score: from a real blunder first, then how much is at stake, how hidden it is and how clear the answer is.
function scoreOf(item,kind,targets,b){
  const taker=kind==='check'?other(item.owner):kind==='away'&&item.t==='after'?other(item.owner):null;
  let s=item.prio?4:0;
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
  return Math.round(s*10)/10;
}
export function cardsOf(entry){
  const items=itemsOf(entry),out=[];
  for(const kind of KINDS)for(const t of ['turn','after']){
    const list=[];let prev=null;
    for(const item of items.filter(x=>x.t===t)){
      const targets=targetsOf(item,kind);if(!targets){prev=null;continue;}
      const b=new Chess(item.fen),card={...item,kind,targets,score:scoreOf(item,kind,targets,b),o:officers(b)};
      const same=prev&&targets.length&&prev.targets.join()===targets.join()&&item.ply-prev.ply<=2;
      if(same){if(card.score>list.at(-1).score)list[list.length-1]=card;}else list.push(card);
      prev=card;
    }
    out.push(...list.filter(c=>c.targets.length).sort((a,b)=>b.score-a.score).slice(0,PER_GAME));
    const none=list.filter(c=>!c.targets.length&&c.score>=0).sort((a,b)=>b.score-a.score)[0];if(none)out.push(none);
  }
  return out.map(c=>pack(c));
}
// Compact form (the pack carries it); unpack() restores what a round needs.
const pack=c=>({p:c.ply,t:c.t==='turn'?'t':'a',k:c.kind,f:c.fen,x:c.targets,s:c.score,o:c.o,h:c.phase,
  ...(c.prio?{r:1}:{}),...(c.game?{g:c.game.label,gu:c.game.uci}:{}),...(c.played?{d:c.played,l:c.last}:{}),...(c.next?{n:c.next.label,nu:c.next.uci}:{})});
export function unpack(card,entry,at){
  const t=card.t==='t'?'turn':'after';
  return {key:`${entry.id}:${card.p}:${card.t}:${card.k}`,gameId:entry.id,owner:entry.playerColor,at,ply:card.p,t,kind:card.k,fen:card.f,targets:card.x,
    score:card.s,officers:card.o,phase:card.h,prio:Boolean(card.r),game:card.g?{label:card.g,uci:card.gu}:null,played:card.d||null,last:card.l||null,
    next:card.n?{label:card.n,uci:card.nu}:null};
}
// When a game was played (ms), for "recent".
export function playedAtOf(entry){
  if(Number.isFinite(entry?.playedAt))return entry.playedAt;
  const h=entry?.headers||{},v=Date.parse((h.UTCDate||h.Date||'').replace(/\./g,'-')+'T'+(h.UTCTime||h.StartTime||'00:00:00')+'Z');
  return Number.isFinite(v)?v:0;
}

// Does a card suit the level? (kind, size of the position and number of targets)
const kindsOf=level=>LEVELS[level].kind==='mixed'?['win','check','away']:[LEVELS[level].kind];
function suits(level,card,quietMax){
  const L=LEVELS[level];if(!kindsOf(level).includes(card.kind))return false;
  if(L.kind==='loose'&&L.size==='quiet')return card.officers<=quietMax&&card.targets.length>=1&&card.targets.length<=2;
  if(L.kind==='loose')return card.officers>=9&&card.targets.length<=4;
  return card.targets.length<=4;
}
// A level's deck: its best DECK cards (real blunders rank first through the score).
export function deckOf(cards,level){
  const quiet=cards.filter(c=>c.kind==='loose'&&c.officers<=8&&c.targets.length).length>=40?8:10;
  return cards.filter(c=>suits(level,c,quiet)).sort((a,b)=>b.score-a.score||a.key.localeCompare(b.key)).slice(0,DECK);
}
// Is a missed card due again? Back after 3, 7, 14 and 30 days (box 0..3), never on the day it was missed.
export const dueAgain=(m,now)=>!m.at||now-m.at>=AGAIN_DAYS[Math.min(m.box||0,AGAIN_DAYS.length-1)]*864e5;

// One round. Missed cards that are due first (up to AGAIN_MAX); then unseen cards of the level's deck,
// RECENT of them from games of the last RECENT_DAYS days and the rest from older games, best first with a
// little chance; one card per game. When the deck has been seen: every missed card, then the oldest seen.
// A phase (Opening, Middlegame, Endgame) narrows it.
export function buildRound(cards,level,state={},{phase=null,rand=Math.random,size=ROUND,now=Date.now()}={}){
  const seen=state.seen||{},missed=new Map((state.missed||[]).filter(m=>m.level===level).map(m=>[m.key,m]));
  const deck=deckOf(cards,level).filter(c=>!phase||c.phase===phase),inDeck=new Set(deck.map(c=>c.key));
  // A missed card stays askable even when better cards push it out of the deck.
  const extra=cards.filter(c=>missed.has(c.key)&&!inDeck.has(c.key)&&(!phase||c.phase===phase)&&kindsOf(level).includes(c.kind));
  const wantNone=Math.round(NONE[level]*size/ROUND),out=[],games=new Set(),used=new Set();let none=0;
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
// A position answered: perfect when the taps are exactly the targets.
export function judge(targets,taps){
  const t=new Set(targets),p=new Set(taps);
  const found=[...p].filter(s=>t.has(s)),wrong=[...p].filter(s=>!t.has(s)),missed=[...t].filter(s=>!p.has(s));
  return {found,wrong,missed,perfect:!wrong.length&&!missed.length};
}
// After a round: the level moves only on a streak. Returns the new state and the change (-1, 0, +1).
export function afterRound(state,perfect){
  const s={level:1,up:0,down:0,rounds:0,...state};s.rounds++;
  s.up=perfect>=UP[s.level]?s.up+1:0;
  s.down=s.rounds>GRACE&&perfect<=DOWN?s.down+1:0;
  let change=0;
  if(s.up>=STREAK&&s.level<MAX_LEVEL){s.level++;change=1;}
  else if(s.down>=STREAK&&s.level>1){s.level--;change=-1;}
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
