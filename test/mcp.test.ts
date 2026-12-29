import {test} from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {setup} from './helpers.ts'
import {host} from './host.ts'
import {tools,valid} from '../src/mcp/schema.ts'
import {createProtocol} from '../src/mcp/protocol.ts'
import {Runner} from '../src/runner/index.ts'
import {Storage} from '../src/storage/index.ts'

const init=(protocolVersion:string)=>({protocolVersion,clientInfo:{name:'test',version:'1'},capabilities:{}})
test('protocol versions, invalid requests, strict tool schemas',async()=>{
  const r=new Runner(new Storage(':memory:'))
  try{
    const req={jsonrpc:'2.0',method:'initialize',id:0}
    const handle=createProtocol(r)
    const ready={jsonrpc:'2.0',method:'notifications/initialized'}
    for(const v of ['2024-11-05','2025-03-26']){
      const handle=createProtocol(r)
      await handle(ready)
      assert.match(JSON.stringify(await handle({...req,method:'ping'})),/result/)
      for(const method of ['tools/list','tools/call'])
        assert.match(JSON.stringify(await handle({...req,method})),/-32002/)
      assert.match(JSON.stringify(await handle({...req,params:init(v)})),new RegExp(v))
      assert.match(JSON.stringify(await handle({...req,params:init(v)})),/Already initialized/)
      assert.match(JSON.stringify(await handle({...req,method:'tools/list'})),/-32002/)
      assert.equal(await handle(ready),undefined)
      assert.match(JSON.stringify(await handle({...req,method:'tools/list'})),/harness_list/)
      assert.match(JSON.stringify(await handle({...req,params:init(v)})),/Already initialized/)
    }
    assert.match(JSON.stringify(await handle({...req,method:'other'})),/-32601/)
    assert.match(JSON.stringify(await handle([])),/-32600/)
    const check=(name:string,args:unknown)=>valid(tools.find(t=>t.name===name)!.inputSchema,args)
    const input={harness:'claude',prompt:'hello'}
    assert.ok(!check('harness_start',input))
    assert.ok(check('harness_start',{...input,mode:'read'}))
    assert.ok(!check('harness_ask',{...input,mode:'write'}))
    assert.ok(!check('harness_run',{...input,cwd:' '}))
    for(const tool of ['harness_run','harness_start']){
      const write={...input,cwd:'/repo',isolation:'worktree'}
      assert.ok(check(tool,write))
      assert.ok(!check(tool,{...write,session_key:'invalid'}))
      assert.ok(!check(tool,{...write,mode:'read'}))
      assert.ok(!check(tool,{...write,mode:'text'}))
      assert.ok(check(tool,{...write,isolation:'inplace',session_key:'ok'}))
    }
    assert.ok(check('harness_status',{wait_ms:150000}))
    assert.ok(!check('harness_status',{wait_ms:150001}))
    assert.ok(check('harness_worktrees',{action:'remove',worktree_id:'wt-id',dry_run:true,force:true}))
    assert.ok(check('harness_worktrees',{action:'prune',all_repos:true,dry_run:true}))
    assert.ok(!check('harness_worktrees',{action:'prune',all_repos:'true'}))
    assert.ok(!check('harness_worktrees',{action:'remove'}))
    assert.ok(!check('harness_worktrees',{action:'prune',worktree_id:'wt-id'}))
    assert.ok(!check('harness_ask',{...input,model:'--config'}))
    assert.ok(!check('harness_status',{task_ids:[]}))
    assert.ok(!check('harness_sessions',{action:'delete'}))
    assert.ok(!check('harness_list',JSON.parse('{"__proto__":{}}')))
  }finally{await r.close()}
})

test('stdio real CLI: monitor, seven core tools, pure JSON lines and synchronous cancellation',{timeout:20000},async t=>{
  const {root,cwd}=setup(t)
  // Keep the full monitor scan offline on developer machines.
  for(const name of ['CODEX','DSH','ANTIGRAVITY','COPILOT']){
    const key='HARNESSCUE_ENTRY_'+name,old=process.env[key]
    process.env[key]=root+'/missing-'+name
    t.after(()=>{if(old===undefined) delete process.env[key];else process.env[key]=old})
  }
  let id=0
  const pending=new Map<number|null,(reply:any)=>void>()
  const server=host(root,line=>{
    const message=JSON.parse(line)
    assert.equal(message.jsonrpc,'2.0')
    const resolve=pending.get(message.id)
    assert.ok(resolve,'unexpected stdout: '+line)
    pending.delete(message.id)
    resolve(message)
  })
  const exit=once(server.child,'close')
  t.signal.addEventListener('abort',()=>{if(server.child.exitCode===null) server.end()},{once:true})
  function request(method:string,params:unknown={}){
    const current=++id
    return new Promise<any>(resolve=>{
      pending.set(current,resolve)
      server.send(JSON.stringify({jsonrpc:'2.0',id:current,method,params}))
    })
  }
  async function call(name:string,args:unknown,failed=false){
    const {result,error}=await request('tools/call',{name:'harness_'+name,arguments:args})
    assert.ok(result,JSON.stringify(error))
    assert.equal(Boolean(result.isError),failed,result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  try{
    const parseError=new Promise<any>(resolve=>pending.set(null,resolve))
    server.send('{bad')
    assert.equal((await parseError).error.code,-32700)
    assert.equal((await request('initialize',{...init('2025-03-26'),capabilities:{extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}}})).result.serverInfo.name,'HarnessCue')
    server.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    assert.deepEqual((await request('ping')).result,{})
    const overflow=new Promise<any>(resolve=>pending.set(null,resolve))
    server.send(JSON.stringify(Array.from({length:33},(_,id)=>({jsonrpc:'2.0',method:'ping',id}))))
    assert.equal((await overflow).error.code,-32003)
    const [{uri}]=(await request('resources/list')).result.resources
    assert.equal(uri,'ui://harnesscue/monitor.html')
    assert.match((await request('resources/read',{uri})).result.contents[0].text,/HarnessCue Monitor/)
    const listed=(await request('tools/list')).result.tools
    assert.equal(listed.length,10)
    assert.ok(listed.every((tool:any)=>tool.annotations && tool.inputSchema.additionalProperties===false))
    const invalid=await request('tools/call',{name:'harness_status',arguments:{wait_ms:150001}})
    assert.equal(invalid.error.code,-32602)
    const harness='claude'
    assert.equal((await call('list',{harness,refresh:true})).harnesses[0].status,'ready')
    const input={harness,prompt:'answer',cwd,model:'claude-sonnet-4-6',effort:'low'}
    const ask=await call('ask',{...input,session_key:'demo'})
    assert.ok(JSON.parse(ask.reply).args.includes('Read,Glob,Grep'))
    assert.equal((await call('run',input)).status,'succeeded')
    const opened=(await request('tools/call',{name:'harness_open_monitor',arguments:{}})).result
    assert.equal(opened.structuredContent.tab,'tasks')
    assert.equal(opened.structuredContent.harnesses.length,5)
    const snapshot=await call('app_snapshot',{task_id:ask.task_id})
    assert.equal(snapshot.detail.task_id,ask.task_id)
    assert.equal(snapshot.sessions.length,1)
    assert.equal((await call('sessions',{action:'list'})).sessions.length,1)
    assert.equal((await call('sessions',{action:'reset',session_key:'demo'})).reset,1)
    const {task_id}=await call('start',{...input,prompt:'slow'})
    const status=await call('status',{task_ids:[task_id],wait_ms:5000,include_activity:true})
    assert.equal(status.tasks[0].status,'succeeded')
    const long=await call('start',{...input,prompt:'hang'})
    assert.equal((await call('cancel',long)).status,'cancelled')
    server.send(JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',
      params:{name:'harness_ask',arguments:{...input,prompt:'hang'}}}))
    server.send(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}}))
    const latest=await call('status',{limit:1,wait_ms:5000})
    assert.equal(latest.tasks[0].status,'cancelled')
    assert.deepEqual((await request('ping')).result,{})
  }finally{
    server.end()
    assert.equal((await exit)[0],0)
  }
})
