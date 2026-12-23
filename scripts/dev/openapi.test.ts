// Drift guard for site/openapi.json: adding or removing a route in api/src/app.ts without updating the spec fails here.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Operation {
  operationId?: string;
  tags?: string[];
  responses?: Record<string, unknown>;
  parameters?: Json[];
}
interface Doc {
  openapi: string;
  paths: Record<string, Record<string, Operation | Json>>;
}

const raw = readFileSync(join(ROOT, "site/openapi.json"), "utf8");
const doc = JSON.parse(raw) as Doc;
const root = doc as unknown as Json;

function resolve(ref: string): Json | undefined {
  if (!ref.startsWith("#/")) return undefined;
  let cur: Json | undefined = root;
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (cur === null || typeof cur !== "object" || !(key in cur)) return undefined;
    cur = (cur as Record<string, Json>)[key];
  }
  return cur;
}

function collectRefs(node: Json, out: string[]): void {
  if (Array.isArray(node)) for (const n of node) collectRefs(n, out);
  else if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") out.push(v);
      else collectRefs(v, out);
    }
  }
}

/** The name of a `parameters` entry when it is a path parameter (following a `$ref` into components). */
function pathParamName(p: Json): string | null {
  if (p === null || typeof p !== "object" || Array.isArray(p)) return null;
  const ref = p.$ref;
  const param = typeof ref === "string" ? resolve(ref) : p;
  if (param === null || param === undefined || typeof param !== "object" || Array.isArray(param)) return null;
  return param.in === "path" && typeof param.name === "string" ? param.name : null;
}

/** Every operation of the spec as `METHOD /path`. */
function specOperations(): { key: string; path: string; op: Operation }[] {
  const ops: { key: string; path: string; op: Operation }[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const m of METHODS) {
      const op = item[m];
      if (op) ops.push({ key: `${m.toUpperCase()} ${path}`, path, op: op as Operation });
    }
  }
  return ops;
}

/** `on("GET", "/api/x/:id", ...)` pairs of the router, with `:name` turned into `{name}`. */
function routerRoutes(): string[] {
  const src = readFileSync(join(ROOT, "api/src/app.ts"), "utf8");
  const found = new Set<string>();
  // Calls may be split over lines (`on(\n "POST",\n "/api/..."`); the helper's own definition has no string literals.
  for (const m of src.matchAll(/\bon\(\s*"([A-Z]+)"\s*,\s*"([^"]+)"/g)) {
    found.add(`${m[1]} ${m[2]!.replace(/:([A-Za-z]+)/g, "{$1}")}`);
  }
  return [...found];
}

describe("site/openapi.json", () => {
  test("is OpenAPI 3.1 and every $ref resolves inside the document", () => {
    expect(doc.openapi.startsWith("3.1")).toBe(true);
    const refs: string[] = [];
    collectRefs(root, refs);
    expect(refs.length).toBeGreaterThan(0);
    const dangling = [...new Set(refs)].filter((r) => resolve(r) === undefined);
    expect(dangling).toEqual([]);
  });

  test("lists exactly the /api routes registered in api/src/app.ts", () => {
    const code = new Set(routerRoutes());
    expect(code.size).toBeGreaterThan(30); // the regex found the route table at all
    const spec = new Set(specOperations().filter((o) => o.path.startsWith("/api/")).map((o) => o.key));
    const missing = [...code].filter((k) => !spec.has(k)).sort();
    const extra = [...spec].filter((k) => !code.has(k)).sort();
    const problems = [
      ...missing.map((k) => `in app.ts but missing from site/openapi.json: ${k}`),
      ...extra.map((k) => `in site/openapi.json but not in app.ts: ${k}`),
    ];
    if (problems.length > 0) throw new Error(`site/openapi.json is out of date:\n${problems.join("\n")}`);
  });

  test("documents the non-/api routes the server answers", () => {
    const keys = new Set(specOperations().map((o) => o.key));
    for (const k of ["GET /healthz", "GET /metrics", "GET /.well-known/agent-registration.json"]) expect(keys.has(k)).toBe(true);
  });

  test("every operation has a unique operationId, tags, responses and declared path parameters", () => {
    const seen = new Map<string, string>();
    const problems: string[] = [];
    for (const { key, path, op } of specOperations()) {
      if (!op.operationId) problems.push(`${key}: no operationId`);
      else if (seen.has(op.operationId)) problems.push(`${key}: operationId ${op.operationId} already used by ${seen.get(op.operationId)}`);
      else seen.set(op.operationId, key);
      if (!op.tags || op.tags.length === 0) problems.push(`${key}: no tags`);
      if (!op.responses || Object.keys(op.responses).length === 0) problems.push(`${key}: no responses`);
      const declared = new Set<string>();
      const shared = doc.paths[path]!.parameters;
      for (const p of [...(Array.isArray(shared) ? shared : []), ...(op.parameters ?? [])]) {
        const name = pathParamName(p);
        if (name) declared.add(name);
      }
      for (const m of path.matchAll(/\{([^}]+)\}/g)) {
        if (!declared.has(m[1]!)) problems.push(`${key}: path parameter {${m[1]}} is not declared`);
      }
    }
    expect(problems).toEqual([]);
  });
});
