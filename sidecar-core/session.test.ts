import assert from "node:assert/strict"
import { test } from "node:test"
import type { Context } from "@opencode/plugin/promise/plugin"
import { listSessions } from "./session.ts"

function pages(...contents: string[][]) {
  const queries: object[] = []
  const list = async (query: { cursor?: string }) => {
    queries.push(query)
    const page = Number(query.cursor ?? 0)
    return { data: contents[page].map(id => ({ id })), cursor: { next: page + 1 < contents.length ? String(page + 1) : null } }
  }
  return { queries, ctx: { session: { list } } as unknown as Pick<Context, "session"> }
}

test("reads every page of the list with the same query", async () => {
  const { ctx, queries } = pages(["a", "b"], ["c"])
  const ids: string[] = []
  for await (const { id } of listSessions(ctx, { directory: "/work" }, new AbortController().signal)) ids.push(id)
  assert.deepEqual(ids, ["a", "b", "c"])
  assert.deepEqual(queries, [{ directory: "/work", cursor: undefined }, { directory: "/work", cursor: "1" }])
})

test("an abort ends the list, also in the middle of a page", async () => {
  const { ctx, queries } = pages(["a", "b"], ["c"])
  const lifetime = new AbortController()
  const ids: string[] = []
  for await (const { id } of listSessions(ctx, {}, lifetime.signal)) {
    ids.push(id)
    lifetime.abort()
  }
  assert.deepEqual(ids, ["a"])
  assert.equal(queries.length, 1)
})
