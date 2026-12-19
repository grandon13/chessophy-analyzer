import {expected,clamp,loss,slowerMate} from './score-model.mjs';
import {classifyMove,GRADES} from './classification.mjs';
export * from './score-model.mjs';
export const METRIC='Review accuracy v3 · completed same-root searches, Lichess accuracy curve';
export function isUsableResult(r){return Boolean(r?.best?.pv?.length&&r?.played?.pv?.length&&r?.best?.score&&r?.played?.score&&expected(r.best.score)!==null&&expected(r.played.score)!==null&&!r.best.bound&&!r.played.bound&&Number.isFinite(r.loss));}
export const moveAccuracy = delta => delta <= 0 ? 100 : clamp(103.1668100711649 * Math.exp(-0.04354415386753951 * delta) - 3.166924740191411 + 1, 0, 100);
function deviation(values) { const mean = values.reduce((a,b) => a+b,0)/values.length; return Math.sqrt(values.reduce((a,b) => a+(b-mean)**2,0)/values.length); }
// Game phases, as Lichess divides a game: the opening ends once 10 or fewer queens, rooks, bishops
// and knights remain, or either back rank is thinned to fewer than 4 pieces; the endgame starts at 6 or fewer.
export const PHASES=['Opening','Middlegame','Endgame'];
// Game phases as Lichess divides them (scalachess Divider): the middlegame starts when 10 or fewer
// queens, rooks, bishops and knights remain, when either side has fewer than 4 pieces on its own back rank,
// or when the two armies are mixed (mixedness over 150); the endgame at 6 or fewer.
const MIX={0:{1:y=>1+y,2:y=>y<6?2+(6-y):0,3:y=>y<7?3+(7-y):0,4:y=>y<7?3+(7-y):0},1:{0:y=>1+(8-y),1:y=>5+Math.abs(4-y),2:y=>4+(7-y),3:y=>5+(7-y)},
 2:{0:y=>y>2?2+(y-2):0,1:y=>4+(y-1),2:()=>7},3:{0:y=>y>1?3+(y-1):0,1:y=>5+(y-1)},4:{0:y=>y>1?3+(y-1):0}};
function boardOf(fen){
  const at=Array.from({length:8},()=>Array(8).fill(0));// at[rank 0..7 from White's side][file]: 1 White, 2 Black
  fen.split(' ')[0].split('/').forEach((row,i)=>{let f=0;for(const c of row){if(c>='1'&&c<='8')f+=Number(c);else{at[7-i][f]=c===c.toUpperCase()?1:2;f++;}}});
  return at;
}
export function mixedness(fen){
  const at=boardOf(fen);let acc=0;
  for(let y=0;y<7;y++)for(let x=0;x<7;x++){
    let w=0,b=0;for(const [dy,dx] of [[0,0],[0,1],[1,0],[1,1]]){const v=at[y+dy][x+dx];if(v===1)w++;else if(v===2)b++;}
    acc+=MIX[w]?.[b]?.(y+1)||0;
  }
  return acc;
}
export function phaseOf(fen,openingOver=false){
  const pieces=(fen.split(' ')[0].match(/[qrbnQRBN]/g)||[]).length;
  if(pieces<=6)return 'Endgame';
  if(openingOver||pieces<=10)return 'Middlegame';
  const at=boardOf(fen),own=(rank,side)=>at[rank].filter(v=>v===side).length;
  return own(0,1)<4||own(7,2)<4||mixedness(fen)>150?'Middlegame':'Opening';
}
export const PHASE_MIN=3;
export function phasesOf(game){let over=false;return game.moves.map(m=>{const p=phaseOf(m.before,over);if(p!=='Opening')over=true;return p;});}
const accuracyOf=list=>{if(!list.length)return null;const mean=list.reduce((s,x)=>s+x.a*x.w,0)/list.reduce((s,x)=>s+x.w,0),harm=list.some(x=>x.a===0)?0:list.length/list.reduce((s,x)=>s+1/x.a,0);return (mean+harm)/2;};
export function summary(game) {
  const results=game.results||[],complete=game.moves.length>0&&results.length===game.moves.length&&game.moves.every((m,i)=>isUsableResult(results[i]));
  const values = results.map((r, i) => isUsableResult(r) ? (game.moves[i].color === 'w' ? expected(r.played.score) : 100 - expected(r.played.score)) : null);
  const windowSize = clamp(Math.floor(results.length/10), 2, 8), windows = [];
  // Centered opening windows, then a sliding window, as in the published Lichess aggregation.
  const initial = isUsableResult(results[0]) ? (game.moves[0].color === 'w' ? expected(results[0].best.score) : 100-expected(results[0].best.score)) : null;
  const timeline = [initial, ...values];
  for (let k=0;k<Math.min(windowSize, timeline.length)-2;k++) windows.push(timeline.slice(0,windowSize));
  for (let k=0;k+windowSize<=timeline.length;k++) windows.push(timeline.slice(k,k+windowSize));
  const stats = {}, phase = phasesOf(game);
  for (const color of ['w','b']) {
    const rows = results.map((r,i) => ({r,i})).filter(x => isUsableResult(x.r) && game.moves[x.i].color === color);
    const weighted = rows.map(({r,i}) => ({a: moveAccuracy(r.loss), w: windows[i]?.every(Number.isFinite) ? clamp(deviation(windows[i]),0.5,12) : 0.5}));
    const weightedMean = weighted.length ? weighted.reduce((s,x)=>s+x.a*x.w,0)/weighted.reduce((s,x)=>s+x.w,0) : null;
    const harmonic = weighted.some(x=>x.a===0) ? 0 : weighted.length ? weighted.length/weighted.reduce((s,x)=>s+1/x.a,0) : null;
    // Mates and forced moves are excluded from ACL, and its denominator is exposed.
    const cpRows=rows.filter(({r})=>r.best.score.type==='cp'&&r.played.score.type==='cp'&&!r.forced);
    // Accuracy per phase (opening, middlegame, endgame), same formula on that phase's moves; a phase with
    // fewer than PHASE_MIN of the side's moves gets none (shown as a dash).
    const phases={};for(const ph of PHASES){const part=weighted.filter((_,k)=>phase[rows[k].i]===ph);phases[ph]=complete&&part.length>=PHASE_MIN?accuracyOf(part):null;}
    stats[color]={moves:rows.length, accuracy: complete && weighted.length ? (weightedMean+harmonic)/2 : null, phases,
      acpl:cpRows.length?cpRows.reduce((s,{r})=>s+Math.max(0,r.best.score.value-r.played.score.value),0)/cpRows.length:null, aclCount:cpRows.length,
      counts:Object.fromEntries(GRADES.map(g=>[g,rows.filter(({r,i})=>classifyMove(game,i,r).label===g).length]))};
  }
  return {complete,analyzed:results.filter(isUsableResult).length,total:game.moves.length,stats,method:METRIC,closeCalls:results.filter(r=>isUsableResult(r)&&r.stable===false).length};
}
export function acceptDecision(best, candidate, tolerance=4) {
  const d=loss(best,candidate); if(d===null) return {accepted:false,uncertain:true};
  if (best.type==='mate'&&best.value>0) return {accepted:candidate.type==='mate'&&candidate.value>0&&!slowerMate(best,candidate),uncertain:candidate.type!=='mate'&&candidate.type!=='draw'};
  if (candidate.type==='mate'&&candidate.value<0 && !(best.type==='mate'&&best.value<0)) return {accepted:false,uncertain:false};
  // Keep a clear advantage and avoid accepting losing answers in balanced defenses.
  if (best.type==='cp' && candidate.type==='cp' && best.value>=150 && candidate.value<100) return {accepted:false,uncertain:false};
  if (best.type==='cp' && candidate.type==='cp' && best.value>=-50 && candidate.value<-100) return {accepted:false,uncertain:false};
  return {accepted:d<=tolerance,uncertain:Math.abs(d-tolerance)<0.35};
}
