import {Chess,moveObject} from './game.mjs';
import {expected,grade,loss,slowerMate} from './score-model.mjs';
import {sacrifice,notBrilliant} from './sacrifice.mjs';

// Rules fitted on chess.com reviews (Brilliant: see sacrifice.mjs); where chess.com and
// the engine disagree, the engine (ChessDB) decides. testdata/harness/grade.mjs reports the agreement.
export const CLASSIFICATION_VERSION='review-grades-0.19';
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
  if(!tb&&!['Forced','Book'].includes(label)&&previous?.loss>=8&&prior!==null&&bestValue>=40&&delta>=12&&playedValue>=prior-15){
    label='Miss';reason='Your opponent\'s last move gave you a chance; this move does not take it.';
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
