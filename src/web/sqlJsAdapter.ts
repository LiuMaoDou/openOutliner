import type { Database, SqlValue as BrowserValue } from "sql.js"
import type { SqlDatabase, SqlValue } from "../backend/shared/sql.js"

function bindings(values: SqlValue[]): BrowserValue[] {
  return values.map(value => typeof value === "bigint" ? Number(value) : value)
}

export function sqlJsAdapter(db: Database): SqlDatabase {
  return {
    exec: sql => { db.run(sql) },
    prepare: sql => ({
      *iterate(...values: SqlValue[]) {
        const statement = db.prepare(sql)
        try {
          statement.bind(bindings(values))
          // Fetch column names once per result set, not once per row across WASM.
          const names = statement.getColumnNames()
          while (statement.step()) {
            const values = statement.get()
            const row: Record<string, unknown> = {}
            for (let i = 0; i < names.length; i++) row[names[i]] = values[i]
            yield row
          }
        } finally { statement.free() }
      },
      all(...values) { return Array.from(this.iterate!(...values)) },
      get(...values) {
        const statement = db.prepare(sql)
        try {
          statement.bind(bindings(values))
          return statement.step() ? statement.getAsObject() : undefined
        } finally { statement.free() }
      },
      run(...values) { db.run(sql, bindings(values)) },
      runMany(rows) {
        // db.export() invalidates prepared statements. Reuse only inside this batch.
        const statement = db.prepare(sql)
        try {
          for (const row of rows) statement.run(bindings(row))
        } finally { statement.free() }
      }
    })
  }
}
