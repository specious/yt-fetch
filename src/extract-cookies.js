import { execFileSync } from 'child_process'
import os from 'os'
import path from 'path'
import fs from 'fs/promises'

import { Database } from 'bun:sqlite'

import { APP_NAME } from './app.js'
import { getQuery } from './browsers.js'
import { decryptCookies, isEncryptedBlob } from './decrypt-cookies.js'

//
// Cookie extraction pipeline: database → snapshot → decrypt → de-duplicate.
//
// The public entry point is extractCookies(selected, opts). It decides whether a
// WAL-safe snapshot copy is needed, delegates to readAndDecrypt for the heavy
// lifting, and guarantees temp-file cleanup in a finally block regardless of outcome.
//

//
// WAL-safe snapshot
//
// Browsers keep their cookie database open while running. In WAL (Write-Ahead Log)
// mode, writes land in a -wal sidecar and are only checkpointed back to the main
// database periodically, so copying the main file alone silently misses recent
// commits. We snapshot the database, -wal and -shm together.
//

// Windows-only: copy a file that another process has open for writing (e.g. Edge's
// Cookies DB). fs.copyFile calls the Win32 CopyFileEx API, which opens the source
// with FILE_SHARE_READ only — not enough when Edge holds an open write handle, causing
// a sharing violation (EBUSY/EPERM/EACCES). Opening via .NET FileStream with
// FileShare.ReadWrite grants write-sharing to our reader, which is exactly what SQLite
// WAL mode requires of every opener of the database file.
function copyFileWin32Sync(src, dst) {
  const esc = s => s.replace(/'/g, "''")
  const ps = [
    `$sr=New-Object IO.FileStream('${esc(src)}',[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite)`,
    `$dw=New-Object IO.FileStream('${esc(dst)}',[IO.FileMode]::Create,[IO.FileAccess]::Write,[IO.FileShare]::None)`,
    `try{$sr.CopyTo($dw)}finally{$dw.Dispose();$sr.Dispose()}`,
  ].join(';')
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 })
}

// The copy holds live session cookies and keeps the source's permissions, and the
// OS temp directory can be shared, so it goes in a private (0700) directory.
async function snapshotDatabase(src) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `${APP_NAME}-`))
  const dst = path.join(dir, path.basename(src))

  try {
    // Main file must succeed — let errors propagate so the caller can report them.
    // On Windows, if the regular copy fails because Edge holds an exclusive lock,
    // fall back to a .NET FileStream copy with ReadWrite sharing.
    try {
      await fs.copyFile(src, dst)
    } catch (err) {
      if (process.platform === 'win32' && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        copyFileWin32Sync(src.replace(/\//g, '\\'), dst.replace(/\//g, '\\'))
      } else {
        throw err
      }
    }

    // WAL and SHM files are optional (may not exist when the browser is idle).
    await Promise.all(
      ['-wal', '-shm'].map(suffix => fs.copyFile(src + suffix, dst + suffix).catch(() => {}))
    )
  } catch (err) {
    await removeSnapshot(dst)
    throw err
  }

  return dst
}

async function removeSnapshot(dbPath) {
  await fs.rm(path.dirname(dbPath), { recursive: true, force: true }).catch(() => {})
}

//
// Probe whether the Chromium database can be queried directly (no copy needed).
// Returns false when the browser holds a WAL write lock — the signal that we need
// to fall back to a snapshot copy instead.
//
async function canQueryLive(dbPath, config) {
  let db
  try {
    db = new Database(dbPath, { readonly: true })
    db.query(getQuery(config)).all()
    return true
  } catch {
    return false
  } finally {
    db?.close()
  }
}

//
// Read, decrypt, and de-duplicate cookies from a session database.
// Returns { cookies, uniqueCount, method, sqliteVer, entryCount }.
//
async function readAndDecrypt(dbPath, originalPath, method, config, profileDir, opts) {
  const stat   = await fs.stat(dbPath)
  const sizeKB = (stat.size / 1024).toFixed(0)
  const sizeMB = (stat.size / 1024 / 1024).toFixed(1)

  const minBytes = config.sizeMin * 1024
  if (stat.size < minBytes) {
    throw new Error(
      `Cookie database is too small (${sizeKB} KB) — ` +
      `expected at least ${config.sizeMin} KB for a signed-in ${config.name} session.\n` +
      `  → Make sure you are signed in to YouTube in ${config.name} and re-run.`
    )
  }

  const db = new Database(dbPath, { readonly: true })
  let sqliteVer, rows
  try {
    sqliteVer = db.query('select sqlite_version() as v').get()?.v ?? '?'
    rows      = db.query(getQuery(config)).all()
  } finally {
    db.close()
  }

  if (rows.length === 0) {
    throw new Error(
      `No cookies found in this session store.\n\n` +
      `  → Make sure you have visited YouTube in this ${config.name} profile and are signed in, then re-run.\n` +
      `  → Or use -i to pick a different session.`
    )
  }

  // De-duplicate: keep the entry with the furthest expiry for each cookie name
  const seen = new Map()
  for (const row of rows) {
    const prev = seen.get(row.name)
    if (!prev || (row.expiry || 0) > (prev.expiry || 0)) seen.set(row.name, row)
  }
  const unique = [...seen.values()]

  // Decrypt Chromium-family encrypted cookies
  const toDecrypt = unique.filter(
    ck => (ck.value === '' || ck.value == null) && isEncryptedBlob(ck.encryptedValue)
  )

  if (toDecrypt.length > 0) {
    decryptCookies(toDecrypt, config.name, profileDir)
  }

  return {
    source: config.name,
    cookies: unique,
    uniqueCount: unique.length,
    method,
    sqliteVer,
    entryCount: rows.length,
    sizeKB,
    sizeMB,
    originalPath,
    tmpPath: method !== 'live' ? dbPath : null,
  }
}

//
// Public entry point
//
// Handles the copy strategy decision, then delegates to readAndDecrypt.
// Cleans up temp files in the finally block regardless of outcome.
//
export async function extractCookies(selected, opts) {
  const { path: dbPath, config, profile: profileDir } = selected

  let workingPath = dbPath
  let method      = 'live'

  // Firefox holds a write lock while running, so it is always snapshotted.
  if (config.alwaysCopy || !await canQueryLive(dbPath, config)) {
    try {
      workingPath = await snapshotDatabase(dbPath)
      method      = 'WAL-safe snapshot'
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM') {
        throw new Error(
          `Cookie database is locked by ${config.name} — close the browser and try again.\n` +
          `  → On Windows, check for background browser processes (WebView2, updaters).`
        )
      }
      throw err
    }
  }

  try {
    return await readAndDecrypt(workingPath, dbPath, method, config, profileDir, opts)
  } finally {
    if (workingPath !== dbPath) await removeSnapshot(workingPath)
  }
}
