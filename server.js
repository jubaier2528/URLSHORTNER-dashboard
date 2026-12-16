const fs = require("node:fs")
const http = require("node:http")
const path = require("node:path")
const { Readable } = require("node:stream")
const { DatabaseSync } = require("node:sqlite")

const dataDirectory = process.env.DATA_DIR || path.join(__dirname, ".data")
fs.mkdirSync(dataDirectory, { recursive: true })

const database = new DatabaseSync(path.join(dataDirectory, "links.sqlite"))
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS kv_expiration ON kv (expires_at);
`)

const getValue = database.prepare("SELECT value, expires_at FROM kv WHERE key = ?")
const putValue = database.prepare(`
  INSERT INTO kv (key, value, expires_at) VALUES (?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
`)
const deleteValue = database.prepare("DELETE FROM kv WHERE key = ?")
const listValues = database.prepare(`
  SELECT key FROM kv
  WHERE (expires_at IS NULL OR expires_at > ?) AND key > ?
  ORDER BY key LIMIT ?
`)

const kv = {
  async get(key) {
    const normalizedKey = String(key)
    const entry = getValue.get(normalizedKey)
    if (!entry) return null
    if (entry.expires_at !== null && entry.expires_at <= Date.now()) {
      deleteValue.run(normalizedKey)
      return null
    }
    return entry.value
  },
  async put(key, value, options = {}) {
    const ttl = Number(options.expirationTtl)
    const expiresAt = Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : null
    putValue.run(String(key), String(value), expiresAt)
  },
  async delete(key) {
    deleteValue.run(String(key))
  },
  async list(options = {}) {
    const requestedLimit = Number(options.limit)
    const limit = Number.isFinite(requestedLimit) ? Math.min(1000, Math.max(1, Math.floor(requestedLimit))) : 100
    const cursor = typeof options.cursor === "string" ? options.cursor : ""
    const rows = listValues.all(Date.now(), cursor, limit + 1)
    const hasMore = rows.length > limit
    const keys = rows.slice(0, limit).map(row => ({ name: row.key }))
    return {
      keys,
      list_complete: !hasMore,
      cursor: hasMore ? keys[keys.length - 1].name : undefined,
    }
  },
}

globalThis.LINKS = kv
globalThis.CAPTCHA_ENABLED = process.env.CAPTCHA_ENABLED
globalThis.DASHBOARD_ENABLED = process.env.DASHBOARD_ENABLED
globalThis.DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD
globalThis.SAFE_BROWSING_API_KEY = process.env.SAFE_BROWSING_API_KEY

let workerFetch

globalThis.addEventListener = (type, listener) => {
  if (type === "fetch") workerFetch = listener
}

require("./index.js")

if (typeof workerFetch !== "function") {
  throw new Error("Worker fetch handler was not registered")
}

const server = http.createServer(async (incoming, outgoing) => {
  try {
    const forwardedProto = incoming.headers["x-forwarded-proto"]
    const externalProtocol = typeof forwardedProto === "string"
      ? forwardedProto.split(",")[0].trim().toLowerCase()
      : ""
    const protocol = externalProtocol === "https" ? "https:" : "http:"
    const requestUrl = new URL(incoming.url || "/", `${protocol}//${incoming.headers.host || "localhost"}`)
    if (requestUrl.pathname === "/healthz") {
      outgoing.writeHead(200, { "content-type": "text/plain; charset=UTF-8" })
      outgoing.end("ok")
      return
    }

    const headers = new Headers()
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value === undefined) continue
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item)
      } else {
        headers.set(name, value)
      }
    }

    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD"
    const request = new Request(requestUrl, {
      method: incoming.method,
      headers,
      ...(hasBody ? { body: Readable.toWeb(incoming), duplex: "half" } : {}),
    })

    let responsePromise
    const event = {
      request,
      respondWith(response) {
        responsePromise = Promise.resolve(response)
      },
      waitUntil(promise) {
        Promise.resolve(promise).catch(error => console.error("Background task failed:", error))
      },
    }

    workerFetch(event)
    if (!responsePromise) throw new Error("Worker did not provide a response")
    const response = await responsePromise
    response.headers.forEach((value, name) => outgoing.setHeader(name, value))
    outgoing.writeHead(response.status, response.statusText)
    outgoing.end(incoming.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()))
  } catch (error) {
    console.error("Request failed:", error)
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "text/plain; charset=UTF-8" })
    outgoing.end("Internal Server Error")
  }
})

const port = Number(process.env.PORT) || 3000
server.listen(port, "0.0.0.0", () => {
  console.log(`URL shortener listening on port ${port}`)
})

function shutdown() {
  server.close(() => {
    database.close()
    process.exit(0)
  })
}

process.on("SIGTERM", shutdown)
process.on("SIGINT", shutdown)
