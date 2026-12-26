import { join, resolve, sep } from "node:path";
import { realpathSync, statSync } from "node:fs";

export interface StaticDirs {
  siteDir: string;
  appDir: string;
}

/** Content-addressed files (`main-1k07e1mj.js`): the name changes with the content, so they never need revalidating. */
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Site assets and the app entry files keep their names across releases: a visitor sees a new release within minutes. */
const REVALIDATE_SHORT = "public, max-age=300, must-revalidate";
const SHORT_CACHE = "public, max-age=3600, must-revalidate";
const NO_CACHE = "no-cache";

/** `name-<8 chars of base36>.ext` as the app bundler emits for entry-imported chunks. */
const HASHED_CHUNK = /-[a-z0-9]{8}\.(?:js|css|map|woff2?|png|svg|webp)$/;

interface Found {
  path: string;
  mtime: number;
}

/**
 * The regular file at `rel` under `root`, or null. The path must stay inside `root` both lexically (`..`) and after
 * symlinks are resolved, so a link planted inside the tree cannot lead out of it.
 */
function resolveFile(root: string, rel: string): Found | null {
  const base = resolve(root);
  const full = resolve(base, `.${sep}${rel}`);
  if (full !== base && !full.startsWith(base + sep)) return null;
  try {
    const real = realpathSync(full);
    const realBase = realpathSync(base);
    if (real !== realBase && !real.startsWith(realBase + sep)) return null;
    const s = statSync(real);
    return s.isFile() ? { path: real, mtime: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

function candidates(rel: string): string[] {
  const clean = rel.replace(/^\/+/, "");
  if (clean === "" || clean.endsWith("/")) return [`${clean}index.html`];
  return [clean, `${clean}.html`, `${clean}/index.html`];
}

/** True when the validators the client sent say it already holds this exact version. */
function notModified(req: Request, etag: string, mtime: number): boolean {
  const none = req.headers.get("if-none-match");
  if (none !== null) {
    const weak = (t: string) => t.trim().replace(/^W\//, "");
    return none.trim() === "*" || none.split(",").some((t) => weak(t) === weak(etag));
  }
  const since = req.headers.get("if-modified-since");
  if (since !== null) {
    const t = Date.parse(since);
    return Number.isFinite(t) && Math.floor(mtime / 1000) * 1000 <= t;
  }
  return false;
}

async function fileResponse(req: Request, f: Found, cache: string): Promise<Response> {
  const file = Bun.file(f.path);
  const etag = `W/"${file.size.toString(16)}-${Math.floor(f.mtime).toString(16)}"`;
  const headers: Record<string, string> = {
    "content-type": file.type,
    "cache-control": f.path.endsWith(".html") ? NO_CACHE : cache,
    etag,
    "last-modified": new Date(f.mtime).toUTCString(),
  };
  headers["accept-ranges"] = "bytes";
  if (notModified(req, etag, f.mtime)) return new Response(null, { status: 304, headers });
  // One byte range, as media players send it (iOS Safari will not play a video from a server that ignores Range).
  const range = req.method === "GET" ? req.headers.get("range") : null;
  if (range !== null) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    const size = file.size;
    let start = NaN;
    let end = NaN;
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      } else {
        start = Math.max(0, size - Number(m[2]));
        end = size - 1;
      }
    }
    if (!Number.isFinite(start) || start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${size}` } });
    }
    return new Response(file.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
    });
  }
  return new Response(req.method === "HEAD" ? null : file, { headers });
}

/** Where the retired v1 page lived: its replacement is the v2 page. */
const MOVED: Record<string, string> = {
  "/how-it-works": "/docs/how-it-works.html",
  "/how-it-works/": "/docs/how-it-works.html",
  "/how-it-works.html": "/docs/how-it-works.html",
};

/** The only public files under a dot directory: RFC 9116's contact file and the MCP registry's domain proof. */
const WELL_KNOWN = ["/.well-known/security.txt", "/.well-known/mcp-registry-auth"];

/** Serves `/` from the site dir and `/app/` from the app dir. Returns null when nothing matches. */
export async function serveStatic(req: Request, url: URL, dirs: StaticDirs): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD") return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  // No NUL, no backslash (a separator on some systems, an encoding trick on others), and no dotfile or `..` segment
  // anywhere: this covers `.env`, `..%2f`, and a double-encoded `%252e%252e` that decodes to a literal name nothing matches.
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  // Apart from the WELL_KNOWN files nothing under a dot directory is public.
  if (!WELL_KNOWN.includes(pathname) && pathname.split("/").some((seg) => seg.startsWith("."))) return null;

  const moved = MOVED[pathname];
  if (moved) return new Response(null, { status: 301, headers: { location: `${moved}${url.search}` } });

  if (pathname === "/app") return new Response(null, { status: 301, headers: { location: "/app/" } });
  if (pathname === "/app/" || pathname === "/app/index.html") {
    const f = resolveFile(dirs.appDir, "index.html");
    return f ? fileResponse(req, f, NO_CACHE) : null;
  }
  if (pathname.startsWith("/app/")) {
    // Only the build output is public; `app/src`, `app/package.json` and the like are not.
    if (!pathname.startsWith("/app/dist/")) return null;
    const rel = pathname.slice("/app/dist/".length);
    const f = resolveFile(join(dirs.appDir, "dist"), rel);
    return f ? fileResponse(req, f, HASHED_CHUNK.test(rel) ? IMMUTABLE : REVALIDATE_SHORT) : null;
  }

  for (const rel of candidates(pathname)) {
    const f = resolveFile(dirs.siteDir, rel);
    if (f) return fileResponse(req, f, pathname.startsWith("/assets/") ? REVALIDATE_SHORT : SHORT_CACHE);
  }
  return null;
}

export async function notFoundPage(req: Request, dirs: StaticDirs): Promise<Response> {
  const f = resolveFile(dirs.siteDir, "404.html");
  if (f && req.method === "GET") {
    return new Response(Bun.file(f.path), { status: 404, headers: { "content-type": "text/html; charset=utf-8", "cache-control": NO_CACHE } });
  }
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** `https` is true when the public URL is https: only then are HSTS and `upgrade-insecure-requests` sent (a plain-http dev stack must stay reachable). */
export function securityHeaders(rpcUrl: string, https: boolean): Record<string, string> {
  let rpcOrigin = "";
  try {
    rpcOrigin = new URL(rpcUrl).origin;
  } catch {
    rpcOrigin = "";
  }
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    // api.github.com: the Post page reads a public issue straight from the browser.
    `connect-src 'self'${rpcOrigin ? ` ${rpcOrigin}` : ""} https://api.github.com`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(https ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
  return {
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    ...(https ? { "strict-transport-security": "max-age=15552000" } : {}),
  };
}
