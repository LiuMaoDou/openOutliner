// Loaded only by the dedicated database worker. IndexedDB owns the commit
// point. The OPFS file is a persistent SQLite working copy, never a second
// source of truth. A crash between the two writes needs no distributed commit.
import init, { type Database, type Sqlite3Result, type Sqlite3Static } from "@sqlite.org/sqlite-wasm"
import { SCHEMA_VERSION } from "../backend/shared/schema.js"
import type { SqlDatabase } from "../backend/shared/sql.js"
import { blockSize, differs, type BlockUpdate, type Head } from "./databaseBlocks"

// The synchronous API exists only in workers, not in TypeScript's DOM library.
export interface SyncFile {
  getSize(): number
  truncate(length: number): void
  read(bytes: Uint8Array, options: { at: number }): number
  write(bytes: Uint8Array, options: { at: number }): number
  flush(): void
  close(): void
}

function read(file: SyncFile, at: number, bytes: Uint8Array) {
  if (file.read(bytes, { at }) !== bytes.length) throw new Error("Incomplete OPFS read")
}

function write(file: SyncFile, at: number, bytes: Uint8Array) {
  if (file.write(bytes, { at }) !== bytes.length) throw new Error("Incomplete OPFS write")
}

// Reconcile after a restart, a rejected IDB transaction or another editor.
// Check actual bytes, never trust the size or a marker in a separate file.
export function reconcile(file: SyncFile, bytes: Uint8Array) {
  const size = file.getSize()
  const scratch = new Uint8Array(blockSize)
  for (let at = 0; at < bytes.length; at += blockSize) {
    const block = bytes.subarray(at, at + blockSize)
    if (at + block.length <= size) {
      read(file, at, scratch.subarray(0, block.length))
      if (!differs(block, scratch.subarray(0, block.length))) continue
    }
    write(file, at, block)
  }
  if (size > bytes.length) file.truncate(bytes.length)
  file.flush()
}

// SQLite supplies exact file offsets through xWrite. Coalesce overlapping
// pages to the existing IndexedDB block boundaries, including a partial tail.
export class PageFile {
  private dirty = new Set<number>()
  private buffer = new Uint8Array(blockSize)
  private start = 0
  private end = 0
  failed = false
  constructor(readonly file: SyncFile) {}

  private mark(start: number, end: number) {
    for (let i = Math.floor(start / blockSize); i * blockSize < end; i++) this.dirty.add(i)
  }

  // Adjacent page scans (workspace trees, search) share one bounded
  // read-ahead buffer. This handle has exclusive access to the file.
  read(at: number, dest: Uint8Array) {
    if (dest.length > blockSize) {
      const n = this.file.read(dest, { at })
      if (n < dest.length && at + n < this.file.getSize()) throw new Error("Incomplete SQLite read")
      dest.fill(0, n)
      return n
    }
    if (at < this.start || at + dest.length > this.end) {
      const n = this.file.read(this.buffer, { at })
      if (n < blockSize && at + n < this.file.getSize()) throw new Error("Incomplete SQLite read")
      this.start = at
      this.end = at + n
    }
    const count = Math.min(dest.length, this.end - at)
    dest.set(this.buffer.subarray(at - this.start, at - this.start + count))
    dest.fill(0, count)
    return count
  }

  write(at: number, bytes: Uint8Array) {
    this.end = 0
    write(this.file, at, bytes)
    this.mark(at, at + bytes.length)
  }

  truncate(length: number) {
    this.end = 0
    const previous = this.file.getSize()
    this.file.truncate(length)
    this.mark(Math.min(length, previous), Math.max(length, previous))
  }

  finish(old: Head): BlockUpdate {
    try { return this.collect(old) }
    catch (error) { this.failed = true; throw error }
  }

  private collect(old: Head): BlockUpdate {
    const length = this.file.getSize()
    if (this.failed || length < 100) throw new Error("Invalid OPFS transaction")
    if (length !== old.length) this.mark(Math.min(length, old.length), length)
    const generation = crypto.randomUUID()
    const versions = old.versions.slice(0, Math.ceil(length / blockSize))
    const blocks: BlockUpdate["blocks"] = []
    for (const index of this.dirty) {
      const start = index * blockSize
      if (start >= length) continue
      const bytes = new Uint8Array(Math.min(blockSize, length - start))
      read(this.file, start, bytes)
      versions[index] = generation
      blocks.push({ index, bytes })
    }
    this.dirty.clear()
    return { previous: old.generation, head: { ...old, generation, length, versions }, blocks }
  }
}

const vfsName = "openoutliner-pages"
const filename = "/notes.sqlite"
let current: PageFile | undefined

// One exclusive SyncAccessHandle and one connection per worker. Journals and
// temporary tables stay in memory. Reject any attempt to open another file.
function install(sqlite: Sqlite3Static) {
  const { capi, wasm } = sqlite
  const io = new capi.sqlite3_io_methods()
  const vfs = new capi.sqlite3_vfs()
  // The generated JS bindings prefix struct fields with '$'.
  Object.assign(io, { $iVersion: 1 })
  vfs.$iVersion = 1
  vfs.$mxPathname = 256
  const file = new capi.sqlite3_file()
  vfs.$szOsFile = file.structInfo.sizeof
  file.dispose()
  const defaults = new capi.sqlite3_vfs(capi.sqlite3_vfs_find(null))
  for (const key of ["$xCurrentTime", "$xRandomness", "$xSleep"]) {
    Reflect.set(vfs, key, Reflect.get(defaults, key))
  }
  defaults.dispose()

  // Exceptions must never unwind through a C callback.
  function guard(action: (pages: PageFile) => void): Sqlite3Result {
    if (!current) return capi.SQLITE_IOERR
    try { action(current); return capi.SQLITE_OK }
    catch { current.failed = true; return capi.SQLITE_IOERR }
  }

  sqlite.vfs.installVfs({
    vfs: { name: vfsName, struct: vfs, methods: {
      xFullPathname: (_, name, size, out) => wasm.cstrncpy(out, name, size) < size ? 0 : capi.SQLITE_CANTOPEN,
      xAccess: (_, name, _flags, out) => {
        wasm.poke32(out, Number(wasm.cstrToJs(name) === filename))
        return 0
      },
      xDelete: () => capi.SQLITE_IOERR_DELETE,
      xOpen: (_, name, ptr, flags, out) => {
        if (!current || !(flags & capi.SQLITE_OPEN_MAIN_DB) || wasm.cstrToJs(name) !== filename) return capi.SQLITE_CANTOPEN
        const descriptor = new capi.sqlite3_file(ptr)
        descriptor.$pMethods = io.pointer
        descriptor.dispose()
        if (out) wasm.poke32(out, flags)
        return 0
      }
    } },
    io: { struct: io, methods: {
      xClose: () => 0,
      xLock: () => 0,
      xUnlock: () => 0,
      xCheckReservedLock: (_, out) => { wasm.poke32(out, 0); return 0 },
      xFileControl: () => capi.SQLITE_NOTFOUND,
      xDeviceCharacteristics: () => 0,
      xFileSize: (_, out) => guard(p => wasm.poke64(out, BigInt(p.file.getSize()))),
      xSync: () => guard(p => p.file.flush()),
      xTruncate: (_, length) => guard(p => p.truncate(Number(length))),
      xWrite: (_, ptr, count, offset) => guard(p =>
        p.write(Number(offset), wasm.heap8u().subarray(Number(ptr), Number(ptr) + count))),
      xRead: (_, ptr, count, offset) => {
        let short = false
        const rc = guard(p => {
          const dest = wasm.heap8u().subarray(Number(ptr), Number(ptr) + count)
          short = p.read(Number(offset), dest) < count
        })
        return rc || (short ? capi.SQLITE_IOERR_SHORT_READ : 0)
      }
    } }
  })
  return sqlite
}

function adapter(db: Database): SqlDatabase {
  return {
    exec: sql => db.exec(sql),
    prepare: sql => ({
      get: (...values) => db.selectObject(sql, values.length ? values : undefined),
      all: (...values) => db.selectObjects(sql, values.length ? values : undefined),
      run: (...values) => db.exec({ sql, bind: values.length ? values : undefined }),
      *iterate(...values) {
        const stmt = db.prepare(sql)
        try {
          if (values.length) stmt.bind(values)
          while (stmt.step()) yield stmt.get({})
        } finally { stmt.finalize() }
      },
      runMany(rows) {
        const stmt = db.prepare(sql)
        try { for (const row of rows) (row.length ? stmt.bind(row) : stmt).stepReset() }
        finally { stmt.finalize() }
      }
    })
  }
}

let runtime: Promise<Sqlite3Static> | undefined
export async function openPages(name: string, bytes: Uint8Array) {
  if (current || !navigator.storage?.getDirectory || !navigator.storage.estimate) return
  const { usage, quota } = await navigator.storage.estimate()
  // Leave space for a complete IndexedDB replacement and recovery.
  if (usage !== undefined && quota !== undefined && quota - usage < bytes.length * 3) return
  const root = await navigator.storage.getDirectory()
  const dir = await root.getDirectoryHandle("openoutliner-pages-v1", { create: true })
  const entry = await dir.getFileHandle(name + ".sqlite", { create: true }) as FileSystemFileHandle & {
    createSyncAccessHandle?(): Promise<SyncFile>
  }
  if (!entry.createSyncAccessHandle) return
  const file = await entry.createSyncAccessHandle()
  const pages = new PageFile(file)
  let connection: Database | undefined
  function close() {
    try { connection?.close() }
    finally {
      current = undefined
      file.close()
    }
  }
  try {
    const sqlite = await (runtime ??= init().then(install))
    reconcile(file, bytes)
    current = pages
    connection = new sqlite.oo1.DB(filename, "w", vfsName)
    const sql = adapter(connection)
    sql.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA temp_store=MEMORY;
      PRAGMA journal_mode=MEMORY;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA query_only=ON;
    `)
    if (connection.selectValue("PRAGMA user_version") !== SCHEMA_VERSION || pages.failed) throw new Error("Unexpected OPFS schema")
    return { sql, pages, close }
  } catch (error) {
    close()
    throw error
  }
}
