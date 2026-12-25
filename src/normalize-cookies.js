import { chromeTimestampToUnix } from './browsers.js'

// Expiry units differ by source: Chromium stores microseconds since the Windows
// epoch (Jan 1 1601), Firefox 142+ stores Unix milliseconds, and older Firefox
// stores Unix seconds. The magnitudes are far enough apart to tell them apart.
const CHROME_TIMESTAMP_THRESHOLD = 10_000_000_000_000
const MILLISECONDS_THRESHOLD     = 100_000_000_000

// YouTube's cookie header has a ~4KB limit per request. Firefox sessions
// accumulate many ST-* sub-tokens (one per logged-in account context) that
// collectively blow past this limit and cause HTTP 413 errors. These tokens
// aren't needed for authenticated history access — strip them.
//
// ST-* cookies are YouTube-internal session shards, distinct from the core
// auth cookies (SID, SAPISID, HSID etc.) that actually gate login state.
const SKIP_PATTERN = /^ST-[a-z0-9]+$/i

// Returns Unix seconds, or undefined for a session cookie.
export function normalizeExpiry(raw) {
  const n = Number(raw ?? -1)

  // Return undefined so the caller can omit `expires` entirely — Puppeteer
  // treats a missing expires as a session cookie, not a -1 sentinel.
  if (n <= 0)
    return undefined

  if (n > CHROME_TIMESTAMP_THRESHOLD)
    return chromeTimestampToUnix(n)

  if (n > MILLISECONDS_THRESHOLD)
    return Math.floor(n / 1000)

  // Already Unix seconds
  return n
}

// Chromium and Firefox agree on 0 = None, 1 = Lax, 2 = Strict. Anything else
// (Chromium -1, Firefox 256) means unspecified and is omitted.
//
// Puppeteer rejects 'None' on non-Secure cookies (CDP error), so we always
// check `isSecure` before emitting 'None'.
function normalizeSameSite(raw, isSecure) {
  const n = Number(raw ?? -1)
  if (n === 0) return isSecure ? 'None' : undefined
  if (n === 1) return 'Lax'
  if (n === 2) return 'Strict'
  return undefined
}

//
// Returns { cookies, skippedCount } rather than a plain array so the caller
// can surface the ST-* skip count in its own output context.
//
export function normalizeCookies(rawCookies, targetDomains = ['.youtube.com', '.accounts.youtube.com']) {
  const skipped    = rawCookies.filter(c => SKIP_PATTERN.test(c.name ?? ''))
  const candidates = rawCookies.filter(c => !SKIP_PATTERN.test(c.name ?? ''))

  const normalized = candidates
    .filter(c => c.name && String(c.value ?? '').trim())
    .map(c => {
      const secure   = Boolean(c.secure ?? c.isSecure ?? c.is_secure)
      const sameSite = normalizeSameSite(c.sameSite ?? c.samesite, secure)
      const expires  = normalizeExpiry(c.expiry ?? c.expires ?? c.expires_utc)

      const cookie = {
        name:     String(c.name).trim(),
        value:    String(c.value).trim(),
        domain:   String(c.domain ?? c.host ?? c.host_key ?? c.baseDomain ?? '.youtube.com').trim(),
        path:     String(c.path ?? '/').trim(),
        secure,
        httpOnly: Boolean(c.httpOnly ?? c.isHttpOnly ?? c.is_httponly),
      }

      if (sameSite !== undefined) cookie.sameSite = sameSite
      if (expires  !== undefined) cookie.expires  = expires

      return cookie
    })
    .filter(c => c.name && c.value && c.domain)

  // Drop cookies whose domain doesn't overlap any YouTube property. Belt-and-suspenders
  // guard: a browser profile accumulates cookies for many sites and the SQL query
  // already filters by hostMatch, but this catches any edge cases that slip through.
  const filtered = normalized.filter(c =>
    targetDomains.some(target =>
      c.domain === target ||
      c.domain.endsWith(target) ||
      target.endsWith(c.domain)
    )
  )

  return { cookies: filtered, skippedCount: skipped.length }
}
