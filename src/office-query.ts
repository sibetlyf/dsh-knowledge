import { readFile } from 'node:fs/promises'
import * as XLSX from 'xlsx'
import { DatabaseSync } from 'node:sqlite'

export interface OfficeSheetSchema {
  name: string
  columns: string[]
  rowCount: number
}

export interface OfficeTableSchema {
  file: string
  sheets: OfficeSheetSchema[]
}

export type OfficeQueryResult =
  | { kind: 'schema'; schema: OfficeTableSchema }
  | { kind: 'rows'; columns: string[]; rows: Record<string, unknown>[]; total: number }

function readWorkbook(buffer: Buffer): XLSX.WorkBook {
  return XLSX.read(buffer, { type: 'buffer', cellDates: true })
}

function matrixOf(sheet: XLSX.WorkSheet): unknown[][] {
  return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: '', blankrows: false }) as unknown[][]
}

function safeColumn(value: unknown, index: number): string {
  const text = String(value ?? '').trim().replace(/[\r\n]+/gu, ' ')
  return text.length > 0 ? text.slice(0, 80) : `列${index + 1}`
}

function safeTableName(value: string): string {
  return value.replace(/[^\p{L}\p{N}_]+/gu, '_').replace(/^_+|_+$/gu, '').slice(0, 60) || 'Sheet'
}

export async function readOfficeSchema(path: string): Promise<OfficeTableSchema> {
  const workbook = readWorkbook(await readFile(path))
  const sheets = workbook.SheetNames.map(name => {
    const sheet = workbook.Sheets[name]
    const matrix = sheet === undefined ? [] : matrixOf(sheet)
    const headers = (matrix[0] ?? []).map((value, index) => safeColumn(value, index))
    return { name, columns: headers.length > 0 ? headers : ['列1'], rowCount: Math.max(0, matrix.length - 1) }
  })
  return { file: path, sheets }
}

export async function queryOfficeFile(path: string, sql: string): Promise<OfficeQueryResult> {
  const statement = sql.trim().replace(/;+\s*$/u, '')
  if (!/^select\b/iu.test(statement) || /\b(?:insert|update|delete|drop|alter|create|attach|pragma|vacuum)\b/iu.test(statement)) {
    throw new Error('只允许单条只读 SELECT 查询')
  }
  const workbook = readWorkbook(await readFile(path))
  const db = new DatabaseSync(':memory:')
  try {
    for (const name of workbook.SheetNames.slice(0, 20)) {
      const sheet = workbook.Sheets[name]
      if (sheet === undefined) continue
      const matrix = matrixOf(sheet).slice(0, 5000)
      if (matrix.length === 0) continue
      const table = safeTableName(name)
      const headers = (matrix[0] ?? []).map((value, index) => safeColumn(value, index))
      const unique = headers.map((header, index) => uniqueColumn(headers, header, index))
      db.exec(`CREATE TABLE "${table}" (${unique.map(column => `"${column.replace(/"/g, '""')}" TEXT`).join(',')})`)
      const insert = db.prepare(`INSERT INTO "${table}" VALUES (${unique.map(() => '?').join(',')})`)
      for (const row of matrix.slice(1)) insert.run(...unique.map((_column, index) => String(row[index] ?? '')))
    }
    const result = db.prepare(statement).all() as Record<string, unknown>[]
    const rows = result.slice(0, 50)
    const columns = rows.length > 0 ? Object.keys(rows[0]!) : []
    return { kind: 'rows', columns, rows, total: result.length }
  } finally {
    db.close()
  }
}

function uniqueColumn(headers: readonly string[], header: string, index: number): string {
  let candidate = header
  let suffix = 2
  while (headers.slice(0, index).includes(candidate)) candidate = `${header}_${suffix++}`
  return candidate
}
