export const ROOM_REPLY_PASS_TOKEN = '[NO_REPLY]'
export const MAX_ROOM_REPLY_NUDGES = 1

export type RoomReplyGuard = {
  /** required = must produce a visible reply (@mentioned / Chief wrap-up / all-pass fallback); optional = unmentioned non-Chief may silently pass with [NO_REPLY] if no tools ran */
  mode: 'required' | 'optional'
  /** Invoked when an optional group turn ends with a legitimate silent [NO_REPLY] pass */
  onPass?: () => void
}

const PASS_TOKEN_RE = /^(?:\[(?:NO_REPLY|PASS)\]|(?:NO_REPLY|PASS))$/i
const FENCED_BLOCK_RE = /^```(?:[\w-]+)?\s*([\s\S]*?)\s*```$/
const SYMMETRIC_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ['**', '**'],
  ['__', '__'],
  ['`', '`'],
  ['*', '*'],
  ['_', '_'],
  ['"', '"'],
  ["'", "'"],
]

/**
 * Matches only explicit standalone pass tokens ([NO_REPLY], NO_REPLY, [PASS], PASS), allowing
 * symmetric markdown/quote/code-fence wrappers and simple trailing punctuation.
 * Never matches normal sentences containing the words "pass" or "no reply".
 */
export function isRoomPassReply(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false
  let s = raw.trim()
  if (!s) return false

  for (let i = 0; i < 6; i++) {
    const prev = s
    s = s.replace(/[.。!！]+$/, '').trim()
    const fenced = FENCED_BLOCK_RE.exec(s)
    if (fenced) {
      s = fenced[1]!.trim()
      continue
    }
    for (const [open, close] of SYMMETRIC_WRAPPERS) {
      if (s.startsWith(open) && s.endsWith(close) && s.length > open.length + close.length) {
        s = s.slice(open.length, s.length - close.length).trim()
        break
      }
    }
    if (s === prev) break
  }
  s = s.replace(/[.。!！]+$/, '').trim()
  return PASS_TOKEN_RE.test(s)
}

export function buildRoomReplyNudge(ctx: { ranToolCall: boolean; wasPassToken: boolean }): string {
  if (ctx.ranToolCall && ctx.wasPassToken) {
    return '[gateway] You already ran tools for this group turn, so do not reply with [NO_REPLY] or stay silent. Post a concise, visible 1-3 line reply summarizing what you found or did for your operator.'
  }
  if (ctx.ranToolCall) {
    return '[gateway] You ran tools for this group turn but returned an empty reply. Summarize what you found or did in 1-3 concise visible lines for your operator now.'
  }
  if (ctx.wasPassToken) {
    return '[gateway] You were addressed directly or asked to wrap up in this group thread, so do not reply with [NO_REPLY]. Give your operator a concise, visible 1-3 line reply now.'
  }
  return '[gateway] You were addressed directly or asked to wrap up in this group thread, but returned an empty reply. Give your operator a concise, visible 1-3 line reply now.'
}

export function roomReplyFallbackText(botName: string, ranToolCall: boolean): string {
  return ranToolCall
    ? `${botName} finished checking tools in this thread, but did not produce a final summary — ask again if you need details.`
    : `${botName} did not return a reply for this group turn — please try asking again.`
}
