// Endgame trainer positions from the owner's own analyzed games (shared by the app and the analyzer).
// Three kinds, all with the owner to move:
//   spoiled - an endgame move that dropped the result (won to drawn or lost, drawn to lost): train from
//             just before it, with the result the position really had as the goal;
//   mate    - a forced mate the owner had and did not play (any phase): the goal is to mate;
//   good    - an endgame the owner entered and then won or held without spoiling it: train it again
//             to keep the technique (the goal is the result the position had when it was reached).
// Scores in a record are from the side that moved (lib/score-model.mjs).
import {expected,isUsableResult,phasesOf} from './scoring.mjs';
export const ENDGAMES_VERSION=1;
export const ENDGAME_FROM=Date.UTC(2026,11,1);
export const KINDS=['spoiled','mate','good'];
export const TYPES=['Pawn','Rook','Minor piece','Rook and minor','Queen','Mixed'];
// Result classes from the side to move: 2 winning, 1 drawn, 0 losing.
export const classOf=score=>{if(!score)return null;if(score.type==='mate')return score.value>0?2:0;const e=expected(score);return e===null?null:e>=75?2:e<=25?0:1;};
export const goalOf=c=>c===2?'win':c===1?'draw':null;
export function endingType(fen){
  const board=fen.split(' ')[0],count=re=>(board.match(re)||[]).length;
  const q=count(/[qQ]/g),r=count(/[rR]/g),m=count(/[bnBN]/g);
  if(q)return q&&!r&&!m?'Queen':'Mixed';
  if(r&&m)return 'Rook and minor';
  if(r)return 'Rook';if(m)return 'Minor piece';return 'Pawn';
}
const pieceCount=fen=>(fen.split(' ')[0].match(/[a-zA-Z]/g)||[]).length;
function outcomeFor(game){
  const res=game.headers?.Result||game.result;if(!['1-0','0-1','1/2-1/2'].includes(res))return null;
  if(res==='1/2-1/2')return 1;return (res==='1-0')===(game.playerColor==='w')?2:0;
}
export function endgamePositions(game){
  const out=[];if(!game?.playerColor||!game.moves?.length)return out;
  const results=game.results||[],phase=phasesOf(game),me=game.playerColor,final=outcomeFor(game);
  const mine=i=>game.moves[i].color===me&&isUsableResult(results[i]);
  const add=(i,kind,goal,extra={})=>out.push({gameId:game.id,ply:i,fen:game.moves[i].before,kind,goal,type:endingType(game.moves[i].before),pieces:pieceCount(game.moves[i].before),
    played:game.moves[i].uci,best:results[i].best.pv[0],key:game.id+':'+i,...extra});
  let spoiled=false,lastSpoil=-9,lastMate=-9;
  for(let i=0;i<game.moves.length;i++){
    if(!mine(i))continue;const r=results[i],b=classOf(r.best.score),p=classOf(r.played.score);
    // A missed mate: the owner had a forced mate and the move played keeps no mate.
    if(r.best.score.type==='mate'&&r.best.score.value>0&&!(r.played.score.type==='mate'&&r.played.score.value>0)){
      if(i-lastMate>2)add(i,'mate','mate',{mateIn:r.best.score.value});lastMate=i;continue;}
    if(phase[i]!=='Endgame')continue;
    if(b!==null&&p!==null&&p<b){spoiled=true;if(i-lastSpoil>2)add(i,'spoiled',goalOf(b));lastSpoil=i;}
  }
  // A good endgame: the first endgame position with the owner to move, won or drawn as it should be.
  const first=game.moves.findIndex((m,i)=>phase[i]==='Endgame'&&mine(i));
  if(first>=0&&!spoiled&&final!==null){const c=classOf(results[first].best.score);
    if(c!==null&&c>=1&&final>=c)add(first,'good',goalOf(c));}
  return out;
}
