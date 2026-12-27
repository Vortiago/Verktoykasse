// Each Git subdirectory installs on its own. The task list owns the shared sidecar code.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const canon = new URL("../tasklist-sidecar/", root);
const files = ["file-store.js", "json-reply.js", "settings.js", "sidecar.js", "transcript.js"];

function matches(target, prefix, suffix, body) {
  let copy;
  try {
    copy = readFileSync(target);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const end = copy.indexOf("\n");
  const stamp = copy.toString("utf8", 0, end);
  const revision = stamp.slice(prefix.length, stamp.indexOf(" ", prefix.length));
  return /^[a-f0-9]+$/.test(revision) && stamp === `${prefix}${revision}${suffix}` && copy.subarray(end + 1).equals(body);
}

export function syncCore(revision) {
  if (revision) mkdirSync(new URL("core/", root), { recursive: true });
  for (const name of files) {
    const path = `core/${name}`;
    const body = readFileSync(new URL(path, canon));
    const hash = createHash("sha256").update(body).digest("hex");
    const target = new URL(path, root);
    const prefix = `// canonical source: tasklist-sidecar/${path}@`;
    const suffix = ` sha256:${hash} - vendored copy, do not edit here`;
    if (matches(target, prefix, suffix, body)) continue;
    if (!revision) throw new Error(`${path} differs from tasklist-sidecar. Run node tools/sync-core.mjs`);
    writeFileSync(target, Buffer.concat([Buffer.from(`${prefix}${revision}${suffix}\n`), body]));
  }
}

if (import.meta.main) {
  syncCore(execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: fileURLToPath(root), encoding: "utf8" }).trim());
}
