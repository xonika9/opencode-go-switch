import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { VERSION } from "../src/defaults.js";

const ROOT_DIR = resolve(import.meta.dir, "..");
const SRC_DIR = resolve(ROOT_DIR, "src");
const DIST_DIR = resolve(ROOT_DIR, "dist");
const PACKAGE_JSON_PATH = resolve(ROOT_DIR, "package.json");

const SHARED_MODULES = new Set([
  "defaults",
  "types",
  "sanitize",
  "select",
  "usage",
  "status",
  "switcher",
  "fetch",
]);

const OPENCODE_MODULES = new Set(["server", "rpc", "tui"]);
const PI_MODULES = new Set(["pi", "pi-accounts"]);

const OPENCODE_PACKAGES = ["@opencode/", "effect", "solid-js"] as const;
const PI_PACKAGES = ["@earendil-works/", "typebox"] as const;

interface PackageJson {
  readonly version: string;
  readonly exports?: Record<string, unknown>;
  readonly pi?: { readonly extensions?: readonly string[] };
  readonly peerDependenciesMeta?: Record<string, { readonly optional?: boolean }>;
}

function readPackageJson(): PackageJson {
  return JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as PackageJson;
}

function matchesPackage(specifier: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith("/")
      ? specifier.startsWith(pattern)
      : specifier === pattern || specifier.startsWith(`${pattern}/`),
  );
}

function moduleNameFromFile(fileName: string): string {
  return basename(fileName, extname(fileName));
}

function relativeModuleName(specifier: string): string | null {
  if (!specifier.startsWith("./")) return null;
  const trimmed = specifier.slice(2);
  if (trimmed.includes("/")) return null;
  return trimmed.replace(/\.(?:d\.ts|ts|js|mjs|cjs)$/, "");
}

function stringLiteralText(node: ts.Node | undefined): string | null {
  if (node === undefined) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function extractModuleSpecifiers(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const scriptKind = filePath.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const specifiers: string[] = [];

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const text = stringLiteralText(node.moduleSpecifier);
      if (text !== null) specifiers.push(text);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (ts.isExternalModuleReference(node.moduleReference)) {
        const text = stringLiteralText(node.moduleReference.expression);
        if (text !== null) specifiers.push(text);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument)) {
        const text = stringLiteralText(node.argument.literal);
        if (text !== null) specifiers.push(text);
      }
    } else if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const text = stringLiteralText(firstArg);
        specifiers.push(text ?? "<dynamic-import>");
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        const text = stringLiteralText(firstArg);
        specifiers.push(text ?? "<dynamic-require>");
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return specifiers;
}

function listModuleFiles(rootDir: string, extension: ".ts" | ".js", dir = rootDir): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listModuleFiles(rootDir, extension, fullPath));
    } else if (entry.isFile() && entry.name.endsWith(extension) && !entry.name.endsWith(".d.ts")) {
      files.push(relative(rootDir, fullPath));
    }
  }
  return files.sort();
}

function collectExportTargets(value: unknown, targets: string[] = []): string[] {
  if (typeof value === "string") {
    targets.push(value);
  } else if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      collectExportTargets(child, targets);
    }
  }
  return targets;
}

function moduleDirectoriesToAudit(): Array<{ readonly label: string; readonly dir: string; readonly ext: ".ts" | ".js" }> {
  const dirs: Array<{ readonly label: string; readonly dir: string; readonly ext: ".ts" | ".js" }> = [
    { label: "src", dir: SRC_DIR, ext: ".ts" },
  ];
  if (existsSync(DIST_DIR)) {
    dirs.push({ label: "dist", dir: DIST_DIR, ext: ".js" });
  }
  return dirs;
}

describe("module classification", () => {
  test("every src/*.ts module is explicitly classified into exactly one bucket", () => {
    const allBuckets = [SHARED_MODULES, OPENCODE_MODULES, PI_MODULES];
    const classified = new Set<string>();
    for (const bucket of allBuckets) {
      for (const name of bucket) {
        expect(classified.has(name)).toBe(false);
        classified.add(name);
      }
    }

    const srcModules = listModuleFiles(SRC_DIR, ".ts").map(moduleNameFromFile).sort();
    expect(srcModules).toEqual([...classified].sort());
  });

  test("every built dist/*.js module is explicitly classified when dist/ exists", () => {
    if (!existsSync(DIST_DIR)) return;
    const classified = new Set([...SHARED_MODULES, ...OPENCODE_MODULES, ...PI_MODULES]);
    const distModules = listModuleFiles(DIST_DIR, ".js").map(moduleNameFromFile).sort();
    expect(distModules).toEqual([...classified].sort());
  });
});

function collectViolations(
  modules: ReadonlySet<string>,
  isViolation: (specifier: string, relativeModule: string | null) => boolean,
): string[] {
  const violations: string[] = [];
  for (const { label, dir, ext } of moduleDirectoriesToAudit()) {
    for (const file of listModuleFiles(dir, ext)) {
      if (!modules.has(moduleNameFromFile(file))) continue;
      for (const specifier of extractModuleSpecifiers(resolve(dir, file))) {
        const nonLiteral = specifier === "<dynamic-import>" || specifier === "<dynamic-require>";
        if (nonLiteral || isViolation(specifier, relativeModuleName(specifier))) {
          violations.push(`${label}/${file} -> ${specifier}`);
        }
      }
    }
  }
  return violations;
}

describe("host-package isolation", () => {
  test("shared modules import only node:* builtins and relative shared modules", () => {
    const violations = collectViolations(
      SHARED_MODULES,
      (specifier, rel) => !specifier.startsWith("node:") && (rel === null || !SHARED_MODULES.has(rel)),
    );
    expect(violations).toEqual([]);
  });

  test("OpenCode modules never import Pi packages or Pi modules", () => {
    const violations = collectViolations(
      OPENCODE_MODULES,
      (specifier, rel) => matchesPackage(specifier, PI_PACKAGES) || (rel !== null && PI_MODULES.has(rel)),
    );
    expect(violations).toEqual([]);
  });

  test("Pi modules never import OpenCode packages or OpenCode modules", () => {
    const violations = collectViolations(
      PI_MODULES,
      (specifier, rel) => matchesPackage(specifier, OPENCODE_PACKAGES) || (rel !== null && OPENCODE_MODULES.has(rel)),
    );
    expect(violations).toEqual([]);
  });
});

describe("package metadata and build artifacts", () => {
  test("VERSION in src/defaults.ts and built dist/defaults.js matches package.json#version", async () => {
    const pkg = readPackageJson();
    expect(VERSION).toBe(pkg.version);
    const distDefaults = resolve(DIST_DIR, "defaults.js");
    if (existsSync(distDefaults)) {
      const built = (await import(distDefaults)) as { VERSION: string };
      expect(built.VERSION).toBe(pkg.version);
    }
  });

  test("host peer dependencies are marked optional in peerDependenciesMeta", () => {
    const pkg = readPackageJson();
    const meta = pkg.peerDependenciesMeta ?? {};
    expect(meta["@earendil-works/pi-ai"]?.optional).toBe(true);
    expect(meta["@earendil-works/pi-coding-agent"]?.optional).toBe(true);
    expect(meta["typebox"]?.optional).toBe(true);
    expect(meta["@opencode/plugin"]?.optional).toBe(true);
    expect(meta["effect"]?.optional).toBe(true);
  });

  test("every package.json#exports and pi.extensions entry resolves to a built file when dist/ exists", () => {
    const pkg = readPackageJson();
    const exportsMap = pkg.exports ?? {};
    const codeExportTargets: string[] = [];
    for (const [subpath, value] of Object.entries(exportsMap)) {
      if (subpath === "./package.json") {
        expect(value).toBe("./package.json");
        expect(existsSync(resolve(ROOT_DIR, value as string))).toBe(true);
        continue;
      }
      collectExportTargets(value, codeExportTargets);
    }
    const piExtensions = pkg.pi?.extensions ?? [];

    expect(codeExportTargets.length).toBeGreaterThan(0);
    expect(piExtensions.length).toBeGreaterThan(0);

    const allBuiltTargets = [...new Set([...codeExportTargets, ...piExtensions])];
    for (const target of allBuiltTargets) {
      expect(target.startsWith("./dist/")).toBe(true);
    }

    if (!existsSync(DIST_DIR)) return;

    const missing = allBuiltTargets.filter((target) => !existsSync(resolve(ROOT_DIR, target)));
    expect(missing).toEqual([]);
  });
});
