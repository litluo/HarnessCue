import {directory,type Runner} from '../runner/index.ts'
import type {Inputs,Outputs} from '../contracts/tools.ts'

export type Runtime=Runner
type Handlers={[K in keyof Inputs]:(runner:Runner,args:Inputs[K],signal:AbortSignal)=>Promise<Outputs[K]>}

const handlers:Handlers={
  async harness_list(r,args,signal){return {harnesses:await r.list(args,signal)}},
  async harness_ask(r,args,signal){
    return r.start({...args,mode:args.mode??(args.cwd?'read':'text')},signal).done
  },
  async harness_run(r,args,signal){return r.start({...args,mode:'write'},signal).done},
  async harness_start(r,args){return {task_id:r.start(args).task_id}},
  async harness_status(r,args,signal){return {tasks:await r.waitForTasks(args,signal)}},
  async harness_cancel(r,args){return r.cancel(args.task_id)},
  async harness_sessions(r,{action,cwd,...rest}){
    const filter={...rest,cwd:cwd && directory(cwd)}
    return action==='list'?{sessions:r.db.sessions(filter)}:{reset:r.resetSessions(filter)}
  }
}

// Called only after the matching input schema has validated the entire object.
export function executeTool<K extends keyof Inputs>(runner:Runner,name:K,args:unknown,signal:AbortSignal){
  return handlers[name](runner,args as Inputs[K],signal)
}
