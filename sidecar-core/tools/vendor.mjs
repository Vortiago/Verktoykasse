#!/usr/bin/env node
// Copies into each plugin the core files that it imports, and the ones those import. Each plugin
// installs from its own Git subdirectory, so it carries the files it uses. See docs/adr/0009.
//
//   node sidecar-core/tools/vendor.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const CORE = fileURLToPath(new URL("../", import.meta.url));

/** The directories beside the core that import it or run its gate. */
export function listPlugins(core = CORE) {
  const root = join(core, "..");
  return readdirSync(root).filter((name) => name !== "sidecar-core" && !name.startsWith(".") && usesCore(join(root, name))).sort();
}

/** @param {string} folder */
const usesCore = (folder) => sourcesOf(folder).some((path) => /["'](?:\.{1,2}\/)+sidecar-core\//.test(readFileSync(path, "utf8")));

/** @param {string} source */
export const coreImports = (source) =>
  Array.from(source.matchAll(/["'](?:\.{1,2}\/)+sidecar-core\/((?:[\w-]+\/)*[\w-]+\.[jt]sx?)["']/g), ([, name]) => name);

/** The core files that a core file imports. @param {string} name @param {string} source */
const importsOf = (name, source) =>
  Array.from(source.matchAll(/["'](\.{1,2}\/(?:[\w-]+\/)*[\w-]+\.[jt]sx?)["']/g), ([, path]) => posix.join(posix.dirname(name), path));

/** The core files the plugin needs, in order of name. @param {string} plugin */
function neededFiles(plugin, core = CORE) {
  const needed = new Set(sourcesOf(join(core, "..", plugin)).flatMap((path) => coreImports(readFileSync(path, "utf8"))));
  // A set visits what is added while it runs, so this also follows the imports of an imported file.
  for (const name of needed) {
    for (const imported of importsOf(name, readFileSync(join(core, name), "utf8"))) needed.add(imported);
  }
  return [...needed].sort();
}

/** @param {string} folder */
const sourcesOf = (folder) =>
  globSync("**/*.{js,mjs,jsx,ts,tsx}", { cwd: folder, exclude: ["**/node_modules", "**/sidecar-core"] }).map((path) => join(folder, path));

/** @param {string} plugin @param {string} core */
const vendoredFolder = (plugin, core) => join(core, "..", plugin, "sidecar-core");

/** Git can check a file out with CRLF, so only the LF bytes identify it, as in vanilla-web/tools/check-vendored.mjs.
 * @param {string} path */
const readLf = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

/** @param {string} name @param {string} revision @param {string} body */
function stamped(name, revision, body) {
  const hash = createHash("sha256").update(body).digest("hex");
  return `// canonical source: sidecar-core/${name}@${revision} sha256:${hash} - @generated vendored copy, do not edit here\n${body}`;
}

/** @param {string} name @param {string} body @param {string} copy */
function isCurrent(name, body, copy) {
  const [, revision] = /^[^\n]*@([a-f0-9]+) /.exec(copy) ?? [];
  return revision !== undefined && copy === stamped(name, revision, body);
}

/** @param {string} folder */
function filesIn(folder) {
  try {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(folder, join(entry.parentPath, entry.name)).replaceAll(sep, "/"));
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
    !present.includes(name) || !isCurrent(name, readLf(join(core, name)), readLf(join(folder, name))));
  return { outdated, unneeded: present.filter((name) => !needed.includes(name)) };
}

/** An unchanged copy keeps its stamp, so the diff shows only what moved. @param {string} plugin @param {string} revision */
export function vendor(plugin, revision, core = CORE) {
  const { outdated, unneeded } = findDrift(plugin, core);
  const folder = vendoredFolder(plugin, core);
  for (const name of outdated) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), stamped(name, revision, readLf(join(core, name))));
  }
  for (const name of unneeded) removeCopy(folder, name);
}

/** @param {string} folder @param {string} name */
function removeCopy(folder, name) {
  rmSync(join(folder, name));
  const parent = posix.dirname(name);
  if (parent !== "." && !filesIn(join(folder, parent)).length) rmSync(join(folder, parent), { recursive: true });
}

if (import.meta.main) {
  const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: CORE, encoding: "utf8" }).trim();
  for (const plugin of listPlugins()) vendor(plugin, revision);
}
