/**
 * 0.9.2 — Node 22.12 floor + `tar` override.
 *
 * `tar` is overridden to the 8.x line to close the archive-extraction
 * advisories; tar 8 needs Node >= 22. These tests pin the floor, the override
 * and the prebuilt-only loading policy so none drifts silently.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { MIN_NODE_VERSION, nodeFloorWarning } from "../src/shared/node-floor.js";

const ROOT = join(__dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const pkg = JSON.parse(read("package.json"));
const lock = JSON.parse(read("package-lock.json"));

type V = [number, number, number];
const ver = (s: string): V => {
  const p = s.split(".").map(Number);
  return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0];
};
const cmp = (a: V, b: V): number => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

/**
 * Does `range` (an npm `engines.node` range) accept version `v`? Covers the
 * comparator shapes that occur in lockfiles: >=, >, <=, <, =, ^, ~, bare and
 * partial versions, x/* wildcards, space-joined AND, `||` OR. Anything it
 * cannot parse (hyphen ranges, prereleases) is treated as NOT accepted, so an
 * unknown shape fails the test instead of passing it.
 */
function accepts(range: string, version: string): boolean {
  const v = ver(version);
  const one = (c: string): boolean => {
    if (c === "*" || c === "x") return true;
    const m = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/.exec(c);
    if (!m) return false;
    const wild = (s: string | undefined) => s === undefined || s === "x" || s === "*";
    const maj = Number(m[2]);
    const hasMin = !wild(m[3]), hasPat = !wild(m[4]);
    const min = hasMin ? Number(m[3]) : 0, pat = hasPat ? Number(m[4]) : 0;
    const lo: V = [maj, min, pat];
    // Exclusive upper bound of the partial version: 22 -> 23.0.0, 22.9 -> 22.10.0.
    const hi: V = !hasMin ? [maj + 1, 0, 0] : !hasPat ? [maj, min + 1, 0] : [maj, min, pat + 1];
    switch (m[1] ?? "=") {
      case ">=": return cmp(v, lo) >= 0;
      case ">": return cmp(v, hi) >= 0;      // >22 means >=23.0.0
      case "<": return cmp(v, lo) < 0;
      case "<=": return cmp(v, hi) < 0;      // <=22 means <23.0.0
      case "=": return cmp(v, lo) >= 0 && cmp(v, hi) < 0;
      case "^": return cmp(v, lo) >= 0 && cmp(v, maj > 0 ? [maj + 1, 0, 0] : hasMin ? [0, min + 1, 0] : [1, 0, 0]) < 0;
      case "~": return cmp(v, lo) >= 0 && cmp(v, hasMin ? [maj, min + 1, 0] : [maj + 1, 0, 0]) < 0;
      default: return false;
    }
  };
  return range.split("||").some((alt) => {
    const parts = alt.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/).filter(Boolean);
    return parts.length === 0 ? true : parts.every(one);
  });
}

describe("engines range checker (the instrument)", () => {
  const cases: Array<[string, string, boolean]> = [
    [">=22", "22.12.0", true], [">=24", "22.12.0", false],
    [">22", "22.12.0", false], [">22", "23.0.0", true], [">22.9", "22.12.0", true], [">22.12", "22.12.0", false],
    ["<=22", "22.12.0", true], ["<=21", "22.12.0", false], ["<22", "22.12.0", false], ["<23", "22.12.0", true],
    ["22", "22.12.0", true], ["22.x", "22.12.0", true], ["22.*", "22.12.0", true], ["20.x", "22.12.0", false],
    ["=22.12.0", "22.12.0", true], ["22.12.1", "22.12.0", false],
    ["^20.17.0 || >=22.9.0", "22.12.0", true], ["^20.19.0 || >=22.12.0", "22.9.0", false],
    ["^20.19.0 || >=22.12.0", "22.12.0", true], ["^18 || ^20", "22.12.0", false], ["^22.13", "22.12.0", false],
    ["~22.12.0", "22.12.5", true], ["~22.11", "22.12.0", false],
    [">=16 || 14 >=14.17", "22.12.0", true], [">=18 <22", "22.12.0", false], [">= 18", "22.12.0", true],
    ["*", "22.12.0", true], ["", "22.12.0", true],
    ["20 - 24", "22.12.0", false], [">=22.0.0-rc.1", "22.12.0", false], // unparsed shapes fail closed
  ];
  it.each(cases)("%s accepts %s -> %s", (range, version, want) => {
    expect(accepts(range, version)).toBe(want);
  });
});

describe("Node floor", () => {
  it("package.json, the lockfile and the runtime constant agree", () => {
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
    expect(lock.packages[""].engines.node).toBe(`>=${MIN_NODE_VERSION}`);
  });

  it("every dependency, development ones included, accepts the floor", () => {
    const bad: string[] = [];
    let checked = 0;
    for (const [k, v] of Object.entries<any>(lock.packages)) {
      if (!k || !v.engines?.node) continue;
      checked++;
      if (!accepts(v.engines.node, MIN_NODE_VERSION)) bad.push(`${k} ${v.engines.node}`);
    }
    expect(checked).toBeGreaterThan(100);
    expect(bad).toEqual([]);
  });

  it("warns below the floor and stays quiet at or above it", () => {
    for (const v of ["18.20.4", "20.19.0", "22.0.0", "22.9.0", "22.11.9", "v20.1.0"]) {
      expect(nodeFloorWarning(v), v).toMatch(/supports Node 22\.12\.0 or later; this is Node \d+\.\d+\.\d+/);
    }
    for (const v of ["22.12.0", "22.12.1", "22.23.4", "v24.0.0", "26.1.0", "not-a-version", ""]) {
      expect(nodeFloorWarning(v), v).toBeNull();
    }
  });

  it("every entry point logs the warning at startup, and memory_health reports it", () => {
    for (const f of ["src/mcp-client/index.ts", "src/daemon/index.ts", "src/mcp-server.ts"]) {
      expect(read(f), f).toMatch(/const nodeWarning = nodeFloorWarning\(\);\s*\n\s*if \(nodeWarning\) log\.warn\(/);
    }
    expect(read("src/tools/memory-health.ts")).toMatch(/if \(nodeWarning\) diagnostics\.push\(\{ severity: "warn", area: "node_version", message: nodeWarning \}\)/);
  });

  it("never throws, whatever it is handed", () => {
    for (const v of [undefined, null, 22, {}, [], "22", "v", "999999999999999999999.0.0"] as unknown[]) {
      expect(() => nodeFloorWarning(v as string)).not.toThrow();
    }
  });

  it("the esbuild bundles target node22", () => {
    for (const name of ["bundle", "bundle:mcp"]) {
      expect(pkg.scripts[name]).toContain("--target=node22");
    }
    expect(read("scripts/bundle-daemon.mjs")).toContain("--target=node22");
    expect(JSON.stringify(pkg.scripts) + read("scripts/bundle-daemon.mjs")).not.toMatch(/--target=node(1\d|20|21)\b/);
  });

  it("the README states the floor and no longer mentions Node 18 or 20", () => {
    const readme = read("README.md");
    expect(readme).not.toMatch(/Node(?:\.?js)?[ \t\->=v≥]*(?:18|20)\b/i);
    expect(readme).not.toMatch(/JS fallback/i);
    expect(readme).toContain("Node.js-22.12+-");
    expect(readme).toContain("Node.js >= 22.12");
  });
});

function parse(rel: string, text: string): ts.SourceFile {
  const kind = /\.tsx$/.test(rel) ? ts.ScriptKind.TSX : /\.ts$/.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
}
function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

/**
 * Every `getLlama(...)` call in a source file, found on the parsed syntax
 * tree (so comments, strings and regex literals cannot hide or fake one).
 * `buildNever` is true when the first argument is an object literal with the
 * property `build: "never"`.
 */
function getLlamaCalls(text: string, rel = "x.ts"): Array<{ buildNever: boolean }> {
  const out: Array<{ buildNever: boolean }> = [];
  walk(parse(rel, text), (n) => {
    if (!ts.isCallExpression(n)) return;
    const callee = n.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    if (name !== "getLlama") return;
    const arg = n.arguments[0];
    const buildNever = !!arg && ts.isObjectLiteralExpression(arg) && arg.properties.some((p) =>
      ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "build" &&
      ts.isStringLiteralLike(p.initializer) && p.initializer.text === "never");
    out.push({ buildNever });
  });
  return out;
}

/** Module specifiers a file imports, requires or re-exports (static and dynamic). */
function importedModules(text: string, rel = "x.ts"): string[] {
  const out: string[] = [];
  walk(parse(rel, text), (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) {
      out.push(n.moduleSpecifier.text);
    } else if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteralLike(n.arguments[0]) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
      out.push((n.arguments[0] as ts.StringLiteralLike).text);
    }
  });
  return out;
}
const isTar = (spec: string) => /^(?:node:)?tar(?:\/|$)/.test(spec);

/** Every script/source file under src, scripts and hooks, as [relative path, text]. */
function sourceFiles(): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const visit = (dir: string) => {
    for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) visit(rel);
      else if (/\.(ts|tsx|mjs|cjs|js)$/.test(e.name)) out.push([rel, read(rel)]);
    }
  };
  for (const d of ["src", "scripts", "hooks"]) visit(d);
  return out;
}

describe("tar override", () => {
  it("pins tar to an exact fixed release", () => {
    expect(pkg.overrides.tar).toMatch(/^\d+\.\d+\.\d+$/);
    expect(cmp(ver(pkg.overrides.tar), [8, 0, 2])).toBeGreaterThanOrEqual(0);
  });

  it("no tar below 8.0.2 is left anywhere in the lockfile", () => {
    const tars = Object.entries<any>(lock.packages).filter(([k]) => /(^|\/)node_modules\/tar$/.test(k));
    expect(tars.length).toBeGreaterThan(0);
    for (const [k, v] of tars) {
      expect(cmp(ver(v.version), [8, 0, 2]), `${k}@${v.version}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("the import finder sees every form and ignores comments and strings", () => {
    const src = [
      'import a from "tar";', 'import "tar";', 'import { x } from "tar/lib/extract";', 'export * from "node:tar";',
      'const b = require("tar");', 'const c = await import("tar");',
      '// import z from "tar"', '/* require("tar") */', 'const s = "require(\\"tar\\")";', 'import t from "tar-stream";', 'import u from "./tar";',
    ].join("\n");
    expect(importedModules(src).filter(isTar)).toEqual(["tar", "tar", "tar/lib/extract", "node:tar", "tar", "tar"]);
  });

  it("nothing in this package imports tar (the 8.x API differs)", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter(([rel, text]) => importedModules(text, rel).some(isTar)).map(([rel]) => rel)).toEqual([]);
  });
});

describe("prebuilt-only embedding runtime", () => {
  it("the call finder sees real calls and is not fooled by comments, strings or regexes", () => {
    const calls = (s: string) => getLlamaCalls(s).map((c) => c.buildNever);
    expect(calls('// getLlama()\n/* getLlama({}) */\nconst a = await getLlama({ build: "never", x: f(1) });')).toEqual([true]);
    expect(calls('getLlama();\n// build: "never"\n')).toEqual([false]);
    expect(calls('const g = "src/*"; const x = await getLlama(); /* c */')).toEqual([false]);
    expect(calls('const s = "a // b"; getLlama();')).toEqual([false]);
    expect(calls('const s = "x"// getLlama()')).toEqual([]);
    expect(calls('getLlama({ note: ")", build: "never" })')).toEqual([true]);
    expect(calls('// see /proc/*/cmdline\nconst y = 1;\nmod.getLlama({ build: "auto" }); /* end */')).toEqual([false]);
    expect(calls('const r = /\\/\\*/; getLlama({ "build": \`never\` });')).toEqual([true]);
    expect(calls('getLlama({ gpu: "auto" }); const o = { build: "never" };')).toEqual([false]);
    expect(calls('getLlama(opts)')).toEqual([false]);
  });

  it("every getLlama() call in src, scripts and hooks passes build: \"never\"", () => {
    const offenders: string[] = [];
    let calls = 0;
    for (const [rel, text] of sourceFiles()) {
      for (const c of getLlamaCalls(text, rel)) {
        calls++;
        if (!c.buildNever) offenders.push(rel);
      }
    }
    expect(calls).toBeGreaterThanOrEqual(2); // llama-loader.ts + the benchmark script
    expect(offenders).toEqual([]);
  });

  it("no install path runs dependency scripts", () => {
    expect(read(".npmrc")).toMatch(/^ignore-scripts=true$/m);
    expect(read("src/engine/bootstrap.ts")).toMatch(/"ci",\s*"--omit=dev",\s*"--ignore-scripts"/);
    expect(read(".github/workflows/build-release.yml")).toMatch(/npm ci --ignore-scripts/);
    expect(read("src/engine/bootstrap.ts") + read(".github/workflows/build-release.yml")).not.toMatch(/npx[^\n]*node-llama-cpp[^\n]*source/);
  });
});
