import {Chess,moveObject} from './game.mjs';
import {expected,grade,gradeLoss,loss,slowerMate} from './score-model.mjs';
import {sacrifice,notBrilliant} from './sacrifice.mjs';

// Rules fitted on chess.com reviews (Brilliant: see sacrifice.mjs); where chess.com and
// the engine disagree, the engine (ChessDB) decides. testdata/harness/grade.mjs reports the agreement.
export const CLASSIFICATION_VERSION='review-grades-0.23';
export const GRADES=['Brilliant','Great','Best','Excellent','Good','Book','Inaccuracy','Mistake','Miss','Blunder','Forced'];
export const GRADE_SYMBOLS={Brilliant:'!!',Great:'!',Best:'★',Excellent:'+',Good:'✓',Book:'B',Inaccuracy:'?!',Mistake:'?',Miss:'✕',Blunder:'??',Forced:'→'};
// Book: opening theory (game.book, from the masters database: see book.mjs) or the owner's repertoire
// (set by the app from the read-only comparison). It never hides an error.
export const BOOK=new Map();
export function setBook(gameId,plies){BOOK.set(gameId,plies);}
const cache=new Map();
const isMate=s=>s?.type==='mate';
// A move that offers material (used by the engine pipeline to search such moves more deeply).
export function sacrificeCandidate(game,ply){const m=game.moves[ply],o=sacrifice(m.before,m.uci);return o?{piece:o[0].piece,square:o[0].square,offered:o}:null;}
const sameScore=(a,b)=>a&&b&&a.type===b.type&&a.value===b.value;

// Mate against mate: the length decides. Winning side: same length Best, 1-2 moves slower Excellent,
// more Good. Losing side: the longest defence is Best, up to 4 moves shorter Excellent, more Good
// (chess.com, Thralk game: M-14 → M-10 and M-6 → M-2 both Excellent).
function mateGrade(best,played,isTop){
  if(!isMate(best)||!isMate(played)||Math.sign(best.value)!==Math.sign(played.value))return null;
  if(isTop||best.value===played.value)return 'Best';
  const d=Math.abs(played.value-best.value);
  if(best.value>0)return d<=2?'Excellent':'Good';
  return d<=4?'Excellent':'Good';
}
// A side already lost by 5 pawns or more (0.20). Win chance hardly moves there, so giving the queen away was
// "Excellent" (owner, 27 Dec: 21...Qb1+). Chess.com looks at what the move leaves to be taken, not at the size
// of the drop (14 reviewed games):
//  - it puts or leaves a piece where it is lost for nothing (3 points or more, net of what it captured), and
//    drops at least a pawn: Mistake. A piece that was already lost before the move does not count, unless it is
//    the piece that moved;
//  - it allows mate in 3 or less: Mistake; mate in 8 or less: Good at most.
const LOST=-500,VALUE={p:1,n:3,b:3,r:5,q:9,k:100};
function takes(board,square){
  // Only the pieces that attack the square are tried, the cheapest first (all moves of the board are slow).
  const target=board.get(square),turn=board.turn();
  if(!target||target.color===turn)return 0;
  const from=board.attackers(square,turn).sort((a,b)=>VALUE[board.get(a).type]-VALUE[board.get(b).type]);
  const c=from.map(f=>board.moves({square:f,verbose:true}).find(m=>m.to===square)).find(Boolean);
  if(!c)return 0;
  board.move(c);const back=takes(board,square);board.undo();
  return Math.max(0,VALUE[c.captured]-back);
}
export function givesPiece(before,uci){
  const old=new Chess(before),after=new Chess(before),m=after.move(moveObject(uci)),got=m.captured?VALUE[m.captured]:0;
  let pass=null;
  if(!old.inCheck()){const f=before.split(' ');f[1]=f[1]==='w'?'b':'w';f[3]='-';try{pass=new Chess(f.join(' '));}catch{}}
  for(const row of after.board())for(const q of row){
    if(!q||q.color!==m.color||q.type==='k'||q.type==='p')continue;
    const lost=takes(after,q.square);
    if(lost-got>=3&&(q.square===m.to||!pass||takes(pass,q.square)<lost))return true;
  }
  return false;
}
// Material left to be taken after the move, net of what it captured (the largest single piece).
function leftToTake(before,uci){
  const after=new Chess(before),m=after.move(moveObject(uci));let most=0;
  for(const row of after.board())for(const q of row)if(q&&q.color===m.color&&q.type!=='k'&&VALUE[q.type]>most)most=Math.max(most,takes(after,q.square));
  return most-(m.captured?VALUE[m.captured]:0);
}
// 0.21: only when the best move would have saved it (chess.com: "left that rook undefended"); when every move
// loses the piece, it is not this move's fault. 'new' = given away by this move, 'old' = a rook or queen that
// was already attacked and is left there.
export function leavesPiece(before,uci,bestUci){
  const left=leftToTake(before,uci);
  if(left<3||(bestUci&&leftToTake(before,bestUci)>=3))return null;
  return givesPiece(before,uci)?'new':left>=5?'old':null;
}
export function lostSideGrade(label,{before,uci,best,played,bestUci=null}){
  if(!['Excellent','Good','Inaccuracy'].includes(label)||!played)return label;
  // Already being mated: only a piece given away counts.
  if(isMate(best)&&best.value<0)return leavesPiece(before,uci,bestUci)?'Mistake':label;
  if(best?.type!=='cp'||best.value>LOST)return label;
  const mated=isMate(played)&&played.value<0?-played.value:null;
  // Allowing a forced mate is a Mistake while the position was not yet hopeless (above -10; Lichess and chess.com
  // agree), and always when it is mate in 3 or less.
  if(mated!==null&&(mated<=3||best.value>-1000))return 'Mistake';
  const left=mated!==null||best.value-played.value>=100?leavesPiece(before,uci,bestUci):null;
  if(left==='new')return 'Mistake';
  if(mated!==null&&mated<=8)return label==='Excellent'?'Good':label;
  return left?'Mistake':label;
}
// What a capture wins for good: the piece taken minus what is taken back (0 when it is not a capture).
export function freeGain(before,uci){
  const board=new Chess(before),m=board.move(moveObject(uci));
  return m.captured?VALUE[m.captured]-takes(board,m.to):0;
}
// Engine units (raw centipawns where stored) between the played move's line and the best other line of one
// search; null when either is a mate or missing.
// A move missing from two or more lines of a full search is not clearly best: a gap of -1.
export function lineGap(lines,uci){
  const ok=(lines||[]).filter(l=>!l.bound&&l.pv?.length),own=ok.find(l=>l.pv[0]===uci),other=ok.find(l=>l.pv[0]!==uci);
  if(!own&&ok.length>=2)return -1;
  const cp=l=>l?.score?.type==='cp'?(l.score.raw??l.score.value):null;
  return cp(own)!==null&&cp(other)!==null?cp(own)-cp(other):null;
}
// Brilliant (0.19): a real sacrifice that is the best move or within 3 points of it, leaves the mover no
// worse than -0.60, and that the opponent can take and keep (or is mated for taking); the exceptions are in
// sacrifice.mjs. best, played, alternative: scores of the best move, this move and the best other move.
const units=s=>s?.type==='mate'?Math.sign(s.value)*(10000-Math.abs(s.value)):s?.type==='draw'?0:s?.value;
export function brilliantSacrifice({before,uci,best,played,alternative=null,isTop=false,own=null,earlier=null}){
  const why=notBrilliant({before,uci,value:units(played),loss:isTop?0:loss(best,played),gain:alternative?expected(played)-expected(alternative):-1,own,earlier});
  return why?null:sacrifice(before,uci)[0];
}
export function classifyMove(game,ply,result){
  if(!result?.best||!result?.played)return {label:'Not analyzed',symbol:'',closeCall:false};
  const m=game.moves[ply],runnerUp=(result.lines||[]).find(l=>!l.bound&&l.pv?.length&&l.pv[0]!==m.uci),other=runnerUp||(result.best.pv?.[0]&&result.best.pv[0]!==m.uci?result.best:null),book=BOOK.get(game.id)?.has(ply)||(game.book?.plies||game.book)?.includes?.(ply)||false,key=[game.id||m.before,ply,book,game.results?.[ply-1]?.loss,game.results?.[ply-1]?.best?.score?.value,result.timestamp,result.profile,result.best.pv?.[0],game.results?.[ply+1]?.best?.pv?.[0],result.best.score.type,result.best.score.value,result.played.score.type,result.played.score.value,result.stable,result.tablebase?.best,result.tablebase?.played,lineGap(result.lines,m.uci),other?.score?.type,other?.score?.value].join('|');
  if(cache.has(key))return cache.get(key);
  const exact=!result.best.bound&&!result.played.bound;
  const delta=loss(result.best.score,result.played.score),isTop=result.best.pv?.[0]===m.uci||sameScore(result.best.score,result.played.score);
  let label=grade(result.best.score,result.played.score,isTop),reason='Latest completed exact engine comparison.';
  const mg=mateGrade(result.best.score,result.played.score,isTop);
  if(mg){label=mg;reason=mg==='Best'?'The fastest mate.':`Mate in ${Math.abs(result.played.score.value)} instead of ${Math.abs(result.best.score.value)}.`;}
  const lost=lostSideGrade(label,{before:m.before,uci:m.uci,best:result.best.score,played:result.played.score,bestUci:result.best.pv?.[0]||null});
  if(lost!==label){label=lost;reason=lost==='Mistake'?'Already lost, and this gives away more.':'Already lost; this allows a forced mate.';}
  const board=new Chess(m.before),legalCount=board.moves().length;
  const tb=result.tablebase,RANK={win:2,draw:1,loss:0};
  const playedValue=expected(result.played.score),bestValue=expected(result.best.score);
  if(result.forced||legalCount===1){label='Forced';reason='The only legal move in this position.';}
  else if(tb&&!mg){const kept=RANK[tb.played]>=RANK[tb.best];label=kept?(isTop?'Best':'Excellent'):'Blunder';
    reason=kept?`Endgame tablebase: this move keeps the ${tb.best}.`:`Endgame tablebase: this move turns a ${tb.best} into a ${tb.played}.`;}
  const own=game.moves[ply-2],sac=label!=='Forced'&&label!=='Blunder'&&exact&&result.stable!==false&&delta!==null&&!book&&
    brilliantSacrifice({before:m.before,uci:m.uci,best:result.best.score,played:result.played.score,alternative:other?.score||null,isTop,own:own?{before:own.before,uci:own.uci}:null,earlier:(game.moves[ply-4]||game.moves[0]).before});
  if(sac){label='Brilliant';reason=`A sound sacrifice: your ${{n:'knight',b:'bishop',r:'rook',q:'queen'}[sac.piece]} on ${sac.square} can be taken, and the position holds.`;}
  else if(!(tb&&!mg)&&label!=='Forced'&&exact&&result.stable!==false&&delta!==null&&!book){
    if(isTop&&legalCount>=2){
      // Great: the only good move. Every other move is at least 8 points worse and leaves no more than
      // a small edge (61%), while this one keeps the game at least balanced-ish (35%+). Not a recapture (taking back on the square the opponent just captured on): chess.com
      // gives Great to captures such as 20...Rxf3 or 19...Bxf6 (after 19.Nf6+), Best to recaptures.
      const lines=(result.lines||[]).filter(l=>!l.bound),runner=lines.find(l=>l.pv?.[0]!==m.uci);
      const prevMove=game.moves[ply-1],prevCaptured=prevMove&&Boolean(new Chess(prevMove.before).get(prevMove.uci.slice(2,4)));
      const capture=prevCaptured&&prevMove.uci.slice(2,4)===m.uci.slice(2,4)&&Boolean(board.get(m.uci.slice(2,4)));
      const after=new Chess(m.before);after.move(moveObject(m.uci));
      const alternative=runner?expected(runner.score):null;
      if(runner&&!capture&&!after.isCheckmate()&&playedValue>=35&&alternative<=61&&playedValue-alternative>=8){
        label='Great';reason=playedValue>=60?'The only move that keeps your advantage.':'The only move that holds the balance.';
      }
    }
  }
  if(book&&['Best','Excellent','Good','Great','Brilliant'].includes(label)){label='Book';reason='Opening theory.';}
  // Miss: your opponent's last move was an error (8+ points), the chance left you at least 40%, and your
  // move gives it back (12+ points) without falling more than 15 points below where you stood before
  // their error (a bigger collapse keeps its own grade). Fitted on 49 chess.com Misses in 11 reviews.
  const previous=ply>0?game.results?.[ply-1]:null;
  const prior=previous?.best?.score?100-expected(previous.best.score):null;
  const allowsMate=isMate(result.played.score)&&result.played.score.value<0;
  if(!tb&&!allowsMate&&!['Forced','Book'].includes(label)&&previous?.loss>=8&&prior!==null&&bestValue>=40&&delta>=12&&playedValue>=prior-15){
    label='Miss';reason='Your opponent\'s last move gave you a chance; this move does not take it.';
  }
  // Missed free material (0.21), also without an error of the opponent just before: the best move simply wins a
  // pawn or more (not a recapture), this move wins less and costs 8 points or more (chess.com: "You missed
  // capturing a free pawn"). In 14 reviews: 10 more moves right, none wrong; under 6 points it is never a Miss.
  const bestUci=result.best.pv?.[0];
  if(!tb&&!isTop&&!allowsMate&&bestUci&&['Good','Inaccuracy','Mistake','Blunder'].includes(label)&&gradeLoss(result.best.score,result.played.score)>=8){
    const last=game.moves[ply-1],retake=last&&last.uci.slice(2,4)===bestUci.slice(2,4)&&Boolean(new Chess(last.before).get(last.uci.slice(2,4)));
    const free=retake?0:freeGain(m.before,bestUci);
    // 0.23 (owner, 29 Dec: 4...e5 in Wuanbule, chess.com Inaccuracy): the material counts as free only when the
    // engine agrees it is worth a pawn or more; when taking gains less than a pawn of evaluation, it is not a Miss.
    const b0=result.best.score,p0=result.played.score,worth=b0.type!=='cp'||p0.type!=='cp'||b0.value-p0.value>=100;
    if(free>=1&&worth&&freeGain(m.before,m.uci)<free){label='Miss';reason='There was free material to take.';}
  }
  // Missed mate: a short mate was on the board and this move does not take it.
  // A slower mate that still mates is graded by its length, except a missed mate in 1 (chess.com: M3 → M5
  // and M3 → M7 Excellent, Thralk and Juanpablo037 games).
  const stillMates=result.played.score.type==='mate'&&result.played.score.value>0&&result.best.score.value>1;
  if(!isTop&&label!=='Forced'&&!stillMates&&slowerMate(result.best.score,result.played.score)&&!['Mistake','Blunder'].includes(label)){
    const b=result.best.score.value,p=result.played.score;
    label='Miss';reason=`Mate in ${b} was on the board; ${p.type==='mate'&&p.value>0?`this move mates only in ${p.value}`:'this move lets it go'}.`;
  }
  const out={label,symbol:GRADE_SYMBOLS[label]||'',closeCall:result.stable===false,reason,version:CLASSIFICATION_VERSION};
  if(cache.size>6000)cache.clear();cache.set(key,out);return out;
}
