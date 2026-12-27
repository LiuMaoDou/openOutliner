import { executeTask, type Args, type DatabaseReply, type DatabaseRequest, type Result, type Task } from "./databaseTasks"
import { StorageFailure } from "./storageHealth"

let worker: Worker | undefined
let disabled = false
let nextId = 0
const requests = new Map<number, (reply?: DatabaseReply) => void>()

function disableWorker() {
  disabled = true
  worker?.terminate()
  worker = undefined
  for (const finish of requests.values()) finish()
}

function startWorker() {
  const instance = new Worker(new URL("./database.worker.ts", import.meta.url), { type: "module" })
  instance.onmessage = ({ data }: MessageEvent<DatabaseReply>) => requests.get(data.id)?.(data)
  instance.onerror = instance.onmessageerror = disableWorker
  return instance
}

export async function runDatabase<K extends Task>(task: K, ...args: Args<K>): Promise<Result<K>> {
  if (disabled || typeof Worker === "undefined") return executeTask(task, args)
  const id = nextId++
  const reply = await new Promise<DatabaseReply | undefined>(resolve => {
    // A blocked or missing worker must never permanently hold the data lock.
    const timer = setTimeout(disableWorker, 30_000)
    requests.set(id, reply => {
      clearTimeout(timer)
      requests.delete(id)
      resolve(reply)
    })
    try {
      worker ??= startWorker()
      worker.postMessage({ id, task, args } satisfies DatabaseRequest)
    } catch { disableWorker() }
  })
  // Only retry transport failures. A database error is authoritative; no
  // worker ever persists a write, so a fallback cannot commit it twice.
  if (!reply) return executeTask(task, args)
  if ("error" in reply) throw reply.stage ? new StorageFailure(reply.stage, reply.error) : reply.error
  return reply.result as Result<K>
}
