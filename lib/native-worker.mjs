import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
export class NativeWorker {
  constructor(file) {
    this.child=spawn(file,[],{stdio:['pipe','pipe','pipe']});
    this.rl=createInterface({input:this.child.stdout});
    this.rl.on('line',line=>this.onmessage?.({data:line}));
    this.child.on('error',error=>this.onerror?.(error));
    this.child.on('exit',(code,signal)=>{if(!this.stopped&&code!==0)this.onerror?.({message:'Native engine exited: '+code+' '+signal});});
    this.stderr='';this.child.stderr.on('data',data=>{this.stderr+=data.toString();});
  }
  postMessage(command){this.child.stdin.write(command+'\n');}
  terminate(){this.stopped=true;this.rl.close();this.child.kill('SIGTERM');}
}
