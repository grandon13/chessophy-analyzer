import {Chess,moveObject} from './game.mjs';
import {expected,grade,loss,slowerMate} from './score-model.mjs';
import {sacrifice,enPrise,afterAccept} from './sacrifice.mjs';

// Rules fitted on 7 chess.com reviews (523 moves) and 49 chess.com Brilliant moves; where chess.com and
// the engine disagree, the engine (ChessDB) decides. testdata/harness/grade.mjs reports the agreement.
export const CLASSIFICATION_VERSION='review-grades-0.18-v1';
export const GRADES=['Brilliant','Great','Best','Excellent','Good','Book','Inaccuracy','Mistake','Miss','Blunder','Forced'];
export const GRADE_SYMBOLS={Brilliant:'!!',Great:'!',Best:'★',Excellent:'+',Good:'✓',Book:'B',Inaccuracy:'?!',Mistake:'?',Miss:'✕',Blunder:'??',Forced:'→'};
// Book: opening theory (game.book, from the masters database: see book.mjs) or the owner's repertoire
// (set by the app from the read-only comparison). It never hides an error.
export const BOOK=new Map();
export function setBook(gameId,plies){BOOK.set(gameId,plies);}
const value={p:1,n:3,b:3,r:5,q:9,k:0},cache=new Map();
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
// Brilliant: a sound sacrifice. The move leaves a knight, bishop, rook or queen that the opponent can
// win (sacrifice.mjs), stays within 5 points of the best move, and does not leave the mover worse than
// roughly equal. A piece that was already en prise and is simply left there counts only in a clearly
// won position, and not when the move itself wins a piece. Accepting a sacrifice is never Brilliant.
// A capture that trades down (gives more than it takes) and costs 3.00 or more of evaluation is a
// simplification, not a Brilliant (35...Qxf1+ in a won game; chess.com: Excellent).
// Not Brilliant either (3 chess.com reviews, 8 false Brilliants): a king move, and a piece that was
// already offered by the mover's previous move and is simply still there (a bishop left hanging for
// several moves in a won game, a rook kept on g6 after the real sacrifice 28.Rg6+).
// Engine units (raw centipawns where stored) between the played move's line and the best other line of one
// search; null when either is a mate or missing.
// A move missing from two or more lines of a full search is not clearly best: a gap of -1.
export function lineGap(lines,uci){
  const ok=(lines||[]).filter(l=>!l.bound&&l.pv?.length),own=ok.find(l=>l.pv[0]===uci),other=ok.find(l=>l.pv[0]!==uci);
  if(!own&&ok.length>=2)return -1;
  const cp=l=>l?.score?.type==='cp'?(l.score.raw??l.score.value):null;
  return cp(own)!==null&&cp(other)!==null?cp(own)-cp(other):null;
}
export function brilliantSacrifice({before,uci,previousUci=null,playedValue,delta,best=null,played=null,earlier=null,reply=null,gap=null}){
  if(delta>5||playedValue<45)return null;
  const board=new Chess(before),after=new Chess(before);after.move(moveObject(uci));if(after.isCheckmate())return null;
  if(board.get(uci.slice(0,2))?.type==='k')return null;
  // Already a queen or more ahead in material (9+): giving something back is not Brilliant (chess.com's
  // 49 Brilliant set never exceeds +8; four false ones vs Thralk were +9 to +15).
  const side=board.turn();let ahead=0;for(const row of board.board())for(const p of row)if(p)ahead+=(p.color===side?1:-1)*value[p.type];
  if(ahead>=9)return null;
  // earlier: the position after the mover's previous move (the opponent to move then).
  const prev=earlier?new Chess(earlier):null;
  const stale=o=>!o.moved&&prev&&prev.get(o.square)?.type===o.piece&&prev.get(o.square)?.color===board.turn()&&enPrise(earlier,o.square);
  const offered=sacrifice(before,uci);if(!offered)return null;
  // Taking on the square the opponent just moved to is not a sacrifice, unless the queen is the piece
  // offered (the owner's friend's games, 24 Dec: 10 of 22 queen Brilliants were such moves).
  if(previousUci&&uci.slice(2,4)===previousUci.slice(2,4)&&!offered.some(o=>o.piece==='q'&&!o.already))return null;
  const taken=board.get(uci.slice(2,4));
  if(taken&&best?.type==='cp'&&played?.type==='cp'&&best.value-played.value>=300)return null;
  // A piece that was already en prise before the move and is simply left there never counts (10 game
  // summaries from the owner's chess.com, 24 Dec: 6 of our 17 Brilliants were such moves in games where
  // chess.com gave none; costs 5 of the 49-Brilliant set, which has no counter-examples).
  const found=offered.find(o=>!stale(o)&&!o.already)||null;
  // Only chess.com's own top move can be Brilliant. When the engine's second choice is within 0.50 of the
  // best, chess.com's engine may well prefer the other move (owner's friend's games, 24 Dec: all 27 real
  // Brilliants have a gap of 0.51 or more; 7 of 12 false ones are under 0.50; owner: 11 of 18 false, 2 of 17 real).
  if(found&&gap!==null&&gap<50)return null;
  // Won straight back: at +3.00 or better, the engine's reply takes the piece and the mover then wins more
  // material at once (a capture, judged by exchange). A winning tactic, not a sacrifice (39 chess.com end
  // screens and 51 real Brilliants, checked with Stockfish 16: 8 of 18 false ones, 1 of 69 real). A queen
  // sacrifice still counts.
  if(found&&found.piece!=='q'&&reply&&reply.slice(2,4)===found.square&&(best?.type==='mate'?best.value>0:(best?.value??0)>=300)){
    const left=afterAccept(before,uci,found.square);if(left!==null&&left>0)return null;
  }
  return found;
}
export function classifyMove(game,ply,result){
  if(!result?.best||!result?.played)return {label:'Not analyzed',symbol:'',closeCall:false};
  const m=game.moves[ply],book=BOOK.get(game.id)?.has(ply)||(game.book?.plies||game.book)?.includes?.(ply)||false,key=[game.id||m.before,ply,book,game.results?.[ply-1]?.loss,game.results?.[ply-1]?.best?.score?.value,result.timestamp,result.profile,result.best.pv?.[0],game.results?.[ply+1]?.best?.pv?.[0],result.best.score.type,result.best.score.value,result.played.score.type,result.played.score.value,result.stable,result.tablebase?.best,result.tablebase?.played,lineGap(result.lines,m.uci)].join('|');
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
  else if(exact&&result.stable!==false&&delta!==null&&!book){
    // Only the engine's own top move can be Brilliant (29 chess.com end screens, 24 Dec: 53 -> 33 vs 17, two lost).
    const sac=isTop&&brilliantSacrifice({before:m.before,uci:m.uci,previousUci:game.moves[ply-1]?.uci,playedValue,delta,best:result.best.score,played:result.played.score,earlier:game.moves[ply-1]?.before||null,reply:game.results?.[ply+1]?.best?.pv?.[0]||null,gap:lineGap(result.lines,m.uci)});
    if(sac){label='Brilliant';reason=`A sound sacrifice: your ${{n:'knight',b:'bishop',r:'rook',q:'queen'}[sac.piece]} on ${sac.square} can be taken, and the position holds.`;}
    else if(isTop&&legalCount>=2){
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
