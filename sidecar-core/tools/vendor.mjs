#!/usr/bin/env node
// Copies into each plugin the core files that it imports, and the ones those import. Each plugin
// installs from its own Git subdirectory, so it carries the files it uses. See docs/adr/0009.
//
//   node sidecar-core/tools/vendor.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CORE = fileURLToPath(new URL("../", import.meta.url));
const STAMP = /^\/\/ canonical source: sidecar-core\/(\S+)@[a-f0-9]+ sha256:([a-f0-9]{64}) - vendored copy, do not edit here$/;

/** The plugins beside the core whose tools/check.mjs runs its gate. */
export function listPlugins(core = CORE) {
  const siblings = readdirSync(join(core, ".."), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  return siblings.map(({ name }) => name).filter((name) => {
    const check = join(core, "..", name, "tools", "check.mjs");
    return existsSync(check) && readFileSync(check, "utf8").includes("sidecar-core/tools/gate.mjs");
  });
}

/** @param {string} source */
export const coreImports = (source) =>
  Array.from(source.matchAll(/["'](?:\.{1,2}\/)+sidecar-core\/([\w-]+\.[jt]sx?)["']/g), ([, name]) => name);

/** @param {string} source */
const siblingImports = (source) => Array.from(source.matchAll(/["']\.\/([\w-]+\.[jt]sx?)["']/g), ([, name]) => name);

/** The core files the plugin needs, in order of name. @param {string} plugin */
function neededFiles(plugin, core = CORE) {
  const needed = new Set(sourcesOf(join(core, "..", plugin)).flatMap((path) => coreImports(readFileSync(path, "utf8"))));
  // A set visits what is added while it runs, so this also follows the imports of an imported file.
  for (const name of needed) {
    for (const imported of siblingImports(readFileSync(join(core, name), "utf8"))) needed.add(imported);
  }
  return [...needed].sort();
}

/** @param {string} folder @returns {string[]} */
function sourcesOf(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "sidecar-core") return [];
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sourcesOf(path);
    return /\.[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

/** @param {string} plugin @param {string} core */
const vendoredFolder = (plugin, core) => join(core, "..", plugin, "sidecar-core");

/** @param {string} name @param {Buffer} body @param {string} copyPath */
function isCurrent(name, body, copyPath) {
  const copy = readFileSync(copyPath);
  const end = copy.indexOf("\n");
  const [, stampedName, stampedHash] = STAMP.exec(copy.toString("utf8", 0, end)) ?? [];
  return stampedName === name && stampedHash === sha256(body) && copy.subarray(end + 1).equals(body);
}

/** @param {Buffer} body */
const sha256 = (body) => createHash("sha256").update(body).digest("hex");

/** @param {string} folder */
function filesIn(folder) {
  try {
    return readdirSync(folder);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * The names of the copies that are missing, changed or no longer needed.
 * @param {string} plugin
 */
export function findDrift(plugin, core = CORE) {
  const needed = neededFiles(plugin, core);
  const folder = vendoredFolder(plugin, core);
  const present = filesIn(folder);
  const outdated = needed.filter((name) =>
    !present.includes(name) || !isCurrent(name, readFileSync(join(core, name)), join(folder, name)));
  return { outdated, unneeded: present.filter((name) => !needed.includes(name)) };
}

/** An unchanged copy keeps its stamp, so the diff shows only what moved. @param {string} plugin @param {string} revision */
export function vendor(plugin, revision, core = CORE) {
  const { outdated, unneeded } = findDrift(plugin, core);
  const folder = vendoredFolder(plugin, core);
  if (outdated.length) mkdirSync(folder, { recursive: true });
  for (const name of outdated) {
    const body = readFileSync(join(core, name));
    const stamp = `// canonical source: sidecar-core/${name}@${revision} sha256:${sha256(body)} - vendored copy, do not edit here\n`;
    writeFileSync(join(folder, name), Buffer.concat([Buffer.from(stamp), body]));
  }
  for (const name of unneeded) rmSync(join(folder, name));
}

if (import.meta.main) {
  const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: CORE, encoding: "utf8" }).trim();
  for (const plugin of listPlugins()) vendor(plugin, revision);
}
