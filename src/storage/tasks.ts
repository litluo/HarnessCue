import type {Task} from '../contracts/tools.ts'
import {safeActivity,sanitizeActivityText} from '../adapters/redaction.ts'

export function safeTask(task:Task):Task{
  return {...task,model:task.model && sanitizeActivityText(task.model),effort:task.effort && sanitizeActivityText(task.effort),
    reply:task.reply && sanitizeActivityText(task.reply),error:task.error && sanitizeActivityText(task.error),
    phase:task.phase && sanitizeActivityText(task.phase),warning:task.warning && sanitizeActivityText(task.warning),
    activity:task.activity && safeActivity(task.activity)}
}

export function displayTask(task:Task){
  return safeTask({...task,task_id:sanitizeActivityText(task.task_id),cwd:sanitizeActivityText(task.cwd)})
}

export const statusBudget=512*1024

// Reserve space for each remaining row and the JSON-RPC text wrapper (including escaping).
export function boundedTasks(rows:Iterable<Task>,count:number){
  let remaining=statusBudget-1024
  const result:Task[]=[]
  const size=(task:Task)=>{
    if((task.reply?.length??0)>statusBudget) return Infinity
    return Buffer.byteLength(JSON.stringify(JSON.stringify(task)))+8
  }
  for(const row of rows){
    const budget=Math.floor(remaining/Math.max(1,count-result.length))
    let task=displayTask(row)
    if(size(task)>budget){
      task={...task,truncated:true}
      if(task.reply && task.reply.length>budget/8) task.reply=Buffer.from(task.reply.slice(0,Math.floor(budget/8))).toString()
      while(task.activity?.length && size(task)>budget) task.activity=task.activity.slice(Math.ceil(task.activity.length/2))
      if(size(task)>budget){
        // Copy the prefix: a sliced V8 string could otherwise pin an entire multi-MiB reply.
        if(task.reply) task.reply=Buffer.from(task.reply.slice(0,Math.floor(budget/12))).toString()
        task.error=task.error?.slice(0,256)
      }
      if(size(task)>budget) task={...task,cwd:'',reply:undefined,phase:undefined,error:undefined,warning:undefined}
    }
    remaining-=size(task)
    result.push(task)
  }
  return result
}
