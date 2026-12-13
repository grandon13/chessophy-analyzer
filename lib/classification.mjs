import {Chess,moveObject} from './game.mjs';
import {expected,grade,loss,slowerMate} from './score-model.mjs';

export const CLASSIFICATION_VERSION='review-grades-0.11-v1';
export const GRADES=['Brilliant','Great','Best','Excellent','Good','Book','Inaccuracy','Mistake','Miss','Blunder','Forced'];
export const GRADE_SYMBOLS={Brilliant:'!!',Great:'!',Best:'★',Excellent:'+',Good:'✓',Book:'B',Inaccuracy:'?!',Mistake:'?',Miss:'✕',Blunder:'??',Forced:'→'};
// Book: moves that follow the owner's shared repertoire from the first move
// (set by the app from the read-only comparison). It never hides an error.
export const BOOK=new Map();
export function setBook(gameId,plies){BOOK.set(gameId,plies);}
const value={p:1,n:3,b:3,r:5,q:9,k:0},cache=new Map();
// A recapture on the square where the opponent just captured: natural, never Great.
const recapture=(game,ply)=>{const p=game.moves[ply-1],m=game.moves[ply];if(!p||!m)return false;const b=new Chess(p.before),x=b.move(moveObject(p.uci));return Boolean(x?.captured)&&m.uci.slice(2,4)===p.uci.slice(2,4);};
const balance=(board,color)=>board.board().flat().filter(Boolean).reduce((sum,p)=>sum+(p.color===color?1:-1)*value[p.type],0);

// Conservative, mechanically checkable sacrifice candidate. An offered piece
// must cost material even if the capturing piece can immediately be recaptured.
export function sacrificeCandidate(game,ply){
  const m=game.moves[ply],before=new Chess(m.before),actual=before.move(moveObject(m.uci));
  if(!actual||value[actual.piece]<3)return null;
  const captures=before.moves({verbose:true}).filter(reply=>reply.to===actual.to&&reply.captured&&value[actual.piece]-(value[actual.captured]||0)-value[reply.piece]>=1);
  return captures.length?{piece:actual.piece,square:actual.to,captures:captures.map(m=>m.from+m.to+(m.promotion||''))}:null;
}
function acceptedSacrifice(game,ply,result,candidate){
  const pv=result.played?.pv;if(!candidate||!pv||pv.length<3||!candidate.captures.includes(pv[1]))return null;
  const color=game.moves[ply].color,board=new Chess(game.moves[ply].before),initial=balance(board,color);
  try{for(const code of pv.slice(0,3))board.move(moveObject(code));}catch{return null;}
  const cost=initial-balance(board,color);return cost>=1?{piece:candidate.piece,square:candidate.square,cost,continuation:pv.slice(0,3)}:null;
}
export function classifyMove(game,ply,result){
  if(!result?.best||!result?.played)return {label:'Not analyzed',symbol:'',closeCall:false};
  const m=game.moves[ply],book=BOOK.get(game.id)?.has(ply)||false,key=[game.id||m.before,ply,book,game.results?.[ply-1]?.loss,game.results?.[ply-1]?.best?.score?.value,result.timestamp,result.profile,result.best.score.type,result.best.score.value,result.played.score.type,result.played.score.value,result.stable,result.tablebase?.best,result.tablebase?.played].join('|');
  if(cache.has(key))return cache.get(key);
  const exact=!result.best.bound&&!result.played.bound;
  const delta=loss(result.best.score,result.played.score),isBest=result.best.pv?.[0]===m.uci;
  let label=grade(result.best.score,result.played.score,isBest),reason='Latest completed exact engine comparison.';
  const board=new Chess(m.before),legalCount=board.moves().length;
  // Endgame tablebase (7 pieces or fewer): the exact result decides; engine numbers there are estimates.
  const tb=result.tablebase,RANK={win:2,draw:1,loss:0};
  if(result.forced||legalCount===1){label='Forced';reason='The only legal move in this position.';}
  else if(tb){const kept=RANK[tb.played]>=RANK[tb.best];label=kept?'Best':'Blunder';
    reason=kept?`Endgame tablebase: this move keeps the ${tb.best}.`:`Endgame tablebase: this move turns a ${tb.best} into a ${tb.played}.`;}
  else if(exact&&result.stable&&result.verified&&delta!==null&&delta<2){
    const lines=(result.lines||[]).filter(l=>!l.bound),top=lines[0],runner=lines.find(l=>l.pv?.[0]!==m.uci);
    const common=lines.length>=2&&lines.every(l=>l.depth===top.depth&&l.requestId===top.requestId);
    const playedValue=expected(result.played.score),alternative=runner&&expected(runner.score);
    const sacrifice=acceptedSacrifice(game,ply,result,sacrificeCandidate(game,ply));
    if(common&&top.pv?.[0]===m.uci&&sacrifice&&playedValue>=50&&alternative<90){
      label='Brilliant';reason='A verified sound piece sacrifice, accepted in the engine line, while other moves do not leave a trivial win.';
    }else if(common&&isBest&&top.pv?.[0]===m.uci&&legalCount>=3&&runner&&!recapture(game,ply)){
      // Great: the only move that holds an equal game, or the only one that keeps a clear advantage.
      const holds=playedValue>=40&&playedValue<=60&&playedValue-alternative>=7,keeps=playedValue>60&&alternative<=50;
      if(holds||keeps){label='Great';reason=holds?'The only move that holds the balance; every other move leaves you worse.':'The only move that keeps your advantage; every other move gives it away.';}
    }
  }
  if(book&&['Best','Excellent','Good'].includes(label)){label='Book';reason='Follows your repertoire.';}
  // Miss: a chance was on the board and this move lets it go, without making things worse than before.
  // Either the best move wins clearly (80%+) and you stay better (60%+), or the opponent just erred
  // and your move leaves you no worse off than before that error.
  const previous=ply>0?game.results?.[ply-1]:null,bestValue=expected(result.best.score),playedNow=expected(result.played.score);
  const prior=previous?.best?.score?100-expected(previous.best.score):null;
  if(['Mistake','Blunder'].includes(label)&&!tb){
    if(bestValue>=80&&playedNow>=60){label='Miss';reason='You had a winning move; this one keeps you better but lets the win go.';}
    else if(previous?.loss>=5&&prior!==null&&playedNow>=prior-5){label='Miss';reason='Your opponent\'s last move gave you a chance; this move does not take it.';}
  }
  // Missed mate: a short mate was on the board and this move does not take it.
  if(!isBest&&!['Forced','Mistake','Blunder'].includes(label)&&slowerMate(result.best.score,result.played.score)){
    const b=result.best.score.value,p=result.played.score;
    label='Miss';reason=`Mate in ${b} was on the board; ${p.type==='mate'&&p.value>0?`this move mates only in ${p.value}`:'this move lets it go'}.`;
  }
  const out={label,symbol:GRADE_SYMBOLS[label]||'',closeCall:result.stable===false,reason,version:CLASSIFICATION_VERSION};
  if(cache.size>6000)cache.clear();cache.set(key,out);return out;
}
