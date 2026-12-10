import {atPosition, legalPV, moveObject, ALGORITHM} from './game.mjs';
import {expected, loss, grade, mateTransition, acceptDecision} from './scoring.mjs';
import {PROFILES} from './uci.mjs';
import {sacrificeCandidate} from './classification.mjs';

const line = (search,l=search.lines[0]) => ({...l,requestId:search.requestId,budget:search.budget,engine:search.engine,timestamp:search.timestamp});
function adjudicateImmediateDraw(game,ply,result) {
  const board=atPosition(game,ply);board.move(moveObject(result.pv[0]));
  const reason=board.isStalemate()?'Stalemate':board.isInsufficientMaterial()?'Insufficient material':null;
  return reason?{...result,score:{type:'draw',value:0},ruleOutcome:reason}:result;
}
const nearBand = value => [2,5,10,20].some(t=>Math.abs(t-value)<0.35);
const severity = value => value<5?'sound':value<10?'inaccuracy':value<20?'mistake':'blunder';
// All compared moves share one completed MultiPV iteration at the same root.
// A discovery search supplies an unrestricted candidate, then actual/prepared
// moves are explicitly included. Total nodes scale with the candidate count.
export async function compareCandidates(engine,game,ply,codes,nodes,searches=[]) {
  const discovery=await engine.search(game,ply,{nodes});searches.push(discovery);
  const roots=[...new Set([discovery.lines[0].pv[0],...codes])];
  const compared=roots.length===1?discovery:await engine.search(game,ply,{nodes:nodes*roots.length,multiPV:roots.length,rootMoves:roots});
  if(compared!==discovery)searches.push(compared);
  if(roots.some(code=>!compared.lines.some(l=>l.pv[0]===code)))throw Object.assign(Error('Incomplete same-root candidate comparison.'),{detail:{roots,returned:compared.lines.map(l=>l.pv[0]),multiPV:compared.budget?.multiPV}});
  const scores=new Map(compared.lines.map(l=>[l.pv[0],adjudicateImmediateDraw(game,ply,line(compared,l))]));
  const best=scores.get(compared.lines[0].pv[0]),discovered=scores.get(discovery.lines[0].pv[0]);
  return {best,scores,discovery,compared,disagreement:best.pv[0]!==discovery.lines[0].pv[0]&&expected(best.score)>expected(discovered.score)+0.25};
}
export async function analyzeMove(engine,game,ply,repertoire,profile=PROFILES.fast,color=game.playerColor||'w') {
  const move=game.moves[ply],board=atPosition(game,ply),own=move.color===color;
  const prepared=own&&repertoire?repertoire.lookup(move.before,color).allowed:[];
  const codes=[move.uci,...prepared.map(p=>p.uci)],searches=[];
  let nodes=profile.nodes,comparison=await compareCandidates(engine,game,ply,codes,nodes,searches);
  let best=comparison.best,played=comparison.scores.get(move.uci),rough=loss(best.score,played.score);
  const deviated=prepared.length>0&&!prepared.some(p=>p.uci===move.uci);
  const sacrifice=rough<2&&sacrificeCandidate(game,ply);
  // Look for positive critical moves too. A good played move can be the only
  // playable choice; loss-only escalation would never discover that case.
  let screened=[],greatCandidate=false;
  if(rough<2&&best.pv[0]===move.uci&&expected(played.score)>=45&&board.moves().length>=3){
    const screen=await engine.search(game,ply,{nodes:profile.nodes*2,multiPV:2});searches.push(screen);
    screened=screen.lines.map(l=>line(screen,l));
    greatCandidate=screened.length>=2&&screened[0].pv[0]===move.uci&&expected(screened[1].score)<35&&expected(screened[0].score)-expected(screened[1].score)>=10;
  }
  let verified=rough>=5||nearBand(rough)||deviated||Boolean(sacrifice)||greatCandidate||best.score.type==='mate'||played.score.type==='mate';
  if(verified){nodes=profile.verifyNodes;comparison=await compareCandidates(engine,game,ply,codes,nodes,searches);best=comparison.best;played=comparison.scores.get(move.uci);}
  const preparedValues=()=>prepared.map(p=>({...comparison.scores.get(p.uci),uci:p.uci,san:p.san,role:p.role}));
  const delta=()=>prepared.length?Math.max(...preparedValues().map(p=>expected(p.score)))-expected(played.score):null;
  let initialDelta=delta(),initialLoss=loss(best.score,played.score),stabilityChecked=false,severityStable=true,repertoireStable=true;
  if(comparison.disagreement||(deviated&&Math.abs(initialDelta-2)<0.4)||(verified&&nearBand(initialLoss))) {
    stabilityChecked=true;nodes=Math.max(nodes,profile.verifyNodes)*2;
    comparison=await compareCandidates(engine,game,ply,codes,nodes,searches);best=comparison.best;played=comparison.scores.get(move.uci);
    severityStable=severity(initialLoss)===severity(loss(best.score,played.score));
    repertoireStable=initialDelta===null||(initialDelta>2)===(delta()>2);
  }
  const stable=best.bound===null&&played.bound===null&&severityStable;
  let alternatives=screened.length?screened:[best];
  if(verified){const multiple=await engine.search(game,ply,{nodes,multiPV:profile.multipv});searches.push(multiple);alternatives=multiple.lines.map(l=>line(multiple,l));}
  const scoreLoss=loss(best.score,played.score),moveGrade=grade(best.score,played.score,best.pv[0]===move.uci,stable);
  return {ply,algorithm:ALGORITHM,profile:profile.id,scoreModel:'lichess-logistic-clip1000-v1',best,played,lines:alternatives,loss:scoreLoss,grade:moveGrade,
    stable,verified,stabilityChecked,reviewPolicy:'completed-exact-0.5-v1',forced:board.moves().length===1,tags:[mateTransition(best.score,played.score)].filter(Boolean),
    repertoire:prepared.length?{version:repertoire.version,prepared:preparedValues(),stable:repertoireStable,delta:delta()}:null,
    searches,comparisonPolicy:'same-root restricted MultiPV; common completed exact iteration; fresh unrestricted discovery',
    explanation:{bestLine:legalPV(game,ply,best.pv),playedLine:legalPV(game,ply,played.pv),material:material(board)},timestamp:new Date().toISOString()};
}
export function material(board) {
  const counts={w:{p:0,n:0,b:0,r:0,q:0},b:{p:0,n:0,b:0,r:0,q:0}};
  for(const row of board.board())for(const piece of row)if(piece&&piece.type!=='k')counts[piece.color][piece.type]++;
  const points=c=>c.p+3*c.n+3*c.b+5*c.r+9*c.q;
  return {counts,white:points(counts.w),black:points(counts.b)};
}
export async function verifyAnswer(engine,game,ply,code,profile=PROFILES.fast) {
  const searches=[];
  const run=async nodes=>{
    const comparison=await compareCandidates(engine,game,ply,[code],nodes,searches);
    const best=comparison.best,candidate=comparison.scores.get(code);
    return {comparison,best,candidate,result:acceptDecision(best.score,candidate.score)};
  };
  let r=await run(profile.verifyNodes);
  if(r.result.uncertain||r.comparison.disagreement)r=await run(profile.verifyNodes*2);
  const stable=!r.best.bound&&!r.candidate.bound;
  return {...r.result,uncertain:!stable||r.result.uncertain,accepted:stable&&!r.result.uncertain&&r.result.accepted,searches,best:r.best,candidate:r.candidate};
}
// Precomputed answers for Practice: a deep MultiPV for the strongest candidates
// plus a full-width pass over every legal move. The phone can then judge most
// answers instantly; only a move near the tolerance needs a fresh check.
export const PRACTICE_POLICY='practice-precomputed-v1';
export async function practiceSet(engine,game,ply,profile=PROFILES.fast,tolerance=4) {
  const board=atPosition(game,ply),legal=board.moves().length,searches=[];
  const deep=await engine.search(game,ply,{nodes:profile.verifyNodes*2,multiPV:Math.min(5,legal)});searches.push(deep);
  const wide=legal>5?await engine.search(game,ply,{nodes:profile.nodes*Math.min(legal,40)/4,multiPV:legal}):deep;if(wide!==deep)searches.push(wide);
  const best=adjudicateImmediateDraw(game,ply,line(deep));
  const accepted=[],near=[],rejected=[];
  for(const l of deep.lines){
    const c=adjudicateImmediateDraw(game,ply,line(deep,l)),verdict=acceptDecision(best.score,c.score,tolerance);
    (verdict.accepted&&!verdict.uncertain?accepted:verdict.uncertain?near:rejected).push(l.pv[0]);
  }
  const wideBest=expected(wide.lines[0].score);
  for(const l of wide.lines){
    const code=l.pv[0];if([...accepted,...near,...rejected].includes(code))continue;
    // A shallower full-width score only rejects clearly worse moves.
    (wideBest-expected(l.score)>tolerance+4?rejected:near).push(code);
  }
  const san=code=>{const b=atPosition(game,ply);return b.move(moveObject(code))?.san;};
  return {policy:PRACTICE_POLICY,tolerance,accepted:accepted.map(uci=>({uci,san:san(uci)})),near,rejected,
    best:{uci:best.pv[0],san:san(best.pv[0]),line:legalPV(game,ply,best.pv.slice(0,10))},
    searches:searches.map(s=>({requestId:s.requestId,budget:s.budget,depth:s.lines[0].depth,nodes:s.lines[0].nodes,engine:s.engine})),timestamp:new Date().toISOString()};
}
