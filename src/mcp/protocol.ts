import type {Runtime} from './tools.ts'
import {DomainError} from '../adapters/utils.ts'
import {appVersion} from '../contracts/tools.ts'
import {tools,record,valid} from './schema.ts'
import {executeTool} from './tools.ts'

type Id=string|number
const isId=(value:unknown):value is Id=>typeof value==='string'||(typeof value==='number'&&Number.isSafeInteger(value))
export function rpcError(id:Id|null,code:number,message:string){
  return {jsonrpc:'2.0',id,error:{code,message}}
}

export function createProtocol(runtime:Runtime){
  let state:'uninitialized'|'initializing'|'ready'|'closed'='uninitialized'
  const close=()=>{state='closed'}
  if(runtime.shutdownSignal.aborted) close()
  else runtime.shutdownSignal.addEventListener('abort',close,{once:true})
  const active=new Map<Id,Set<AbortController>>()
  return async function handle(message:unknown){
    if(!Array.isArray(message)) return single(message)
    // 初始化必须单独发送，在派发任何同批写操作之前拒绝整个批次。
    if(!message.length||message.length>32||message.some(item=>record(item)&&item.method==='initialize'))
      return rpcError(null,-32600,'Invalid Request')
    const replies=(await Promise.all(message.map(item=>single(item)))).filter(r=>r!==undefined)
    return replies.length?replies:undefined
  }

  async function single(message:unknown){
    if(!record(message)||message.jsonrpc!=='2.0'||typeof message.method!=='string'||
      (message.id!==undefined&&!isId(message.id))) return rpcError(null,-32600,'Invalid Request')
    const {id,method}=message
    const params=message.params===undefined?{}:message.params
    if(state==='closed') return id===undefined?undefined:rpcError(id,-32000,'Server closed')
    if(id===undefined){
      if(method==='notifications/initialized' && record(params) && state==='initializing') state='ready'
      if(!record(params)&&!Array.isArray(params)) return rpcError(null,-32600,'Invalid Request')
      if(method==='notifications/cancelled'&&record(params)&&isId(params.requestId)){
        const pending=active.get(params.requestId)
        if(pending?.size===1) for(const controller of pending) controller.abort()
      }
      return
    }
    const result=(result:unknown)=>({jsonrpc:'2.0',id,result})
    const invalid=()=>rpcError(id,-32602,'Invalid params')
    if(!record(params)) return invalid()
    if((method==='tools/list'||method==='tools/call') && state!=='ready')
      return rpcError(id,-32002,'Server not initialized')
    switch(method){
      case 'initialize':
        if(state!=='uninitialized') return rpcError(id,-32600,'Already initialized')
        if(typeof params.protocolVersion!=='string'||!params.protocolVersion.trim()||!record(params.capabilities)||
          !record(params.clientInfo)||typeof params.clientInfo.name!=='string'||!params.clientInfo.name.trim()||
          typeof params.clientInfo.version!=='string'||!params.clientInfo.version.trim()) return invalid()
        state='initializing'
        return result({protocolVersion:params.protocolVersion==='2024-11-05'?'2024-11-05':'2025-03-26',
          capabilities:{tools:{listChanged:false}},serverInfo:{name:'HarnessCue',version:appVersion}})
      case 'ping':return result({})
      case 'tools/list':return result({tools})
      case 'tools/call':{
        const tool=tools.find(t=>t.name===params.name)
        const args=params.arguments===undefined?{}:params.arguments
        if(!tool||!record(args)||!valid(tool.inputSchema,args)) return invalid()
        const controller=new AbortController()
        const pending=active.get(id)??new Set<AbortController>()
        active.set(id,pending)
        pending.add(controller)
        try{
          const signal=AbortSignal.any([runtime.shutdownSignal,controller.signal])
          if(signal.aborted) throw new DomainError('服务正在关闭。')
          const value=await executeTool(runtime,tool.name,args,signal)
          if(controller.signal.aborted) return
          const failed=(tool.name==='harness_ask'||tool.name==='harness_run') && 'status' in value && value.status!=='succeeded'
          return result({...(failed?{isError:true}:{}),content:[{type:'text',text:JSON.stringify(value)}]})
        }catch(e){
          if(controller.signal.aborted) return
          const text=e instanceof DomainError?e.message:'操作失败，请检查本机服务状态。'
          return result({isError:true,content:[{type:'text',text}]})
        }finally{
          pending.delete(controller)
          if(!pending.size) active.delete(id)
        }
      }
      default:return rpcError(id,-32601,'Method not found')
    }
  }
}
