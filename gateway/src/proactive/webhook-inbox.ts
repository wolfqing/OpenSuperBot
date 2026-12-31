import { createHash } from 'node:crypto'
import type { Db } from '../db.js'

const RETAIN_RECEIPTS = 500

export function webhookMarks(delivery?: string, signature?: string) {
  const digest = (value?: string) => value ? createHash('sha256').update(value).digest('hex') : null
  return { delivery: digest(delivery), signature: digest(signature?.trim().toLowerCase()) }
}

type Marks = ReturnType<typeof webhookMarks>

export function seenWebhook(db: Db, routineId: number, marks: Marks): boolean {
  if (!marks.delivery && !marks.signature) return false
  return Boolean(db.prepare(`SELECT 1 FROM webhook_inbox
    WHERE routine_id = ? AND (delivery_hash = ? OR signature_hash = ?) LIMIT 1`)
    .get(routineId, marks.delivery, marks.signature))
}

export function acceptWebhook(db: Db, routineId: number, marks: Marks, payload: string, at: number): number | null {
  const row = db.prepare(`INSERT INTO webhook_inbox (routine_id, delivery_hash, signature_hash, payload, received_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(routineId, marks.delivery, marks.signature, payload, at)
  return row.changes ? Number(row.lastInsertRowid) : null
}

export function rejectWebhook(db: Db, id: number): void {
  db.prepare('DELETE FROM webhook_inbox WHERE id = ? AND payload IS NOT NULL').run(id)
}

export function pendingWebhooks(db: Db) {
  return db.prepare(`SELECT id, routine_id, payload, received_at FROM webhook_inbox
    WHERE payload IS NOT NULL ORDER BY id`).all() as Array<{
    id: number; routine_id: number; payload: string; received_at: number
  }>
}

// A null payload is a receipt only. Never replay an action whose outcome is unknown.
export function settleWebhooks(db: Db, routineId: number, ids?: readonly number[]): string[] {
  if (ids?.length === 0) return []
  return db.transaction(() => {
    const filter = 'WHERE routine_id = ? AND payload IS NOT NULL'
      + (ids ? ' AND id IN (SELECT value FROM json_each(?))' : '')
    const args = ids ? [routineId, JSON.stringify(ids)] : [routineId]
    // A recovered batch may overlap another consumer. Return only the events we actually claimed.
    const claimed = ids
      ? db.prepare(`SELECT payload FROM webhook_inbox ${filter} ORDER BY id`).pluck().all(...args) as string[]
      : []
    db.prepare(`UPDATE webhook_inbox SET payload = NULL ${filter}`).run(...args)
    db.prepare(`DELETE FROM webhook_inbox WHERE id IN (
      SELECT id FROM webhook_inbox WHERE routine_id = ? AND payload IS NULL
        ORDER BY id DESC LIMIT -1 OFFSET ?
    )`).run(routineId, RETAIN_RECEIPTS)
    return claimed
  }).immediate()
}
