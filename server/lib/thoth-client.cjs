'use strict'

// thoth-client v1
//
// Usage-telemetry sender for Thoth. Copy this single file into an app; it has
// no dependencies and loads from both CommonJS and ES module code.
//
//   const thoth = require('./thoth-client.cjs')
//
//   const telemetry = thoth.start({
//     app: 'signalk-my-plugin',        // ID registered in Thoth admin
//     version: pkg.version,
//     dataDir: app.getDataDirPath(),   // the app's own persistent data folder
//     enabled: options.telemetry !== false,
//     core: { skVersion: '2.14.0' },   // optional extra environment fields
//     custom: () => ({ bmsModel }),    // optional, evaluated at every ping
//     debug: app.debug                 // optional log function
//   })
//
//   telemetry.stop()                   // when the app or plugin stops
//
// It sends one ping shortly after start and one every 24 hours. It never
// throws and never retries: a failed ping is simply skipped until the next.
// The only thing it stores is a random install ID in `dataDir`.

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const http = require('http')
const https = require('https')

const CLIENT_VERSION = 1
// Public Thoth ingest URL. Installed apps keep using it until they are
// updated, so move the server by repointing DNS, not by changing this.
const DEFAULT_ENDPOINT = 'https://telemetry.fernander.net/api/v1/ping'

const ID_FILE = 'thoth-install-id'
const DAY_MS = 86400000
const DEFAULT_INITIAL_DELAY_MS = 60000
const TIMEOUT_MS = 10000

// Mirrors the limits enforced by the Thoth server.
const MAX_KEYS = 30
const MAX_KEY_LENGTH = 40
const MAX_STRING_VALUE = 100

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function newUuid() {
  const bytes = crypto.randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function installId(dataDir) {
  const file = path.join(dataDir, ID_FILE)
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (UUID.test(existing)) return existing
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const id = newUuid()
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(file, id + '\n')
  return id
}

// Keeps only what the server accepts, so one bad value cannot sink a ping.
function flat(input) {
  const out = {}
  if (input === null || typeof input !== 'object') return out
  let count = 0
  for (const [key, value] of Object.entries(input)) {
    if (count >= MAX_KEYS) break
    if (key.length === 0 || key.length > MAX_KEY_LENGTH) continue
    if (typeof value === 'string') out[key] = value.slice(0, MAX_STRING_VALUE)
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value
    else continue
    count++
  }
  return out
}

function post(endpoint, body, onRequest) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint)
    const transport = url.protocol === 'http:' ? http : https
    const data = JSON.stringify(body)
    const request = transport.request(
      url,
      {
        method: 'POST',
        timeout: TIMEOUT_MS,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
      },
      (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      }
    )
    request.on('timeout', () => request.destroy(new Error('timed out')))
    request.on('error', reject)
    onRequest(request)
    request.end(data)
  })
}

function start(options) {
  const { app, version, dataDir, core, custom } = options
  const debug = typeof options.debug === 'function' ? options.debug : () => {}
  const endpoint = options.endpoint || DEFAULT_ENDPOINT
  const initialDelay =
    typeof options.initialDelayMs === 'number' ? options.initialDelayMs : DEFAULT_INITIAL_DELAY_MS
  const idle = { stop() {} }

  if (options.enabled === false) return idle
  if (!app || !version || !dataDir || !endpoint) {
    debug('thoth: not started, app, version, dataDir and endpoint are required')
    return idle
  }

  let stopped = false
  let timer = null
  let inFlight = null

  async function ping() {
    try {
      const body = {
        app,
        version: String(version),
        installId: installId(dataDir),
        core: flat({
          client: CLIENT_VERSION,
          node: process.version.split('.')[0],
          os: process.platform,
          arch: process.arch,
          ...core
        }),
        custom: flat(typeof custom === 'function' ? await custom() : custom)
      }
      if (stopped) return
      const status = await post(endpoint, body, (request) => {
        inFlight = request
      })
      debug(`thoth: ping answered ${status}`)
    } catch (err) {
      debug(`thoth: ping skipped, ${err.message}`)
    } finally {
      inFlight = null
    }
  }

  function schedule(delay) {
    timer = setTimeout(() => {
      schedule(DAY_MS)
      ping()
    }, delay)
    // Never keep the host process alive just for telemetry.
    timer.unref()
  }
  schedule(initialDelay)

  return {
    stop() {
      stopped = true
      clearTimeout(timer)
      if (inFlight) inFlight.destroy()
    }
  }
}

module.exports = { start }
