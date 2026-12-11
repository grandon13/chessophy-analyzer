import {expected,clamp,loss,slowerMate} from './score-model.mjs';
import {classifyMove,GRADES} from './classification.mjs';
export * from './score-model.mjs';
export const METRIC='Review accuracy v3 · completed same-root searches, Lichess accuracy curve';
export function isUsableResult(r){return Boolean(r?.best?.pv?.length&&r?.played?.pv?.length&&r?.best?.score&&r?.played?.score&&expected(r.best.score)!==null&&expected(r.played.score)!==null&&!r.best.bound&&!r.played.bound&&Number.isFinite(r.loss));}
export const moveAccuracy = delta => delta <= 0 ? 100 : clamp(103.1668100711649 * Math.exp(-0.04354415386753951 * delta) - 3.166924740191411 + 1, 0, 100);
function deviation(values) { const mean = values.reduce((a,b) => a+b,0)/values.length; return Math.sqrt(values.reduce((a,b) => a+(b-mean)**2,0)/values.length); }
export function summary(game) {
  const results=game.results||[],complete=game.moves.length>0&&results.length===game.moves.length&&game.moves.every((m,i)=>isUsableResult(results[i]));
  const values = results.map((r, i) => isUsableResult(r) ? (game.moves[i].color === 'w' ? expected(r.played.score) : 100 - expected(r.played.score)) : null);
  const windowSize = clamp(Math.floor(results.length/10), 2, 8), windows = [];
  // Centered opening windows, then a sliding window, as in the published Lichess aggregation.
  const initial = isUsableResult(results[0]) ? (game.moves[0].color === 'w' ? expected(results[0].best.score) : 100-expected(results[0].best.score)) : null;
  const timeline = [initial, ...values];
  for (let k=0;k<Math.min(windowSize, timeline.length)-2;k++) windows.push(timeline.slice(0,windowSize));
  for (let k=0;k+windowSize<=timeline.length;k++) windows.push(timeline.slice(k,k+windowSize));
  const stats = {};
  for (const color of ['w','b']) {
    const rows = results.map((r,i) => ({r,i})).filter(x => isUsableResult(x.r) && game.moves[x.i].color === color);
    const weighted = rows.map(({r,i}) => ({a: moveAccuracy(r.loss), w: windows[i]?.every(Number.isFinite) ? clamp(deviation(windows[i]),0.5,12) : 0.5}));
    const weightedMean = weighted.length ? weighted.reduce((s,x)=>s+x.a*x.w,0)/weighted.reduce((s,x)=>s+x.w,0) : null;
    const harmonic = weighted.some(x=>x.a===0) ? 0 : weighted.length ? weighted.length/weighted.reduce((s,x)=>s+1/x.a,0) : null;
    // Mates and forced moves are excluded from ACL, and its denominator is exposed.
    const cpRows=rows.filter(({r})=>r.best.score.type==='cp'&&r.played.score.type==='cp'&&!r.forced);
    stats[color]={moves:rows.length, accuracy: complete && weighted.length ? (weightedMean+harmonic)/2 : null,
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
