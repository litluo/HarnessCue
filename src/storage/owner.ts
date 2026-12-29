import {randomUUID} from 'node:crypto'

const active=new Set<string>()
export function registerOwner(){
  const owner=process.pid+':'+randomUUID()
  active.add(owner)
  return owner
}
export function retireOwner(owner:string){active.delete(owner)}

export function deadProcess(pid:number){
  if(!Number.isSafeInteger(pid) || pid<=0 || pid>0x7fffffff) return false
  try{process.kill(pid,0);return false}
  catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH'}
}

export function inactive(owner:string){
  const pid=Number(owner.split(':')[0])
  return pid===process.pid && owner.includes(':')?!active.has(owner):deadProcess(pid)
}
