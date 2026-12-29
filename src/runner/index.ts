import {randomUUID} from 'node:crypto'
import {realpathSync,statSync} from 'node:fs'
import {EventEmitter} from 'node:events'
import {harnessAdapter,harnessAdapters} from '../adapters/registry.ts'
import {containsPath,DomainError} from '../adapters/utils.ts'
import {boundedTasks,safeTask} from '../storage/tasks.ts'
import {bounded,sanitizeActivityText} from '../adapters/redaction.ts'
import {harnessInventory} from '../harnesses/index.ts'
import {isEffortId,isModelId} from '../harnesses/models.ts'
import type {HarnessId} from '../contracts/agents.ts'
import type {Task,Start,Inputs,SessionFilter} from '../contracts/tools.ts'
import {Storage} from '../storage/index.ts'
import {concurrency,delegation,queuedLimit,queuedPromptBytes} from './environment.ts'
import {execute,type Turn} from './execute.ts'

type Job={
  task:Task
  input:Start
  controller:AbortController
  lock?:string
  timer?:NodeJS.Timeout
  cause?:'cancelled'|'interrupted'|'timeout'
  done:Promise<Task>
  finish:(task:Task)=>void
}
export function directory(path:string){
  try{
    if(path.trim() && statSync(path).isDirectory()) return realpathSync.native(path)
  }catch{}
  throw new DomainError('cwd 必须是存在且可访问的目录。')
}
export class Runner {
  readonly db:Storage
  private max=concurrency()
  private maxQueued=queuedLimit()
  private retryTimer?:NodeJS.Timeout
  private backoff=100
  private shutdown=new AbortController()
  readonly shutdownSignal=this.shutdown.signal
  private scans=new Map<HarnessId,ReturnType<typeof harnessInventory>>()
  private unsaved=new Map<string,Task>()
  private jobs=new Map<string,Job>()
  private events=new EventEmitter().setMaxListeners(0)
  private locks=new Set<string>()
  private blockedWrites=new Map<string,string>()
  private running=0

  constructor(db=new Storage()){
    this.db=db
    for(const {id} of harnessAdapters)
      this.scans.set(id,harnessInventory(undefined,{id,signal:this.shutdownSignal}))
  }
  async list({harness,refresh}:Inputs['harness_list']={},signal?:AbortSignal){
    const scans=harness?[this.scans.get(harness)!]:[...this.scans.values()]
    return (await Promise.all(scans.map(scan=>scan(refresh,signal)))).flat()
  }
  private writeBlockReason(cwd:string){
    for(const [blocked,reason] of this.blockedWrites){
      if(containsPath(blocked,cwd) || containsPath(cwd,blocked)) return reason
    }
  }
  private checkWrite(cwd:string){
    const reason=this.writeBlockReason(cwd)
    if(reason) throw new DomainError(reason)
  }
  start(input:Start,signal?:AbortSignal){
    delegation()
    this.shutdownSignal.throwIfAborted()
    signal?.throwIfAborted()
    const {harness,mode='write',model,effort,session_key}=input
    if(!input.prompt.trim() || (model!==undefined && !isModelId(model)) || (effort!==undefined && !isEffortId(effort)))
      throw new DomainError('无效的 prompt、model 或 effort。')
    const cwd=directory(input.cwd??(mode==='write'?'':process.cwd()))
    if(mode==='write') this.checkWrite(cwd)
    const capabilities=harnessAdapter(harness).capabilities
    if(effort && !capabilities.supportsEffort) throw new DomainError(harness+' 当前入口不支持显式 effort。')
    if(mode==='write' && !capabilities.supportsWrite) throw new DomainError(capabilities.sessionNote)
    const lock=session_key && !input.ephemeral && capabilities.supportsSessionResume?JSON.stringify([harness,cwd,session_key]):undefined
    if(this.running>=this.max || (lock && this.locks.has(lock))){
      const queued=[...this.jobs.values()].filter(job=>job.task.status==='queued')
      if(queued.length>=this.maxQueued) throw new DomainError('等待队列任务数已达上限。')
      const bytes=queued.reduce((sum,job)=>sum+Buffer.byteLength(job.input.prompt),Buffer.byteLength(input.prompt))
      if(bytes>queuedPromptBytes) throw new DomainError('等待队列 prompt 总量超过 4 MiB。')
    }
    // Reserve one fallback slot for every accepted task. Never evict an unsaved terminal state.
    if(this.jobs.size+this.unsaved.size>=this.max+this.maxQueued){
      this.flushTasks()
      if(this.jobs.size+this.unsaved.size>=this.max+this.maxQueued)
        throw new DomainError('待补写任务过多，请检查 SQLite。')
    }
    const task:Task={task_id:randomUUID(),status:'queued',created_at:Date.now(),duration_ms:0,
      harness,mode,cwd,model,effort,effective_mode:mode==='read' && !capabilities.supportsWorkspaceRead?'text':mode,activity:[]}
    this.db.save(task)
    const controller=new AbortController()
    let finish!:Job['finish']
    const done=new Promise<Task>(resolve=>{finish=resolve})
    const job={task,input:{...input},lock,controller,done,finish}
    this.jobs.set(task.task_id,job)
    const abort=()=>this.stop(job,this.shutdownSignal.aborted?'interrupted':'cancelled')
    signal?.addEventListener('abort',abort,{once:true})
    void done.then(()=>signal?.removeEventListener('abort',abort))
    this.pump()
    return {task_id:task.task_id,done}
  }
  private pump(){
    if(this.shutdownSignal.aborted) return
    for(const job of this.jobs.values()){
      if(this.running>=this.max) break
      if(job.task.status!=='queued' || (job.lock && this.locks.has(job.lock))) continue
      const blocked=job.task.mode==='write' && this.writeBlockReason(job.task.cwd)
      if(blocked){
        job.task.status='failed'
        job.task.error=blocked
        this.complete(job)
        continue
      }
      if(job.lock) this.locks.add(job.lock)
      this.running++
      void this.run(job)
    }
  }
  private async run(job:Job){
    const {task,input,controller}=job
    task.status='running'
    task.started_at=Date.now()
    let seq=0
    const turn:Turn={
      // A concurrent cancellation can finish during asynchronous preflight.
      beforeWrite:()=>this.checkWrite(task.cwd),
      blockWrite:pid=>this.blockedWrites.set(task.cwd,
        '任务 '+task.task_id+'（PID '+pid+'）未确认进程树清理完成。已阻止此目录写入，请检查残余进程后重启服务。')
    }
    if(input.timeout_sec) job.timer=setTimeout(()=>this.stop(job,'timeout'),input.timeout_sec*1000)
    try{
      this.db.save(task)
      if(job.lock) turn.lease=this.db.acquire({harness:task.harness,cwd:task.cwd,session_key:input.session_key!})
      if(task.effective_mode==='read') harnessAdapter(task.harness).preflightRead?.(task.cwd,task.cwd)
      const scan=this.scans.get(task.harness)!
      const [entry]=await scan(false,controller.signal)
      controller.signal.throwIfAborted()
      const [catalog]=task.effective_mode==='text'?[entry]:await scan.workspace([entry],task.cwd,controller.signal)
      await execute(task,input,catalog,turn,controller.signal,event=>{
        const events=task.activity!
        const summary=bounded(event)
        task.phase=summary.label
        events.push({...summary,seq:++seq,at:new Date().toISOString()})
        if(events.length>64) events.shift()
      })
      controller.signal.throwIfAborted()
      task.status='succeeded'
    }catch(error){
      task.status=job.cause==='cancelled'||job.cause==='interrupted'?job.cause:'failed'
      task.error=job.cause==='timeout'?'任务超时，已请求终止。':job.cause?
        (task.cleanup_incomplete?'已请求停止，未确认进程树清理完成。':'任务已停止。'):
        error instanceof DomainError?sanitizeActivityText(error.message):'执行失败，请检查本地环境与入口。'
    }finally{
      clearTimeout(job.timer)
      this.db.flushLeases()
      if(turn.lease && !this.db.finishLease(turn.lease,turn.next)){
        task.warning=[task.warning,'会话租约释放失败，等待重试。'].filter(Boolean).join(' ')
        this.scheduleFlush()
      }
      this.running--
      if(job.lock) this.locks.delete(job.lock)
      this.complete(job)
      this.pump()
    }
  }
  private scheduleFlush(){
    if(this.retryTimer || this.shutdownSignal.aborted) return
    this.retryTimer=setTimeout(()=>{
      this.retryTimer=undefined
      this.flushTasks()
      this.db.flushLeases()
      const pending=this.unsaved.size>0 || this.db.hasPendingReleases
      this.backoff=pending?Math.min(5000,this.backoff*2):100
      if(pending) this.scheduleFlush()
    },this.backoff).unref()
  }
  private flushTasks(){
    const deadline=Date.now()+100
    for(const [id,task] of [...this.unsaved]){
      this.unsaved.delete(id)
      try{this.db.save(task)}
      catch{this.unsaved.set(id,task)}
      if(Date.now()>=deadline) break
    }
  }
  private complete(job:Job){
    const {task}=job
    task.finished_at=Date.now()
    task.duration_ms=task.finished_at-(task.started_at??task.created_at)
    const safe=safeTask(task)
    for(let attempt=1;attempt<=3;attempt++){
      try{this.db.save(safe);break}
      catch{
        if(attempt<3) continue
        this.unsaved.set(task.task_id,{...safe})
        safe.warning=[safe.warning,'终态写入 SQLite 失败，已安排补写。'].filter(Boolean).join(' ')
        console.error(safe.warning,task.task_id)
        this.scheduleFlush()
      }
    }
    this.jobs.delete(task.task_id)
    job.finish(safe)
    this.events.emit('end',task.task_id)
  }
  private stop(job:Job,cause:Job['cause']='cancelled'){
    if(job.cause) return job.done
    job.cause=cause
    clearTimeout(job.timer)
    job.controller.abort()
    if(job.task.status==='queued'){
      job.task.status=cause==='interrupted'?'interrupted':'cancelled'
      this.complete(job)
    }
    return job.done
  }
  resetSessions(filter:SessionFilter){return this.db.reset(filter)}
  async cancel(id:string){
    const job=this.jobs.get(id)
    const task=job?await this.stop(job):this.unsaved.get(id)??this.db.task(id,true)
    if(!task) throw new DomainError('任务不存在。')
    if(task.status==='queued' || task.status==='running')
      throw new DomainError('任务归属其他服务实例，请从启动该任务的宿主取消。')
    return boundedTasks([task],1)[0]
  }
  private *snapshots(ids:string[],includeActivity=false){
    for(const id of ids){
      const live=this.jobs.get(id)?.task
      const task=live?safeTask(live):this.unsaved.get(id)??this.db.task(id,true)
      if(!task) continue
      const duration_ms=task.finished_at?task.duration_ms:Date.now()-(task.started_at??task.created_at)
      yield {...task,duration_ms,activity:includeActivity?task.activity:undefined}
    }
  }
  async waitForTasks(options:Inputs['harness_status'],signal=this.shutdownSignal){
    const {task_id,task_ids,include_activity,wait_ms=0,limit}=options
    const ids=task_id?[task_id,...task_ids??[]]:task_ids
    const rows=this.db.statuses(ids,Math.min(100,limit??ids?.length??20))
    const pending=rows.filter(row=>!this.unsaved.has(row.id) && ['queued','running'].includes(row.status))
    if(wait_ms>0 && pending.length && pending.length===rows.length && !signal.aborted){
      const remote=pending.filter(row=>row.owner!==this.db.owner).map(row=>row.id)
      const events=this.events
      await new Promise<void>((resolve,reject)=>{
        const end=(id:string)=>{if(pending.some(row=>row.id===id)) finish()}
        const timer=setTimeout(finish,Math.min(wait_ms,30000))
        // Local jobs publish completion. Only foreign owners need bounded SQLite checks.
        const poll=remote.length?setInterval(()=>{
          try{
            if(this.db.statuses(remote,remote.length).some(r=>!['queued','running'].includes(r.status))) finish()
          }catch(error){reject(error);finish()}
        },150):undefined
        function finish(){
          clearTimeout(timer)
          clearInterval(poll)
          events.off('end',end)
          signal.removeEventListener('abort',finish)
          resolve()
        }
        events.on('end',end)
        signal.addEventListener('abort',finish,{once:true})
      })
    }
    return boundedTasks(this.snapshots(rows.map(row=>row.id),include_activity),rows.length)
  }
  async close(){
    this.shutdown.abort()
    clearTimeout(this.retryTimer)
    await Promise.all([...this.jobs.values()].map(job=>this.stop(job,'interrupted')))
    await Promise.all([...this.scans.values()].map(scan=>scan.drain()))
    for(let i=0;i<3 && this.unsaved.size;i++) this.flushTasks()
    if(this.unsaved.size) console.error('关闭时仍有未落盘的终态任务',this.unsaved.size)
    this.db.close()
  }
}
