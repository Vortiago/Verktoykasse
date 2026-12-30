import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLog } from "./log.js";

/** @param {import("node:test").TestContext} t */
function tempFolder(t) {
  const folder = mkdtempSync(join(tmpdir(), "auto-compact-"));
  t.after(() => rmSync(folder, { recursive: true }));
  return folder;
}

/** @param {string} file */
const eventsIn = (file) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).event);

test("only problems are written by default", (t) => {
  const file = join(tempFolder(t), "new", "log.jsonl");
  const log = createLog({ file, everything: false });
  for (const event of ["compacted", "failed", "resumed", "prompt-not-found", "error"]) log({ event });
  assert.deepEqual(eventsIn(file), ["failed", "prompt-not-found", "error"]);
});

test("every compaction is written when the log is on", (t) => {
  const file = join(tempFolder(t), "log.jsonl");
  const log = createLog({ file, everything: true });
  for (const event of ["compacted", "resumed", "failed"]) log({ event });
  assert.deepEqual(eventsIn(file), ["compacted", "resumed", "failed"]);
});

test("a log that cannot be written does not throw", (t) => {
  const reported = t.mock.method(console, "error", () => {});
  const notAFolder = join(tempFolder(t), "file");
  writeFileSync(notAFolder, "");
  createLog({ file: join(notAFolder, "log.jsonl"), everything: true })({ event: "compacted" });
  assert.equal(reported.mock.callCount(), 1);
});
