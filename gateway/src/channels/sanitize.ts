import { redactAuthSecrets, stripTrackingLinks } from '../connectors/mail-sanitize.js'

const IM_AUTH_EN_RE =
  /\b(verification\s+code|security\s+code|login\s+code|sign[- ]?in\s+code|authentication\s+code|auth\s+code|confirmation\s+code|confirm\s+code|one[- ]time\s+(?:code|passcode|password|pin)|passcode|2fa|two[- ]factor|otp|security\s+pin|login\s+pin|verify\s+your\s+(?:account|login|identity)|(?:your|the|this|apple\s+id)\s+(?:[a-z0-9]+\s+)?code\s*(?:is|:))\b|^\s*code\s*[:]\s*\d{4,8}\b/i
const IM_AUTH_ZH_RE =
  /(验证码|校验码|动态码|登录码|安全码|确认码|授权码|交易码|动态密码|一次性密码|登录口令|两步验证|双重验证|短信验证)/

const PREFIXED_OTP_RE = /\b[A-Z]{1,3}-\d{4,8}\b/g
const GROUPED_OTP_RE = /\b(?:\d{3}[- \u00a0]\d{3}|\d{2}(?:[- \u00a0]\d{2}){1,3}|\d(?:[ \u00a0]\d){3,7})\b/g
const STANDALONE_OTP_RE = /^\s*[\[(【（]?(?:\d{4,8}|\d{3}[- \u00a0]\d{3})[\])】）]?\s*$/
const RAW_OTP_RE = /(?<![A-Za-z0-9])(\d{4,8})(?![A-Za-z0-9])/g
const URL_RE = /https?:\/\/[^\s<>()"'\[\]\u3000-\u303f\uff00-\uffef]+/gi
const EXTRA_SECURITY_URL_RE =
  /\/(auth\/(?:verify|callback)|login\/confirm|signin\/verify|confirm[-_]?login|verify(?:[-_]?phone|[-_]?sms|\/)|account\/recover|recover[-_]?password|password\/reset|reset\/password|2fa|mfa\/verify)|[?&#](verify|verification|auth_code|login_code|passcode|session_token|signin_token|token|code)=/i

const OBJECT_REPLACEMENT_RE = /\uFFFC/g
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

function hasImAuthContext(text: string): boolean {
  return IM_AUTH_EN_RE.test(text) || IM_AUTH_ZH_RE.test(text)
    || /\b(?:is your code\b|your code\b|access code\b|code\s*[:#])/i.test(text)
}

function shouldKeepImDigits(before: string, after: string): boolean {
  if (/https?:\/\/[^\s<>()"'\[\]\u3000-\u303f\uff00-\uffef]*$/i.test(before)) return true
  if (/^\s*(?:(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)\b|(?:秒钟?|分钟|小时|个?月|天|周))/i.test(after)) {
    return true
  }
  if (/(?:[$€£¥￥]|\b(?:USD|EUR|GBP|CNY|RMB|JPY|CAD|AUD|HKD|SGD)\s*)$/i.test(before)) return true
  if (/\d[.,]$/.test(before) || /^(?:,\d{3}\b|\.\d{1,2}\b)/.test(after)) return true
  if (/^\s*(?:(?:USD|EUR|GBP|CNY|RMB|JPY|dollars?|euros?|pounds?|yuan)\b|元|圆)/i.test(after)) return true
  if (/(?:\b(?:invoice|order|receipt|ticket|po)\s+(?:#\s*)?|(?:发票|订单|账单|单据)(?:号码|编号|号)?\s*(?:[:：#]\s*)?)$/i.test(before)) {
    return true
  }
  if (/^-\d{1,2}-\d{1,2}\b/.test(after) || /\b\d{3}[-.]\d{3}[-.]$/.test(before)) return true
  return false
}

function splitTrailingPunct(raw: string): { clean: string; trail: string } {
  let end = raw.length
  while (end > 0) {
    const ch = raw.charCodeAt(end - 1)
    if (ch !== 46 && ch !== 44 && ch !== 59 && ch !== 58 && ch !== 33 && ch !== 63) break
    end--
  }
  return end === raw.length ? { clean: raw, trail: '' } : { clean: raw.slice(0, end), trail: raw.slice(end) }
}

/**
 * Redacts 2FA / OTP codes (including SMS formats like `G-482910`, `123-456`, and Chinese bank codes)
 * and password-reset / magic-login URLs before any channel message enters LLM context.
 */
export function sanitizeChannelText(raw: string, maxChars = 4_000): string {
  if (!raw) return ''
  const capped = raw.slice(0, Math.max(1_024, maxChars * 4))
  const normalized = capped
    .replace(/\r\n?/g, '\n')
    .replace(OBJECT_REPLACEMENT_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .trim()
  if (!normalized) return ''

  // First pass: shared mail-sanitize redaction for auth secrets & security links
  let text = redactAuthSecrets(normalized)

  // Second pass: IM/SMS-specific security URL patterns
  text = text.replace(URL_RE, (rawUrl) => {
    const { clean, trail } = splitTrailingPunct(rawUrl)
    let decoded = clean
    try { decoded = decodeURIComponent(clean) } catch { /* Malformed escapes: still check the original. */ }
    return EXTRA_SECURITY_URL_RE.test(decoded) ? `[redacted-security-link]${trail}` : rawUrl
  })

  // Third pass: IM/SMS-specific OTP forms (e.g. G-482910, 123-456, or CJK bank phrases)
  text = text
    .split('\n')
    .map((line, index, lines) => {
      if (STANDALONE_OTP_RE.test(line)) return '[redacted-otp]'
      if (!hasImAuthContext(line) && !hasImAuthContext(lines[index - 1] ?? '')) {
        return line.replace(/\bG-\d{4,8}\b/g, '[redacted-otp]')
      }
      let updated = line.replace(PREFIXED_OTP_RE, '[redacted-otp]')
      updated = updated.replace(GROUPED_OTP_RE, (m, offset: number, full: string) => {
        const before = full.slice(0, offset)
        const after = full.slice(offset + m.length)
        if (/^\s*-\d{4}\b/.test(after) || /\b\d{3}-$/.test(before)) return m
        return '[redacted-otp]'
      })
      updated = updated.replace(RAW_OTP_RE, (m, _digits: string, offset: number, full: string) => {
        const before = full.slice(0, offset)
        const after = full.slice(offset + m.length)
        if (shouldKeepImDigits(before, after)) return m
        return '[redacted-otp]'
      })
      return updated
    })
    .join('\n')

  text = stripTrackingLinks(text).trim()
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text
}
