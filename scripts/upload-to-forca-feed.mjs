// Publish artifacts to the Forca update-feed app (forca.apps.exowatt.com).
//
// COPIED VERBATIM from Exowatt-Labs/forca (config/scripts/upload-to-forca-feed.mjs).
// Keep in sync — the chunked upload protocol below is owned by forca-updates, and
// phi only reuses it to publish its binaries to the /downloads target.
//
// Usage:
//   FORCA_FEED_UPLOAD_TOKEN=... node scripts/upload-to-forca-feed.mjs \
//     --target downloads [--base-url https://forca.apps.exowatt.com] file [file...]
//
// Protocol (authoritative behavior: forca-updates repo, src/app/feed.py):
//   1. DELETE /api/upload/{target}/staging          — clean slate
//   2. PUT    /api/upload/{target}/{name}?offset=N&total=M   sequential raw chunks
//      (a 409 reports the offset the server has, so interrupted uploads resume)
//   3. POST   /api/upload/{target}/finalize         — {files:[{name,sha256}]};
//      the server verifies checksums and promotes *.yml manifests last.
import { createHash } from 'node:crypto'
import { openSync, readSync, closeSync, statSync } from 'node:fs'
import path from 'node:path'

const CHUNK_BYTES = 16 * 1024 * 1024 // Why: server caps chunks at 32 MiB; stay half to clear any edge body limit.
const VALID_TARGETS = new Set(['updates-stable', 'updates-rc', 'downloads'])
const MAX_ATTEMPTS = 4

function parseArgs(argv) {
  const files = []
  let target = ''
  let baseUrl = 'https://forca.apps.exowatt.com'
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--target') {
      target = argv[++i] ?? ''
    } else if (argv[i] === '--base-url') {
      baseUrl = argv[++i] ?? ''
    } else {
      files.push(argv[i])
    }
  }
  if (!VALID_TARGETS.has(target)) {
    throw new Error(`--target must be one of: ${[...VALID_TARGETS].join(', ')}`)
  }
  if (files.length === 0) {
    throw new Error('No files given')
  }
  return { target, baseUrl: baseUrl.replace(/\/+$/, ''), files }
}

const token = process.env.FORCA_FEED_UPLOAD_TOKEN ?? ''
if (!token) {
  console.error('FORCA_FEED_UPLOAD_TOKEN is not set')
  process.exit(1)
}

const { target, baseUrl, files } = parseArgs(process.argv)

async function request(method, url, body) {
  let lastError
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const init = {
        method,
        headers: { 'x-upload-token': token }
      }
      if (body) {
        init.headers['content-type'] = 'application/octet-stream'
        init.body = body
      }
      const res = await fetch(url, init)
      // Why: 409 is the resume signal, not a failure — hand it back to the caller.
      if (res.ok || res.status === 409) {
        return res
      }
      if (res.status >= 500) {
        lastError = new Error(`${method} ${url} -> ${res.status} ${await res.text()}`)
      } else {
        throw new Error(`${method} ${url} -> ${res.status} ${await res.text()}`)
      }
    } catch (err) {
      if (err instanceof Error && /-> 4\d\d/.test(err.message)) {
        throw err
      }
      lastError = err
    }
    await new Promise((r) => setTimeout(r, attempt * 2000))
  }
  throw lastError
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(8 * 1024 * 1024)
    let bytes
    while ((bytes = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytes))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

async function uploadFile(filePath) {
  const name = path.basename(filePath)
  const total = statSync(filePath).size
  const fd = openSync(filePath, 'r')
  try {
    let offset = 0
    while (offset < total) {
      const size = Math.min(CHUNK_BYTES, total - offset)
      const buf = Buffer.alloc(size)
      readSync(fd, buf, 0, size, offset)
      const url = `${baseUrl}/api/upload/${target}/${encodeURIComponent(name)}?offset=${offset}&total=${total}`
      const res = await request('PUT', url, buf)
      if (res.status === 409) {
        const detail = await res.json().catch(() => ({}))
        const expected = Number(String(detail.detail ?? '').match(/\d+/)?.[0])
        if (!Number.isFinite(expected)) {
          throw new Error(`Unparseable 409: ${JSON.stringify(detail)}`)
        }
        offset = expected
        continue
      }
      const body = await res.json()
      offset = body.received
      process.stdout.write(`\r${name}: ${offset}/${total} bytes`)
    }
    process.stdout.write('\n')
  } finally {
    closeSync(fd)
  }
  return { name, sha256: sha256File(filePath) }
}

console.log(`Publishing ${files.length} file(s) to ${baseUrl} target=${target}`)
await request('DELETE', `${baseUrl}/api/upload/${target}/staging`)
const finalizeFiles = []
for (const file of files) {
  finalizeFiles.push(await uploadFile(file))
}
// Why: finalize needs a JSON body — issue it directly rather than through the octet-stream helper.
const finalizeRes = await fetch(`${baseUrl}/api/upload/${target}/finalize`, {
  method: 'POST',
  headers: { 'x-upload-token': token, 'content-type': 'application/json' },
  body: JSON.stringify({ files: finalizeFiles })
})
if (!finalizeRes.ok) {
  console.error(`finalize -> ${finalizeRes.status} ${await finalizeRes.text()}`)
  process.exit(1)
}
console.log(`Promoted: ${JSON.stringify((await finalizeRes.json()).promoted)}`)
