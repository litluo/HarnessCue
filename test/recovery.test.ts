import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {spawn,type ChildProcess} from 'node:child_process'
import {EventEmitter,once} from 'node:events'
import {setup} from './helpers.ts'
import {Runner} from '../src/runner/index.ts'
import {Storage} from '../src/storage/index.ts'
import {stopTree} from '../src/adapters/shared.ts'
import type {Task} from '../src/contracts/tools.ts'

test('taskkill deadline kills stalled helper and waits for child exit',async()=>{
  const child=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:'ignore'})
  await once(child,'spawn')
  const killer=new EventEmitter() as ChildProcess
  let killed=false
  killer.kill=()=>{killed=true;return true}
  try{
    const warning=await stopTree(child,'win32',{},25,(()=>killer) as typeof spawn)
    assert.match(warning!,/超时.*无法确认后代/)
    assert.ok(killed)
    assert.ok(child.exitCode!==null || child.signalCode!==null)
  }finally{if(!child.killed) child.kill()}
})

test('first cancellation wins even if the task deadline passes before cleanup',async t=>{
  const {cwd}=setup(t)
  const r=new Runner()
  t.mock.timers.enable({apis:['setTimeout']})
  try{
    const job=r.start({harness:'claude',cwd,prompt:'hang',timeout_sec:1})
    const cancelling=r.cancel(job.task_id)
    t.mock.timers.tick(1200)
    assert.equal((await cancelling).status,'cancelled')
    assert.equal(r.db.task(job.task_id)?.status,'cancelled')
  }finally{t.mock.timers.reset();await r.close()}
})

for(const permanent of [true,false]) test('terminal SQLite save failure '+(permanent?'remains observable':'retries'),async t=>{
  const {cwd}=setup(t)
  const db=new Storage()
  const runner=new Runner(db)
  const save=db.save.bind(db)
  let attempts=0
  const warnings=t.mock.method(console,'error',()=>{})
  db.save=(task:Task)=>{
    if(task.status==='succeeded' && (++attempts<3 || permanent)) throw new Error('write failure')
    save(task)
  }
  try{
    const task=await runner.start({harness:'claude',cwd,prompt:'ok'}).done
    assert.equal(attempts,3)
    assert.equal(task.status,'succeeded')
    assert.equal((await runner.cancel(task.task_id)).status,'succeeded')
    assert.equal((await runner.waitForTasks({task_id:task.task_id}))[0].status,'succeeded')
    if(permanent){
      assert.match(task.warning!,/SQLite/)
      assert.equal(warnings.mock.callCount(),1)
    }else assert.equal(db.task(task.task_id)?.status,'succeeded')
  }finally{await runner.close()}
})

test('recovery cannot overwrite a terminal result committed during owner liveness check',t=>{
  const {cwd}=setup(t)
  const store=new Storage()
  const peer=new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try{
    store.save({task_id:'race',harness:'claude',cwd,mode:'write',effective_mode:'write',
      status:'running',created_at:1,duration_ms:0})
    peer.exec("UPDATE tasks SET owner='2147483647:stale'")
    const original=process.kill
    let changed=false
    t.mock.method(process,'kill',(pid:number,signal:NodeJS.Signals|number)=>{
      if(pid!==2147483647 || signal!==0) return original(pid,signal)
      changed=true
      peer.exec("UPDATE tasks SET status='succeeded', snapshot=json_set(snapshot,'$.status','succeeded','$.reply','winner')")
      throw Object.assign(new Error(),{code:'ESRCH'})
    })
    store.recover()
    assert.ok(changed)
    assert.equal(store.task('race')?.reply,'winner')
    assert.equal(store.task('race')?.status,'succeeded')
  }finally{peer.close();store.close()}
})

test('upgrade preserves existing two-table database and supports versioned sessions',t=>{
  const {cwd}=setup(t)
  const old=new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  old.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,owner INTEGER NOT NULL,status TEXT NOT NULL,snapshot TEXT NOT NULL);
    CREATE TABLE sessions(session_key TEXT,harness TEXT,cwd TEXT,snapshot TEXT NOT NULL,PRIMARY KEY(session_key,harness,cwd));`)
  const key={harness:'claude' as const,cwd,session_key:'legacy'}
  old.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run('legacy','claude',cwd,JSON.stringify({...key,nativeSessionId:'old'}))
  old.close()
  const db=new Storage()
  try{
    const lease=db.acquire(key)
    assert.equal(lease.previous?.nativeSessionId,'old')
    db.reset(key)
    assert.equal(db.release(lease,lease.previous),false)
    db.save({task_id:'upgraded',harness:'claude',cwd,mode:'read',effective_mode:'read',
      status:'succeeded',created_at:1,duration_ms:0})
    assert.equal(db.task('upgraded',true)?.status,'succeeded')
  }finally{db.close()}
})

for(const success of [true,false]) test('Windows taskkill '+(success?'success':'denial')+' reports cleanup accurately',async()=>{
  const child=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:'ignore'})
  await once(child,'spawn')
  try{
    const helper=new EventEmitter()
    let args:string[]=[]
    const launch=(_command:string,flags:string[])=>{
      args=flags
      setImmediate(()=>{
        if(success) process.kill(child.pid!,'SIGKILL')
        helper.emit('close',success?0:1)
      })
      return helper
    }
    const warning=await stopTree(child,'win32',{},1000,launch as typeof spawn)
    assert.deepEqual(args,['/PID',String(child.pid),'/T','/F'])
    assert.equal(child.killed,!success)
    assert.ok(child.exitCode!==null || child.signalCode!==null)
    if(success) assert.equal(warning,undefined)
    else assert.match(warning!,/无法确认后代/)
  }finally{if(child.exitCode===null && child.signalCode===null) child.kill()}
})

for(const close of [false,true]) test('persist terminal after three failures by '+(close?'close flush':'background retry'),async t=>{
  const {cwd}=setup(t)
  const runner=new Runner(),peer=new Storage()
  const save=runner.db.save.bind(runner.db)
  let failures=3
  runner.db.save=task=>{
    if(task.status==='succeeded' && failures-->0) throw new Error('temporary')
    save(task)
  }
  let closed=false
  try{
    const task=await runner.start({harness:'claude',cwd,prompt:'ok'}).done
    assert.match(task.warning!,/补写/)
    assert.equal(peer.task(task.task_id)?.status,'running')
    if(close){
      await runner.close()
      closed=true
    }else{
      const until=Date.now()+2500
      while(peer.task(task.task_id)?.status==='running' && Date.now()<until)
        await new Promise(resolve=>setTimeout(resolve,25))
    }
    assert.equal(peer.task(task.task_id)?.status,'succeeded')
    assert.equal(peer.task(task.task_id)?.reply,task.reply)
    assert.equal(failures,-1)
  }finally{
    if(!closed) await runner.close()
    peer.close()
  }
})
