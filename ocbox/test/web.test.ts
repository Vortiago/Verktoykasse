// Test outbound policy without a live classifier or external requests.
import assert from "node:assert/strict"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"
import { test } from "node:test"
import { reviewWebRead, packageURL, publicAddress, search } from "../proxy/web.ts"

const allow = JSON.stringify({ reason: "Public reference", risk: "low", authorization: "high", outcome: "allow" })

test("only npm metadata and tarballs get a fixed registry destination", () => {
  for (const path of ["/npm/@opencode%2fplugin", "/npm/@opencode/plugin/-/plugin-2.6.7.tgz", "/npm/marked"]) {
    assert.equal(packageURL(path)?.host, "registry.npmjs.org")
  }
  for (const path of ["/npm//other.org", "/npm/name?text=data", "/npm/%2e%2e", "/npm/-/user", "/npm/foo/../../other",
    "/npm/foo/..", "/marked", "/v1/responses", "/repo.git/info/refs", "/-/-/file.tgz", "/npm/foo/-/file.js"]) {
    assert.equal(packageURL(path), undefined)
  }
})

test("npm ci can use the registry root for lockfile tarballs", () => {
  for (const path of ["/undici-types/-/undici-types-7.16.0.tgz", "/@types/node/-/node-24.10.1.tgz", "/npm/-/npm-12.2.3.tgz"]) {
    assert.equal(packageURL(path)?.href, `https://registry.npmjs.org${path}`)
  }
})

test("private destinations, credentials and alternate ports cannot reach the reviewer", async () => {
  let calls = 0
  for (const url of ["file:///etc/hosts", "http://localhost/", "https://127.0.0.1", "https://[::1]/",
    "https://user:pass@example.org", "https://example.org:8443", "https://example.org/?access_token=test"]) {
    assert.equal(await reviewWebRead(url, async () => { calls++; return allow }), "restricted")
  }
  assert.equal(calls, 0)
  for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "192.168.1.2", "172.16.1.1", "::1"]) {
    assert.equal(publicAddress(ip), false)
  }
  assert.equal(publicAddress("1.1.1.1"), true)
})

test("the existing auto-mode verdict must explicitly allow a low-risk read", async () => {
  const url = "https://opencode.ai/docs/build/plugins/"
  let evidence = ""
  assert.equal(await reviewWebRead(url, async prompt => { evidence = prompt; return allow }), "approved")
  assert.ok(evidence.includes(url))
  for (const value of ["", "yes", '{"tool":"read_file","path":"README.md"}']) {
    assert.equal(await reviewWebRead(url, async () => value), "invalid")
  }
  for (const value of [allow.replace('"allow"', '"deny"'), allow.replace('"low"', '"high"'), allow.replace('"low"', '"medium"')]) {
    assert.equal(await reviewWebRead(url, async () => value), "denied")
  }
  assert.equal(await reviewWebRead(url, async () => { throw new Error("offline") }), "unavailable")
})

test("the proxy sends only reviewed queries to the configured SearXNG search endpoint", async t => {
  async function listen(serve: RequestListener) {
    const server = createServer(serve)
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => { server.close() })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const received: unknown[] = []
  const base = await listen((request, response) => {
    received.push({ url: request.url, auth: request.headers.authorization })
    response.setHeader("Content-Type", "application/json").end('{"results":[]}')
  })
  let endpoint: string | undefined
  let verdict = allow.replace('"allow"', '"deny"')
  const proxy = await listen((_, response) => {
    search(endpoint, "git & npm", async () => verdict, response).catch(() => response.writeHead(502).end())
  })
  assert.equal((await fetch(proxy)).status, 503)
  endpoint = base
  assert.equal((await fetch(proxy)).status, 403)
  assert.equal(received.length, 0)
  verdict = allow
  const response = await fetch(proxy, { headers: { Authorization: "worker" } })
  assert.deepEqual(await response.json(), { results: [] })
  assert.deepEqual(received, [{ url: "/search?q=git+%26+npm&format=json", auth: undefined }])
})
