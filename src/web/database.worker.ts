import { openPages } from "./opfsDatabase"
import { enablePageWrites, executeTask, type DatabaseRequest, type DatabaseReply } from "./databaseTasks"
import { StorageFailure } from "./storageHealth"

enablePageWrites(openPages)

self.onmessage = async ({ data }: MessageEvent<DatabaseRequest>) => {
  const { id, task, args } = data
  try {
    const result = await executeTask(task, args)
    const bytes = result && typeof result === "object" && "bytes" in result ? result.bytes : undefined
    const update = result && typeof result === "object" && "update" in result ? result.update : undefined
    const transfer = bytes ? [bytes.buffer] : update?.blocks.map(block => block.bytes.buffer) ?? []
    self.postMessage({ id, result } satisfies DatabaseReply, { transfer })
  } catch (error) {
    const cause = error instanceof StorageFailure ? error.cause : error
    self.postMessage({
      id, error: cause instanceof Error ? cause : new Error(String(cause)),
      stage: error instanceof StorageFailure ? error.stage : undefined
    } satisfies DatabaseReply)
  }
}
