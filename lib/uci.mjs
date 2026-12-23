import {legalPV, atPosition} from './game.mjs';

export const ENGINE_FILE='stockfish-19-lite-single';
export const ENGINE_VERSION='Stockfish 19 Lite single-thread';
export const PROFILES=Object.freeze({
  fast:{id:'fast-v1',label:'Fast · phone',nodes:60000,verifyNodes:240000,multipv:3,hash:32},
  cloud:{id:'cloud-native-v1',label:'Cloud',nodes:600000,verifyNodes:2400000,multipv:5,hash:256},
  standard:{id:'standard-v1',label:'Standard',nodes:200000,verifyNodes:800000,multipv:3,hash:32},
  deep:{id:'deep-lite-v1',label:'Deep · Lite',nodes:800000,verifyNodes:2400000,multipv:5,hash:32},
});
export function parseInfo(line) {
  if(!line.startsWith('info '))return null;
  const score=line.match(/\bscore (cp|mate) (-?\d+)/),pv=line.match(/\bpv (.+)$/);
  if(!score||!pv)return null;
  const num=name=>Number(line.match(new RegExp('\\b'+name+' (\\d+)'))?.[1]||0);
  return {score:{type:score[1],value:Number(score[2])},pv:pv[1].trim().split(/\s+/),depth:num('depth'),seldepth:num('seldepth'),nodes:num('nodes'),time:num('time'),nps:num('nps'),multipv:num('multipv')||1,
    bound:line.includes(' lowerbound')?'lower':line.includes(' upperbound')?'upper':null,
    wdl:line.match(/\bwdl (\d+) (\d+) (\d+)/)?.slice(1).map(Number)||null};
}
export class UciEngine {
  constructor(options={}) {
    this.workerFactory=options.workerFactory||(()=>new Worker('/review/engine/'+ENGINE_FILE+'.js'));
    this.timeout=options.timeout||45000;this.firstWait=options.firstWait||10000;this.worker=null;this.starting=null;this.pending=null;this.sequence=0;this.session=0;this.readyWait=null;this.identity=ENGINE_VERSION;
    this.onStatus=options.onStatus||(()=>{});this.threads=options.threads||1;this.hash=options.hash||32;this.rootKey=null;this.provenance=options.provenance||{};this.engineBuild=options.engineBuild||ENGINE_FILE;
  }
  send(command){this.worker.postMessage(command);}
  async init() {
    if(this.starting)return this.starting;
    this.onStatus('Starting engine');
    // A worker that does not answer (a phone waking up, a stalled download) is replaced once before giving up.
    this.starting=new Promise((resolve,reject)=>{
      const start=last=>{
        const session=++this.session;
        const timer=setTimeout(()=>{if(last)return this.fail(new Error('The engine did not start. Try again.'));this.worker?.terminate();this.worker=null;start(true);},last?25000:this.firstWait);
        this.boot={resolve,reject,timer};
        try {
          const worker=this.workerFactory();this.worker=worker;
          worker.onerror=e=>{if(this.session===session)this.fail(new Error(e.message||'Engine worker failed.'));};
          worker.onmessage=e=>{if(this.session===session)for(const line of String(e.data).split('\n'))this.receive(line.trim());};
          worker.postMessage('uci');
        }catch(error){this.fail(error);}
      };
      start(false);
    });
    const startup=this.starting;startup.catch(()=>{if(this.starting===startup)this.starting=null;});
    return this.starting;
  }
  receive(line) {
    if(line.startsWith('id name '))this.identity=line.slice(8);
    if(line==='uciok') {
      this.send('setoption name Threads value '+this.threads);this.send('setoption name Hash value '+this.hash);
      this.send('setoption name UCI_AnalyseMode value true');this.send('setoption name UCI_ShowWDL value true');this.send('isready');
    }
    if(line==='readyok') {
      if(this.boot){const b=this.boot;this.boot=null;clearTimeout(b.timer);this.onStatus('Engine ready');b.resolve();}
      if(this.readyWait){const r=this.readyWait;this.readyWait=null;clearTimeout(r.timer);r.resolve();}
    }
    if(this.pending) {
      const info=parseInfo(line);
      if(info) {
        if(info.bound)this.pending.bounds.set(info.multipv,info);
        else {const old=this.pending.lines.get(info.multipv);
          if(!old||info.depth>=old.depth)this.pending.lines.set(info.multipv,info);
          if(!this.pending.iterations.has(info.depth))this.pending.iterations.set(info.depth,new Map());
          this.pending.iterations.get(info.depth).set(info.multipv,info);}
      }
      if(line.startsWith('bestmove ')) {
        const p=this.pending;this.pending=null;clearTimeout(p.timer);
        const completed=[...p.iterations.entries()].filter(([,values])=>values.size===p.multiPV).sort((a,b)=>b[0]-a[0]);
        const lines=[...(completed[0]?.[1]||new Map()).values()].sort((a,b)=>a.multipv-b.multipv);
        const root=atPosition(p.game,p.ply),code=line.split(/\s+/)[1];
        if(!lines.length||lines.length!==p.multiPV||!lines[0].pv.length||code==='(none)'||code==='0000'){p.reject(new Error('Engine returned no complete exact evaluation.'));return;}
        if(lines.some(x=>legalPV(p.game,p.ply,x.pv)===null)){p.reject(new Error('Engine returned an illegal continuation.'));return;}
        if(p.rootMoves?.length&&lines.some(x=>!p.rootMoves.includes(x.pv[0]))){p.reject(new Error('Engine ignored the requested root move.'));return;}
        p.resolve({requestId:p.id,engine:this.identity,engineBuild:this.engineBuild,...this.provenance,
          algorithm:'uci-same-root-v1',initialFen:p.game.initialFen,history:p.game.moves.slice(0,p.ply).map(m=>m.uci),rootFen:root.fen(),rootMoves:p.rootMoves||[],
          budget:{nodes:p.nodes,multiPV:p.multiPV,hash:this.hash,threads:this.threads,clearHash:p.clearHash},lines,lastBounds:[...p.bounds.values()],reportedBestMove:code,
          elapsedMs:Math.round(performance.now()-p.started),timestamp:new Date().toISOString()});
      }
    }
  }
  barrier(){return new Promise((resolve,reject)=>{const timer=setTimeout(()=>this.fail(new Error('Engine readiness timed out.')),10000);this.readyWait={resolve,reject,timer};this.send('isready');});}
  async search(game,ply,{nodes=60000,multiPV=1,rootMoves=[]}={}) {
    await this.init();if(this.pending||this.readyWait)throw Error('An engine search is already running.');
    const board=atPosition(game,ply);
    if(board.isCheckmate()||board.isStalemate())throw Error('Terminal position: no engine search is needed.');
    const legal=new Set(board.moves({verbose:true}).map(m=>m.from+m.to+(m.promotion||'')));
    if(rootMoves.some(m=>!legal.has(m)))throw Error('Illegal root move.');
    multiPV=Math.min(multiPV,rootMoves.length||legal.size);
    const history=game.moves.slice(0,ply).map(m=>m.uci).join(' '),rootKey=game.initialFen+'|'+history,clearHash=rootKey!==this.rootKey;
    if(clearHash)this.send('ucinewgame');this.rootKey=rootKey;this.send('setoption name MultiPV value '+multiPV);await this.barrier();
    this.send('position fen '+game.initialFen+(history?' moves '+history:''));
    return new Promise((resolve,reject)=>{
      const id=++this.sequence;
      const timer=setTimeout(()=>this.fail(new Error('Engine search timed out. Completed positions are saved; resume when ready.')),this.timeout);
      this.pending={id,resolve,reject,timer,game,ply,rootMoves,nodes,multiPV,clearHash,lines:new Map(),bounds:new Map(),iterations:new Map(),started:performance.now()};
      this.send('go nodes '+nodes+(rootMoves.length?' searchmoves '+rootMoves.join(' '):''));
    });
  }
  fail(error){
    if(this.boot){clearTimeout(this.boot.timer);this.boot.reject(error);this.boot=null;}
    if(this.readyWait){clearTimeout(this.readyWait.timer);this.readyWait.reject(error);this.readyWait=null;}
    if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(error);this.pending=null;}
    this.worker?.terminate();this.worker=null;this.starting=null;this.rootKey=null;this.session++;this.onStatus(error.name==='AbortError'?'Engine stopped':error.message);
  }
  cancel(){this.fail(new DOMException('Analysis stopped. Completed positions are saved.','AbortError'));}
}
