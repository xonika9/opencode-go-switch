import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

const missing = [];
function assertFile(relPath, label) {
  const fullPath = resolve(root, relPath);
  if (!existsSync(fullPath)) {
    missing.push(`${label}: ${relPath}`);
  }
}

if (typeof pkg.main === "string") assertFile(pkg.main, "main");
if (typeof pkg.types === "string") assertFile(pkg.types, "types");

for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  if (typeof target === "string") {
    assertFile(target, `exports["${subpath}"]`);
  } else if (target && typeof target === "object") {
    for (const [cond, file] of Object.entries(target)) {
      if (typeof file === "string") {
        assertFile(file, `exports["${subpath}"].${cond}`);
      }
    }
  }
}

for (const ext of pkg.pi?.extensions ?? []) {
  assertFile(ext, "pi.extensions");
}

if (missing.length > 0) {
  throw new Error(`Missing packaged files:\n${missing.join("\n")}`);
}

const dtsFiles = [];
function collectDts(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectDts(full);
    } else if (entry.endsWith(".d.ts")) {
      dtsFiles.push(full);
    }
  }
}
collectDts(join(root, "dist"));

if (dtsFiles.length === 0) {
  throw new Error("No .d.ts files found in dist/");
}

const badImports = [];
for (const file of dtsFiles) {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (/\.ts["']/.test(lines[i])) {
      badImports.push(`${file}:${i + 1}: ${lines[i]}`);
    }
  }
}

if (badImports.length > 0) {
  throw new Error(`Found .ts specifiers in built declaration files:\n${badImports.join("\n")}`);
}

const mainMod = await import("opencode-go-switch");
const serverMod = await import("opencode-go-switch/server");
const rpcMod = await import("opencode-go-switch/rpc");
const tuiMod = await import("opencode-go-switch/tui");
const piMod = await import("opencode-go-switch/pi");
const pkgMod = await import("opencode-go-switch/package.json", { with: { type: "json" } });

if (serverMod.default?.id !== "opencode-go-switch" || mainMod.default !== serverMod.default) {
  throw new Error("Package main/server exports do not resolve to the OpenCode plugin");
}
if (typeof serverMod.readOptions !== "function") {
  throw new Error("Server export is missing readOptions");
}
if (!rpcMod.Contract) {
  throw new Error("RPC export is missing Contract");
}
if (!tuiMod.default) {
  throw new Error("TUI export is missing default plugin");
}
if (typeof piMod.default !== "function") {
  throw new Error("Pi export is missing default extension factory");
}
if (pkgMod.default?.name !== "opencode-go-switch") {
  throw new Error("package.json export did not resolve to opencode-go-switch metadata");
}

console.log(`Verified ${dtsFiles.length} declaration files, package exports, and pi.extensions.`);
