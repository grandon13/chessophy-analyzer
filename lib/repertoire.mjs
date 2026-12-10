import {Chess, positionKey, moveObject, digest} from './game.mjs';
import {expected, loss} from './scoring.mjs';

// The approved practice-card contract is shared with Repertoire/Explore. Paths
// describe opponent branches; they never turn arbitrary explorer choices into answers.
export function createRepertoire(cards, version = 'unversioned') {
  const sides = {};
  for (const [side, color] of [['white','w'], ['black','b']]) {
    const own = new Map(), branches = new Map(), known = new Set(), leaves = new Set();
    const add = (map,key,code,san,meta) => {
      if(!map.has(key))map.set(key,new Map());
      map.get(key).set(code,{uci:code,san,...meta}); known.add(key);
    };
    for (const card of cards[side] || []) {
      const key=positionKey(card.fen), board=new Chess(card.fen);
      if(board.turn()!==color)throw Error('Repertoire side mismatch: '+card.id);
      const m=board.move(moveObject(card.a[0]));
      if(!m||m.san!==card.a[1])throw Error('Invalid approved repertoire answer: '+card.id);
      add(own,key,card.a[0],m.san,{role:card.a[2]||'approved',cardId:card.id,level:card.level,lessons:card.lessons||[]});
      leaves.add(positionKey(board.fen()));
      const route=new Chess();
      for(const [code,notation] of card.m) {
        const before=positionKey(route.fen()), turn=route.turn(), played=route.move(moveObject(code));
        if(!played||played.san!==notation)throw Error('Invalid repertoire route: '+card.id);
        if(turn!==color)add(branches,before,code,notation,{role:'opponent'});
      }
    }
    if(color==='w'&&cards.white?.length) {
      const first=cards.white[0].m?.[0];
      if(first) add(own,positionKey(new Chess().fen()),first[0],first[1],{role:'approved',cardId:'shared-initial-move'});
    }
    for(const key of own.keys())known.add(key);
    for(const key of branches.keys())known.add(key);
    sides[color]={own,branches,known,leaves};
  }
  const cache=new Map();
  return {version,built:cards.built,source:'/practice-cards.json',sides,
    lookup(fen,color) {
      const key=positionKey(fen),cacheKey=color+'|'+key;
      if(cache.has(cacheKey))return cache.get(cacheKey);
      const s=sides[color],board=new Chess(fen),turn=board.turn();
      // Preserve Explore's position-based reply contract, including replies
      // reached by a transposition rather than a particular stored move order.
      const allowed=turn===color?[...s.own.get(key)?.values()||[]]:board.moves({verbose:true}).filter(move=>s.own.has(positionKey(move.after))).map(move=>({uci:move.from+move.to+(move.promotion||''),san:move.san,role:'opponent'}));
      const result={key,known:allowed.length>0,leaf:!allowed.length&&s.leaves.has(key),allowed,own:turn===color};cache.set(cacheKey,result);return result;
    }};
}
export async function loadRepertoire(fetcher=fetch) {
  const response=await fetcher('/practice-cards.json');
  if(!response.ok)throw Error('Shared repertoire is unavailable ('+response.status+').');
  const raw=await response.text(),cards=JSON.parse(raw);
  if(!cards.white?.length||!cards.black?.length)throw Error('Incomplete shared repertoire.');
  const hash=await digest(raw);
  return createRepertoire(cards,hash);
}
export function compareOpening(game, repertoire, color=game.playerColor||'w') {
  const rows=[]; let previouslyKnown=true, exitedBy=null, ended=false;
  for(const [ply,move] of game.moves.entries()) {
    const here=repertoire.lookup(move.before,color),next=repertoire.lookup(move.after,color);
    const matched=here.allowed.some(m=>m.uci===move.uci);
    const resumed=!previouslyKnown&&here.known,reentry=!here.known&&next.known;
    if(resumed){exitedBy=null;ended=false;}
    let label;
    if(here.own && here.allowed.length) label=matched?'Repertoire Move':'Repertoire Deviation · pending analysis';
    else if(!here.own&&here.allowed.length) label=matched?'Known opponent response':'Opponent Deviation';
    else if(here.leaf||ended)label='Repertoire ends';
        else label=exitedBy==='opponent'?'Unprepared response':'Unknown position';
    if(here.known&&!matched&&here.allowed.length)exitedBy=here.own?'you':'opponent';
    if(matched&&here.own&&!next.known)ended=true;
    const result=game.results?.[ply];
    let objective=null,delta=null,issue=false;
    let closeCall=false;
    if(here.own&&here.allowed.length&&result?.repertoire?.version===repertoire.version&&expected(result.played?.score)!==null) {
      const eligible=result.repertoire.prepared.filter(x=>!x.bound);
      if(eligible.length) {
        const best=eligible.reduce((a,b)=>expected(a.score)>=expected(b.score)?a:b);
        delta=expected(best.score)-expected(result.played.score);
        if(!matched) {
          // The latest exact comparison decides; a close call is noted, never left open.
          closeCall=result.repertoire.stable===false||Math.abs(delta-2)<0.4;
          label=delta>2?'Bad Repertoire Deviation':'Good Repertoire Deviation';
        }
        issue=loss(result.best.score,best.score)>5;
        objective={bestPrepared:best,prepared:eligible};
      }
    }
    if(reentry)label='Repertoire Reentry';
    rows.push({ply,label,closeCall,allowed:here.allowed,matched,eligible:here.own&&here.allowed.length>0,known:here.known,leaf:here.leaf,reentry,issue,delta,objective,version:repertoire.version});
    previouslyKnown=here.known;
  }
  const eligible=rows.filter(r=>r.eligible);
  return {rows,version:repertoire.version,built:repertoire.built,color,
    eligible:eligible.length,adherent:eligible.filter(r=>r.matched).length,
    known:rows.filter(r=>r.known).length,reentries:rows.filter(r=>r.reentry).length,
    firstOwn:rows.find(r=>r.eligible&&!r.matched)?.ply??null,
    firstOpponent:rows.find(r=>r.label==='Opponent Deviation')?.ply??null};
}
