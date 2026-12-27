import { executeTask, type DatabaseRequest, type DatabaseReply } from "./databaseTasks"
import { StorageFailure } from "./storageHealth"

self.onmessage = async ({ data }: MessageEvent<DatabaseRequest>) => {
  const { id, task, args } = data
  try {
    const result = await executeTask(task, args)
    const bytes = result && typeof result === "object" && "bytes" in result ? result.bytes : undefined
    self.postMessage({ id, result } satisfies DatabaseReply, { transfer: bytes ? [bytes.buffer] : [] })
  } catch (error) {
    const cause = error instanceof StorageFailure ? error.cause : error
    self.postMessage({
      id, error: cause instanceof Error ? cause : new Error(String(cause)),
      stage: error instanceof StorageFailure ? error.stage : undefined
    } satisfies DatabaseReply)
  }
}
