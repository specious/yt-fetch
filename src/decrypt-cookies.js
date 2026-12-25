import { execFileSync } from 'child_process'
import { createDecipheriv, createHash, pbkdf2Sync } from 'crypto'
import { readFileSync } from 'fs'

import { dim } from './ansi.js'

//
// Chromium cookie decryption — cross-platform
//
// Every encrypted value starts with a 3-byte version tag.
//
// macOS / Linux / BSD: [tag 3B][AES-128-CBC ciphertext], IV = 16 × 0x20,
// key = PBKDF2-SHA1(password, salt, iterations, 16 bytes)
//
//   platform  tag  password                    salt       iterations
//   macOS     v10  Keychain "Safe Storage"     saltysalt  1003
//   macOS     v11  Keychain "Safe Storage"     pepper     1003  (Chrome 158+, custom user data dirs)
//   Linux     v10  "peanuts" (no keyring)      saltysalt  1
//   Linux     v11  secret service / KWallet    saltysalt  1
//
// Linux clients have also been known to encrypt with an empty password, so
// that is tried last (Chromium does the same).
//
// Windows:
//   v10: AES-256-GCM. The AES key is stored in the browser's "Local State" file as
//        os_crypt.encrypted_key (base64). Strip the 5-byte "DPAPI" magic prefix, then
//        CryptUnprotectData to recover the raw 32-byte key. Each cookie blob is then:
//        [v10 3B][IV 12B][ciphertext + GCM tag 16B].
//   v20: app-bound AES (Chrome 127+) — not supported, clear error given
//
// Since cookie database version 24 (Chrome 130) the plaintext starts with
// SHA256(host_key), which binds the value to its domain. See stripHostHash().
//

const KEY_LEN          = 16
const ITERATIONS_MAC   = 1003
const ITERATIONS_LINUX = 1
const SALT             = 'saltysalt'
const SALT_MAC_V11     = 'pepper'
const STANDARD_IV      = Buffer.alloc(16, ' ')  // 16 × 0x20

// Chromium's "basic" password, used when no secret service is available.
const PEANUTS_PASSWORD = 'peanuts'

const PREFIX_V10 = Buffer.from('v10')
const PREFIX_V11 = Buffer.from('v11')
const PREFIX_V20 = Buffer.from('v20')
const PREFIX_LEN = 3

//
// Blob utilities
//

// Bun's SQLite driver may return BLOB columns as Uint8Array, Buffer, or a
// latin1-mangled string. latin1 is a lossless 1:1 byte mapping.
function toBuffer(val) {
  if (!val) return null
  if (Buffer.isBuffer(val))      return val
  if (val instanceof Uint8Array) return Buffer.from(val)
  if (typeof val === 'string')   return Buffer.from(val, 'latin1')
  return null
}

function chromiumPrefix(buf) {
  if (!buf || buf.length <= PREFIX_LEN) return null
  for (const p of [PREFIX_V10, PREFIX_V11, PREFIX_V20]) {
    if (buf.subarray(0, PREFIX_LEN).equals(p)) return p
  }
  return null
}

export function isEncryptedBlob(val) {
  return chromiumPrefix(toBuffer(val)) !== null
}

function isPrintable(str) {
  return str.length > 0 && /^[\x20-\x7e]+$/.test(str)
}

//
// Platform password retrieval
//

// Thrown when the user explicitly cancels or denies the Keychain prompt.
// Caught in cli.js to produce a clean exit(0) rather than an error exit(1).
export class KeychainCancelledError extends Error {
  constructor(browserName) {
    super(`Keychain access cancelled for ${browserName}`)
    this.name = 'KeychainCancelledError'
  }
}

const SERVICE_NAMES = {
  chrome:   'Chrome Safe Storage',
  chromium: 'Chromium Safe Storage',
  opera:    'Opera Safe Storage',
  edge:     'Microsoft Edge Safe Storage',
  brave:    'Brave Safe Storage',
  vivaldi:  'Vivaldi Safe Storage',
  arc:      'Arc Safe Storage',
}

function serviceNameFor(browserName) {
  const key = browserName.toLowerCase().replace(/\s+/g, '')
  for (const [k, v] of Object.entries(SERVICE_NAMES)) {
    if (key.includes(k)) return v
  }
  return null
}

function getPasswordMacOS(serviceName, browserName) {
  try {
    const out = execFileSync(
      'security', ['find-generic-password', '-s', serviceName, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }
    )
    return out.trim()
  } catch (err) {
    // exit 128 = user cancelled the prompt. A prompt left unanswered until our
    // timeout is treated the same way.
    if (err.status === 128 || err.code === 'ETIMEDOUT') {
      throw new KeychainCancelledError(browserName ?? serviceName)
    }
    // exit 36 = no way to show a prompt (locked keychain, SSH, cron)
    // exit 44 = entry not found (browser never opened, or entry was deleted)
    const hint = err.status === 36
      ? 'The Keychain is locked or cannot prompt here — try "security unlock-keychain" first.'
      : err.status === 44
      ? `Entry not found — has ${browserName ?? serviceName} been opened at least once?`
      : `Unexpected error (exit ${err.status}) — try running "security find-generic-password -s '${serviceName}' -w" manually.`
    throw new Error(`Keychain read failed for "${serviceName}".\n  → ${hint}`)
  }
}

// Try a single secret-tool lookup. Returns the password string or null.
function secretToolLookup(args, timeout = 5_000) {
  try {
    const out = execFileSync('secret-tool', ['lookup', ...args],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout })
    const v = out.trim()
    return v || null
  } catch {
    return null
  }
}

// Try a single kwallet-query lookup. Returns the password string or null.
function kwalletLookup(serviceName, timeout = 5_000) {
  try {
    const browserKey = serviceName.replace(' Safe Storage', '')
    const out = execFileSync(
      'kwallet-query',
      ['--read-password', serviceName, '--folder', `${browserKey} Keys`, 'kdewallet'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout })
    const v = out.trim()
    return v || null
  } catch {
    return null
  }
}

//
// Linux secret retrieval
//
// Chromium-family browsers store their PBKDF2 password under different attribute
// sets depending on the browser version, distro, and whether gnome-libsecret or
// kwallet was used. We try all known patterns in order:
//
//   gnome-libsecret (via secret-tool):
//     1. service="<Name> Safe Storage" account="<name>"
//        — classic schema, used by Chrome/Chromium/Opera up to ~2023
//     2. Title="<Name> Safe Storage"
//        — stored by some distro packages and older Chromium builds
//     3. xdg:schema="chrome_libsecret_os_crypt_password_v2" application="<name>"
//        — newer Chrome/Chromium builds (libsecret v2 schema, Chrome 116+)
//     4. xdg:schema="chrome_libsecret_os_crypt_password_v2" (no application filter)
//        — fallback if the application attribute differs from expected
//
//   kwallet (via kwallet-query):
//     5. folder "<Name> Keys", key "<Name> Safe Storage"
//        — standard KDE wallet layout
//
// If none succeed there is no key for v11 cookies, and null is returned.
// (v10 cookies never need the secret store.)
//
// On Linux, Edge and Opera file their key under Chromium's name.
//
function getPasswordLinux(serviceName) {
  const name = /Edge|Opera/.test(serviceName) ? 'Chromium Safe Storage' : serviceName

  // Derive the short browser name from the service name for lookup attributes
  const shortName = name.replace(' Safe Storage', '').toLowerCase()

  //
  // 1. Classic gnome-libsecret: service + account
  //
  const try1 = secretToolLookup(['service', name, 'account', shortName])
  if (try1) return try1

  //
  // 2. Title attribute
  //
  const try2 = secretToolLookup(['Title', name])
  if (try2) return try2

  //
  // 3. Newer libsecret v2 schema with application attribute
  //
  const try3 = secretToolLookup(['xdg:schema', 'chrome_libsecret_os_crypt_password_v2', 'application', shortName])
  if (try3) return try3

  //
  // 4. Newer libsecret v2 schema without application filter
  //    (catches cases where the application attribute has a different capitalisation)
  //
  const try4 = secretToolLookup(['xdg:schema', 'chrome_libsecret_os_crypt_password_v2'])
  if (try4) return try4

  //
  // 5. KWallet
  //
  const try5 = kwalletLookup(name)
  if (try5) return try5

  console.warn(`  ⚠  No secret service entry found for ${name}`)
  return null
}

// Returns the raw decrypted bytes as a Buffer.
// Tries CurrentUser scope first, falls back to LocalMachine — some Chromium-based
// browsers (including some Opera builds) protect the key with LocalMachine scope.
//
// Add-Type is required: System.Security.Cryptography.ProtectedData lives in
// System.Security.dll which PowerShell 5 does not load by default.
function decryptDPAPIRaw(payloadBuf) {
  const b64 = payloadBuf.toString('base64')
  const ps  = [
    `Add-Type -AssemblyName System.Security`,
    `$b=[Convert]::FromBase64String('${b64}')`,
    `try {`,
    `  $p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,` +
         `[System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    `} catch {`,
    `  $p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,` +
         `[System.Security.Cryptography.DataProtectionScope]::LocalMachine)`,
    `}`,
    `[Convert]::ToBase64String($p)`,
  ].join(';')
  try {
    const out = execFileSync(
      'powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }
    )
    return Buffer.from(out.trim(), 'base64')
  } catch (err) {
    const detail = err.stderr?.trim() || err.message
    throw new Error(detail)
  }
}

//
// Windows: load and cache the AES-256-GCM key stored in the browser's Local State file.
//
// The key is base64-encoded under os_crypt.encrypted_key. Stripping the 5-byte "DPAPI"
// magic prefix leaves a raw DPAPI blob; decrypting that yields the 32-byte AES key.
//
// Local State lives one directory above the profile root:
//   profile = .../User Data/Default  →  Local State = .../User Data/Local State
//
const winKeyCache  = new Map()
// Track which browsers had GCM auth failures so decryptCookies can warn once.
const gcmFailedFor = new Set()
// Count v20 cookies per browser so we can show a single actionable message.
const v20CountFor  = new Map()

export function getV20Count(browserName) { return v20CountFor.get(browserName) ?? 0 }

function getChromiumWindowsKey(profileDir) {
  const cacheKey = profileDir
  if (winKeyCache.has(cacheKey)) return winKeyCache.get(cacheKey)

  // Locate Local State one directory above the profile root.
  // Avoid path.join/path.dirname: they normalise to backslashes on Windows which can
  // produce mixed-separator paths that confuse readFileSync on some Bun versions.
  const sep        = profileDir.includes('/') ? '/' : '\\'
  const parentDir  = profileDir.slice(0, profileDir.lastIndexOf(sep))
  const lsPath     = parentDir + sep + 'Local State'

  let ls
  try {
    ls = JSON.parse(readFileSync(lsPath, 'utf8'))
  } catch (err) {
    console.warn(`  ⚠  Local State not readable (${lsPath}): ${err.code ?? err.message}`)
    winKeyCache.set(cacheKey, null); return null
  }

  const encKeyB64 = ls?.os_crypt?.encrypted_key
  if (!encKeyB64) {
    console.warn(`  ⚠  No os_crypt.encrypted_key in Local State — will try fallback decryption`)
    winKeyCache.set(cacheKey, null); return null
  }

  // Base64-decode and strip the 5-byte "DPAPI" magic prefix before decrypting
  const encKeyBuf = Buffer.from(encKeyB64, 'base64').subarray(5)
  try {
    const key = decryptDPAPIRaw(encKeyBuf)
    winKeyCache.set(cacheKey, key)
    return key
  } catch (err) {
    console.warn(`  ⚠  DPAPI decryption of Local State key failed: ${err.message}`)
    winKeyCache.set(cacheKey, null); return null
  }
}

//
// Key derivation
//

const keyCache = new Map()

const deriveKey = (password, salt, iterations) =>
  pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, KEY_LEN, 'sha1')

const isLinuxLike = () => ['linux', 'freebsd', 'openbsd', 'netbsd'].includes(process.platform)

// The AES keys worth trying for a blob with the given version tag, best first.
function candidateKeys(browserName, prefix) {
  // Cache by service name so Chrome and "Chrome Beta" share one lookup
  // (they use the same "Chrome Safe Storage" entry).
  const svc      = serviceNameFor(browserName)
  const tag      = prefix.toString('ascii')
  const cacheKey = `${svc ?? browserName}:${tag}`
  if (keyCache.has(cacheKey)) return keyCache.get(cacheKey)

  let keys
  if (process.platform === 'darwin') {
    if (!svc) throw new Error(`No Keychain service name known for: ${browserName}`)

    const password = getPasswordMacOS(svc, browserName)
    keys = [deriveKey(password, prefix.equals(PREFIX_V11) ? SALT_MAC_V11 : SALT, ITERATIONS_MAC)]
  } else if (isLinuxLike()) {
    // secret-tool works wherever libsecret is available, including FreeBSD.
    const password = prefix.equals(PREFIX_V11)
      ? getPasswordLinux(svc ?? browserName)
      : PEANUTS_PASSWORD

    keys = [password, '']
      .filter(p => p !== null)
      .map(p => deriveKey(p, SALT, ITERATIONS_LINUX))
  } else {
    throw new Error(`candidateKeys: unsupported platform ${process.platform}`)
  }

  keyCache.set(cacheKey, keys)
  return keys
}

//
// Decryption
//

// Remove the leading SHA256(host_key) if present; otherwise return `plain` itself.
// Comparing the actual hash is exact, so older databases without it are safe.
function stripHostHash(plain, host) {
  const hash = createHash('sha256').update(host ?? '').digest()
  return plain.subarray(0, hash.length).equals(hash) ? plain.subarray(hash.length) : plain
}

// AES-128-CBC decrypt; returns null on any error (bad padding, wrong key, etc.).
// The 16-byte alignment guard also naturally rejects GCM-format blobs
// ([v10 3B][IV 12B][ct][tag 16B]) — their ciphertext+tag length is never block-aligned.
function tryCBC(key, iv, ct) {
  if (ct.length === 0 || ct.length % 16 !== 0) return null
  try {
    const d = createDecipheriv('aes-128-cbc', key, iv)
    return Buffer.concat([d.update(ct), d.final()])
  } catch {
    return null
  }
}

function decryptBlob(encryptedValue, host, browserName, profileDir = null) {
  const buf    = toBuffer(encryptedValue)
  const prefix = chromiumPrefix(buf)
  if (!prefix) return null

  if (prefix.equals(PREFIX_V20)) {
    // Chrome/Edge 127+ app-bound encryption — the AES key is held by the
    // elevation service (IElevator COM) which rejects calls from non-browser
    // processes on Chrome/Edge 130+. Skip and report after all cookies run.
    v20CountFor.set(browserName, (v20CountFor.get(browserName) ?? 0) + 1)
    return null
  }

  if (process.platform === 'win32' && prefix.equals(PREFIX_V10)) {
    //
    // Path 1: AES-256-GCM with key from Local State (Chrome 80+ / Opera normal mode)
    // blob: [v10 3B][IV 12B][ciphertext][GCM tag 16B]
    //
    if (profileDir) {
      const aesKey = getChromiumWindowsKey(profileDir)
      if (aesKey) {
        const ct  = buf.subarray(PREFIX_LEN)
        const iv  = ct.subarray(0, 12)
        const tag = ct.subarray(ct.length - 16)
        const enc = ct.subarray(12, ct.length - 16)
        try {
          const d = createDecipheriv('aes-256-gcm', aesKey, iv)
          d.setAuthTag(tag)
          const plain = Buffer.concat([d.update(enc), d.final()])
          return stripHostHash(plain, host).toString('utf8')
        } catch {
          gcmFailedFor.add(browserName)
        }
      }
    }

    //
    // Path 2: AES-128-CBC peanuts (Chromium basic-mode fallback — same scheme as Linux
    // when no secret service is available). Opera Developer uses this on Windows when
    // DPAPI key storage fails (os_crypt.portal.prev_init_success = false in Local State).
    //
    // The GCM blob layout ([v10][IV 12B][ct][tag 16B]) is not 16-byte aligned so tryCBC
    // rejects it immediately; peanuts only fires for actual CBC-format blobs.
    //
    const peanutsKey = deriveKey(PEANUTS_PASSWORD, SALT, ITERATIONS_LINUX)
    const ct = buf.subarray(PREFIX_LEN)
    const peanutsBuf = tryCBC(peanutsKey, STANDARD_IV, ct)
    if (peanutsBuf) {
      const stripped = stripHostHash(peanutsBuf, host)
      const v = stripped.toString('utf8')
      if (isPrintable(v)) return v
    }

    //
    // Path 3: direct DPAPI (very old Chrome pre-80 blobs)
    //
    try { return decryptDPAPIRaw(buf.subarray(PREFIX_LEN)).toString('utf8') } catch { return null }
  }

  // macOS / Linux / BSD: AES-128-CBC, PBKDF2-derived key
  const ct = buf.subarray(PREFIX_LEN)

  for (const key of candidateKeys(browserName, prefix)) {
    const plain = tryCBC(key, STANDARD_IV, ct)
    if (plain === null) continue

    // A matching host hash proves the key is right (and the value may be empty).
    // Without one, printable output is the only evidence.
    const stripped = stripHostHash(plain, host)
    const value    = stripped.toString('utf8')
    if (stripped !== plain || isPrintable(value)) return value
  }

  return null
}

//
// Public API
//

// Pass only the encrypted cookies to this function.
// profileDir is required on Windows to locate the Local State file for key extraction.
export function decryptCookies(cookies, browserName, profileDir = null) {
  const source = { darwin: 'macOS Keychain', linux: 'secret service', win32: 'DPAPI' }

  // macOS shows the Keychain prompt up to twice: once per keychain entry that Chrome
  // has created (login keychain + local items keychain). Both prompts are for the same
  // key. Click Allow or Always Allow on each — Always Allow skips future prompts.
  console.log(`  🔐 Querying ${source[process.platform] ?? process.platform} for ${browserName} decryption key${process.platform === 'darwin' ? dim(' — if you get 2 password prompts it is normal') : ''}`)

  let decrypted = 0, failed = 0, fatalError = null

  for (const cookie of cookies) {
    try {
      const plaintext = decryptBlob(cookie.encryptedValue, cookie.domain, browserName, profileDir)
      if (plaintext !== null) {
        cookie.value = plaintext
        decrypted++
      } else {
        cookie.value = ''
        failed++
      }
    } catch (err) {
      // Let cancellation propagate immediately
      if (err instanceof KeychainCancelledError) throw err

      if (!fatalError) {
        fatalError = err
        console.warn(`\n  ⚠  Fatal error when decoding cookie value: ${cookie.name}`)
      }

      cookie.value = ''
      failed++
    }
  }

  if (fatalError) {
    throw fatalError
  } else {
    const v20 = v20CountFor.get(browserName) ?? 0
    const failOther = failed - v20
    const parts = []
    if (decrypted > 0)  parts.push(`${decrypted} decrypted`)
    if (v20 > 0)        parts.push(`${v20} v20`)
    if (failOther > 0)  parts.push(`${failOther} failed`)
    console.log(`  ${decrypted > 0 ? '✔' : '✖'}  ${parts.join(', ')}`)

    if (v20 > 0 && decrypted === 0) {
      console.warn(`  ⚠  All cookies use v20 app-bound encryption (Chrome/Edge 130+ blocks offline decryption)`)
      console.warn(`     → Use Firefox instead:  bun ./bin/yt -b firefox`)
    } else if (v20 > 0) {
      console.warn(`  ⚠  ${v20} v20 cookies could not be decrypted — some session data may be missing`)
    } else if (failed > 0 && decrypted === 0) {
      if (gcmFailedFor.has(browserName)) {
        console.warn(`  ⚠  AES-GCM auth failed — the Local State key may be wrong or cookie blobs use a different layout`)
        console.warn(`     Run with --debug for more detail`)
      } else {
        console.warn(`  ⚠  All cookies failed to decrypt`)
        console.warn(`     Check that ${browserName}'s "Local State" is readable and the profile path is correct`)
      }
    }
  }
}
