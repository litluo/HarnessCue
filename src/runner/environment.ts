import {agentEnvironment} from '../adapters/shared.ts'
import {DomainError} from '../adapters/utils.ts'

function setting(env:NodeJS.ProcessEnv,key:string,fallback:number){
  const value=env[key]??String(fallback)
  if(!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new DomainError(key+' 必须为非负整数。')
  return Number(value)
}
export const queuedLimit=()=>setting(process.env,'HARNESSCUE_MAX_QUEUED',32)
export const queuedPromptBytes=4*1024*1024

export function concurrency(){
  const limit=setting(process.env,'HARNESSCUE_MAX_CONCURRENCY',4)
  if(!limit) throw new DomainError('并发上限必须大于 0。')
  return limit
}
export function delegation(env=process.env){
  const depth=setting(env,'HARNESSCUE_DEPTH',0)
  const max=setting(env,'HARNESSCUE_MAX_DEPTH',1)
  if(depth>=max) throw new DomainError('已达到 HARNESSCUE_MAX_DEPTH 递归深度上限，拒绝委派。')
  return {HARNESSCUE_DEPTH:String(depth+1),HARNESSCUE_MAX_DEPTH:String(max)}
}
export function childEnvironment(overrides?:NodeJS.ProcessEnv):NodeJS.ProcessEnv{
  return {...agentEnvironment({...process.env,...overrides}),...delegation()}
}
