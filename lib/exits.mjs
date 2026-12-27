// Where a game leaves the owner's repertoire (read only): you played something else, your opponent played a
// move the repertoire does not have, or the line simply ends. Used by the repertoire study (mode=pick links=exits).
import {expected} from './score-model.mjs';
export function exitOf(game,repertoire){
  const me=game.playerColor,val=i=>{const r=game.results?.[i];if(!r?.best?.score)return null;const e=expected(r.best.score);return e===null?null:Math.round(game.moves[i].color===me?e:100-e);};
  let depth=0,asked=0,right=0,exit=null;
  for(const [i,m] of game.moves.entries()){
    const here=repertoire.lookup(m.before,me),hit=here.allowed.some(a=>a.uci===m.uci);
    if(here.own&&here.allowed.length){asked++;if(hit)right++;}
    if(exit)continue;
    if(here.own&&here.allowed.length){if(hit){depth++;continue;}exit={i,who:'you'};}
    else if(!here.own&&here.allowed.length){if(hit)continue;exit={i,who:'opp'};}
    else exit={i,who:'end'};
    const back=game.moves.slice(i+1,i+7).findIndex(x=>repertoire.lookup(x.before,me).allowed.length>0);
    // Your losses (win %) in your next 5 moves outside the repertoire.
    const next=[];for(let k=i;k<game.moves.length&&next.length<5;k++)if(game.moves[k].color===me)next.push(Math.round(game.results?.[k]?.loss??0));
    Object.assign(exit,{fen:m.before.split(' ').slice(0,4).join(' '),san:m.san,want:here.allowed.map(a=>a.san).slice(0,6),line:game.moves.slice(0,i).map(x=>x.san).join(' '),at:val(i),later:val(Math.min(i+10,game.moves.length-1)),loss:Math.round(game.results?.[i]?.loss??-1),next,back:back>=0});
  }
  return {depth,asked,right,exit};
}
