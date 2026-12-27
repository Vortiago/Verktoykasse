import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionStatus } from "./rpc.ts";

test("the sidebar reads from the session's directory on a shared server", async () => {
  const rpc = {
    status: async ({ sessionID }, options) =>
      sessionID === "s" && options?.location.directory === "/project" ? { limit: 260_000 } : {},
  };
  assert.deepEqual(await sessionStatus(rpc, "s", "/project"), { limit: 260_000 });
});
