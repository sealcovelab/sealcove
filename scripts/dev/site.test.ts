// Static-site regression checks (links, anchors, meta, assets). Run with: bun run test:site
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = process.env.SITE_ROOT ? resolve(process.env.SITE_ROOT) : resolve(import.meta.dir, "..", "..", "site");
const read = (rel: string) => readFileSync(join(root, rel), "utf8");
const pages = [
  ...readdirSync(root).filter((f) => f.endsWith(".html")),
  ...readdirSync(join(root, "docs")).filter((f) => f.endsWith(".html")).map((f) => `docs/${f}`),
];
const indexable = pages.filter((p) => p !== "404.html");
const idsOf = (html: string) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));

/** The file a site path serves (extensionless and directory forms included), or null. */
function resolvePath(path: string): string | null {
  const clean = path.replace(/^\/+/, "");
  const tries = path === "/" || clean.endsWith("/") ? [`${clean}index.html`] : [clean, `${clean}.html`, `${clean}/index.html`];
  return tries.find((t) => existsSync(join(root, t)) && !t.endsWith("/")) ?? null;
}

describe("links", () => {
  test("every internal link, asset and anchor resolves", () => {
    const broken: string[] = [];
    for (const page of pages) {
      const html = read(page);
      for (const m of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
        const url = m[1]!;
        if (/^(https?:|mailto:|data:)/.test(url) || url === "") continue;
        const u = new URL(url, `https://sealcove.xyz/${page}`);
        if (/^\/(api|app|\.well-known)\//.test(u.pathname) || u.pathname === "/feed.xml") continue; // answered by the server, not a file
        const target = resolvePath(u.pathname);
        if (!target) {
          broken.push(`${page}: ${url}`);
          continue;
        }
        if (u.hash && target.endsWith(".html") && !idsOf(read(target)).has(u.hash.slice(1))) broken.push(`${page}: ${url} (no anchor)`);
      }
    }
    expect(broken).toEqual([]);
  });

  test("the stale v1 how-it-works page is gone and nothing links to it", () => {
    expect(existsSync(join(root, "how-it-works.html"))).toBe(false);
    for (const page of pages) expect(read(page)).not.toMatch(/href="\/how-it-works/);
  });

  test("the docs search index covers every h2/h3 anchor and no stale one", () => {
    const topics = JSON.parse(read("assets/topics.json")) as [string, string, string, string][];
    const indexed = new Set(topics.map((t) => t[2]));
    const expected = new Set<string>();
    for (const page of readdirSync(join(root, "docs")).filter((f) => f.endsWith(".html"))) {
      const article = read(`docs/${page}`).split('<article class="prose">')[1]!.split("</article>")[0]!;
      const url = page === "index.html" ? "/docs/" : `/docs/${page}`;
      expected.add(url);
      for (const m of article.matchAll(/<h[23] id="([^"]+)">/g)) expected.add(`${url}#${m[1]}`);
    }
    expect([...indexed].sort()).toEqual([...expected].sort());
  });

  test("sitemap lists only pages that exist, and robots.txt points at it", () => {
    const urls = [...read("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]!));
    expect(urls.length).toBeGreaterThan(5);
    for (const u of urls) {
      expect(u.origin).toBe("https://sealcove.xyz");
      expect(resolvePath(u.pathname)).not.toBeNull();
    }
    expect(read("robots.txt")).toContain("Sitemap: https://sealcove.xyz/sitemap.xml");
  });

  test("the sitemap lists every docs page", () => {
    const sitemap = read("sitemap.xml");
    for (const page of pages.filter((p) => p.startsWith("docs/"))) {
      const path = page === "docs/index.html" ? "/docs/" : `/${page}`;
      expect({ page, listed: sitemap.includes(`<loc>https://sealcove.xyz${path}</loc>`) }).toEqual({ page, listed: true });
    }
  });
});

describe("markup", () => {
  test("every list and list item opened on a page is closed", () => {
    const count = (html: string, re: RegExp) => [...html.matchAll(re)].length;
    const unbalanced: string[] = [];
    for (const page of pages) {
      const html = read(page);
      for (const [tag, open, close] of [
        ["ul", /<ul[\s>]/g, /<\/ul>/g],
        ["ol", /<ol[\s>]/g, /<\/ol>/g],
        ["li", /<li[\s>]/g, /<\/li>/g],
      ] as const) {
        const o = count(html, open);
        const c = count(html, close);
        if (o !== c) unbalanced.push(`${page}: <${tag}> opened ${o}, closed ${c}`);
      }
    }
    expect(unbalanced).toEqual([]);
  });
});

describe("docs navigation", () => {
  const docsPages = pages.filter((p) => p.startsWith("docs/"));
  const nav = (html: string, label: string) => new RegExp(`<nav class="docs-side" aria-label="${label}">(.*?)</nav>`, "s").exec(html)![1]!;
  const plain = (s: string) => s.replaceAll(' aria-current="page"', "");
  const hrefOf = (page: string) => (page === "docs/index.html" ? "/docs/" : `/${page}`);

  test("every docs page has the same sidebar and mobile menu, and marks only itself as current", () => {
    const reference = plain(nav(read("docs/index.html"), "Documentation"));
    for (const page of docsPages) {
      const html = read(page);
      for (const label of ["Documentation", "Documentation menu"]) {
        const links = nav(html, label);
        expect({ page, label, same: plain(links) === reference }).toEqual({ page, label, same: true });
        expect({ page, label, current: [...links.matchAll(/<a href="([^"]+)" aria-current="page">/g)].map((m) => m[1]) }).toEqual({ page, label, current: [hrefOf(page)] });
      }
      expect(html).toContain(`<summary>Docs · ${/<a href="[^"]+" aria-current="page">(.*?)<\/a>/.exec(nav(html, "Documentation"))![1]}</summary>`);
    }
  });

  test("the sidebar lists every docs page, and the docs overview links to each of them", () => {
    const sidebar = nav(read("docs/index.html"), "Documentation");
    const overview = read("docs/index.html");
    for (const page of docsPages.filter((p) => p !== "docs/index.html")) {
      expect({ page, sidebar: sidebar.includes(`href="${hrefOf(page)}"`) }).toEqual({ page, sidebar: true });
      expect({ page, overview: overview.includes(`<a class="card glass" href="${hrefOf(page)}">`) }).toEqual({ page, overview: true });
    }
  });
});

describe("HTTP API reference", () => {
  const decode = (s: string) => s.replaceAll("&amp;", "&");
  const norm = (method: string, path: string) => `${method} ${path.split("?")[0]!.replace(/:[A-Za-z]+/g, ":x")}`;
  const appSource = readFileSync(resolve(import.meta.dir, "..", "..", "api", "src", "app.ts"), "utf8");
  const implemented = [...appSource.matchAll(/\bon\(\s*"(GET|POST)",\s*"(\/api\/[^"]*)"/g)].map((m) => norm(m[1]!, m[2]!));
  const html = read("docs/api.html");
  const documented = [...html.matchAll(/<p class="route-sig"><span class="m m-(?:get|post)">(GET|POST)<\/span>([^<]*)</g)].map((m) => norm(m[1]!, decode(m[2]!)));
  const indexed = [...html.matchAll(/<tr><td><a href="#[^"]+"><code>(GET|POST) ([^<]*)<\/code><\/a><\/td>/g)].map((m) => norm(m[1]!, decode(m[2]!)));

  test("documents every /api route of api/src/app.ts, and none that does not exist", () => {
    expect(implemented.length).toBeGreaterThan(30);
    const docApi = documented.filter((r) => r.split(" ")[1]!.startsWith("/api/"));
    expect(implemented.filter((r) => !docApi.includes(r))).toEqual([]);
    expect(docApi.filter((r) => !implemented.includes(r))).toEqual([]);
  });

  test("the endpoint index lists exactly the documented routes, each linked to its section", () => {
    expect([...indexed].sort()).toEqual([...documented].sort());
    for (const m of html.matchAll(/<tr><td><a href="#([^"]+)"><code>/g)) expect(idsOf(html).has(m[1]!)).toBe(true);
  });
});

describe("x402 and worker docs", () => {
  test("the pins table names every field checkLockOffer can refuse", () => {
    const source = readFileSync(resolve(import.meta.dir, "..", "..", "packages", "core", "src", "x402.ts"), "utf8");
    const fields = new Set([...source.matchAll(/fail\("([A-Za-z]+)"/g)].map((m) => m[1]!));
    expect(fields.size).toBeGreaterThan(10);
    const html = read("docs/x402.html");
    const pins = html.slice(html.indexOf('id="pins"'), html.indexOf('id="authorization"'));
    for (const field of fields) expect({ field, named: pins.includes(`${field}</code>`) || pins.includes(`.${field}</code>`) }).toEqual({ field, named: true });
  });

  test("the x402 page documents the lock route, the headers and nonce = agreement id", () => {
    const html = read("docs/x402.html");
    for (const needle of ["/api/tasks/:id/milestones/:i/lock", "PAYMENT-REQUIRED", "PAYMENT-SIGNATURE", "PAYMENT-RESPONSE", "ReceiveWithAuthorization", "lockAll", "agreement id"]) {
      expect({ needle, found: html.includes(needle) }).toEqual({ needle, found: true });
    }
  });

  test("the worker page names MCP tools and SDK methods that exist", () => {
    const html = read("docs/workers.html");
    const mcp = readFileSync(resolve(import.meta.dir, "..", "..", "packages", "mcp", "src", "index.ts"), "utf8");
    const sdk = readFileSync(resolve(import.meta.dir, "..", "..", "packages", "sdk", "src", "client.ts"), "utf8");
    for (const tool of new Set(html.match(/sealcove_[a-z_]+/g) ?? [])) expect({ tool, exists: mcp.includes(`"${tool}"`) }).toEqual({ tool, exists: true });
    for (const m of new Set([...html.matchAll(/\bsc\.([a-zA-Z]+)\(/g)].map((x) => x[1]!))) expect({ method: m, exists: new RegExp(`\\n  (async )?${m}\\(`).test(sdk) }).toEqual({ method: m, exists: true });
  });
});

describe("openness and token claims", () => {
  test("install commands name only packages that are published on npm", () => {
    const published = new Set(["core", "sdk", "mcp"]);
    for (const page of pages) {
      const html = read(page);
      for (const m of html.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|i)\s+(?:-g\s+)?@sealcove\/([a-z-]+)/gi)) {
        expect({ page, name: m[1], published: published.has(m[1]!) }).toEqual({ page, name: m[1], published: true });
      }
      // the old "coming soon" wording must not linger now that the packages and the repository are live
      expect({ page, stale: /not on npm yet|repository is not public|run it from source for now/i.test(html) }).toEqual({ page, stale: false });
    }
  });

  test("the roadmap has the four groups, and the token page and landing name SEAL as the only token", () => {
    const roadmap = read("docs/roadmap.html");
    for (const id of ["live", "next", "building", "not-planned"]) expect(roadmap).toContain(`<h2 id="${id}">`);
    const token = read("docs/token.html");
    for (const phrase of [SEAL_CA, "not ours", "revenue share"]) expect({ phrase, found: token.includes(phrase) }).toEqual({ phrase, found: true });
    const landing = read("index.html");
    expect(landing).toContain('href="/docs/token.html"');
    expect(landing).toMatch(/any other token using the SeaLCove name is not ours/);
    for (const id of ["scenario", "audience", "visibility", "x402", "holders"]) expect(landing).toContain(`<section id="${id}"`);
  });
});

const SEAL_CA = "0x3c207a546A87ec518ad88E6535A1754217a0d213";

test("every header CA chip copies the SEAL contract, and no page still shows the placeholder", () => {
  for (const page of pages) {
    const html = read(page);
    const chips = [...html.matchAll(/class="ca-tag"[^>]*data-copy="([^"]+)"/g)].map((m) => m[1]);
    expect({ page, chips }).toEqual({ page, chips: [SEAL_CA] });
    expect({ page, placeholder: /0x0000…0000|placeholder until launch|No project token is live/.test(html) }).toEqual({ page, placeholder: false });
  }
});

describe("cache busting", () => {
  test("one version token is used for every asset reference, and site.js names it", () => {
    const tokens = new Set<string>();
    const files = [...pages, ...readdirSync(join(root, "assets")).filter((f) => /\.(css|js)$/.test(f)).map((f) => `assets/${f}`)];
    for (const f of files) for (const m of read(f).matchAll(/\?v=([\w.-]+)/g)) tokens.add(m[1]!);
    expect([...tokens]).toHaveLength(1);
    expect(read("assets/site.js").split("\n").slice(0, 10).join("\n")).toContain(`?v=${[...tokens][0]}`);
  });
});

describe("page metadata", () => {
  test("titles and descriptions are unique; indexable pages have canonical, Open Graph and a Twitter card", () => {
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const page of pages) {
      const html = read(page);
      expect(html).toContain('<html lang="en">');
      expect(html).toContain('<meta name="theme-color"');
      const title = /<title>(.*?)<\/title>/.exec(html)?.[1];
      const description = /<meta name="description" content="([^"]+)"/.exec(html)?.[1];
      expect(title).toBeTruthy();
      expect(description).toBeTruthy();
      expect(titles.has(title!)).toBe(false);
      expect(descriptions.has(description!)).toBe(false);
      titles.add(title!);
      descriptions.add(description!);
    }
    for (const page of indexable) {
      const html = read(page);
      expect(html).toMatch(/<link rel="canonical" href="https:\/\/sealcove\.xyz\/[^"]*">/);
      expect(html).toContain('<meta property="og:image" content="https://sealcove.xyz/assets/og.png');
      expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
      expect(html).toContain('<meta property="og:url"');
    }
    expect(read("404.html")).toContain('<meta name="robots" content="noindex">');
  });

  test("the 404 page carries no v1 wording", () => {
    expect(read("404.html")).not.toMatch(/pay on acceptance|refund after the deadline/i);
  });

  test("the OG image is a 1200x630 PNG", () => {
    const png = readFileSync(join(root, "assets/og.png"));
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1200, 630]);
  });
});

describe("honesty rules", () => {
  const text = pages.map((p) => [p, read(p)] as const);

  test("no page claims TEE/TDX, an AI judge or unqualified quantum safety", () => {
    for (const [page, html] of text) {
      for (const m of html.matchAll(/\b(TEE|TDX|AI judge)\b[^.<]*/g)) {
        const sentence = html.slice(Math.max(0, m.index! - 140), m.index! + m[0].length);
        expect({ page, ok: /\b(not|no|never|without|nothing|neither)\b/i.test(sentence) }).toEqual({ page, ok: true });
      }
      for (const m of html.matchAll(/quantum[- ](safe|resistant|proof)/gi)) {
        const before = html.slice(Math.max(0, m.index! - 40), m.index!);
        expect({ page, ok: /\bnot\s+$/i.test(before) }).toEqual({ page, ok: true });
      }
    }
  });

  test("every page that describes the KEM or quantum resistance states the key-derivation limit", () => {
    for (const [page, html] of text) {
      if (!/ML-KEM|quantum/i.test(html)) continue;
      expect({ page, caveat: /not quantum-safe|classical wallet|classical in key custody|classical key/i.test(html) }).toEqual({ page, caveat: true });
    }
  });

  test("privacy page names the deterministic-signature caveat and the same-origin trust assumption", () => {
    const html = read("docs/privacy.html");
    expect(html).toContain("deterministic");
    expect(html).toMatch(/Contract wallets/);
    expect(html).toMatch(/no recovery/);
    expect(html).toMatch(/served by the same origin/);
    expect(html).toMatch(/substitute/);
  });

  test("escrow docs scope ERC-1271 to every signer", () => {
    const html = read("docs/escrow.html");
    expect(html).toMatch(/payer, payee, arbiter and verifier/);
    expect(html).not.toMatch(/ERC-1271 for smart-contract wallets \(payer, payee\)/);
  });
});

describe("accessibility structure", () => {
  test("docs pages: the first heading is the h1 (sidebar labels are not headings) and heading levels never skip", () => {
    for (const page of pages) {
      const levels = [...read(page).matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
      expect({ page, first: levels[0] }).toEqual({ page, first: 1 });
      for (let i = 1; i < levels.length; i++) expect({ page, jump: levels[i]! - levels[i - 1]! <= 1 }).toEqual({ page, jump: true });
    }
  });

  test("every page has one main landmark, a skip link and a labelled primary nav", () => {
    for (const page of pages) {
      const html = read(page);
      expect(html.match(/<main[\s>]/g)).toHaveLength(1);
      expect(html).toContain('class="skip" href="#main"');
      expect(html).toContain('<nav class="nav-links" id="nav-links" aria-label="Primary">');
    }
  });

  test("the landing tour has a named pause/play control and a non-live status area", () => {
    const html = read("index.html");
    expect(html).toMatch(/<button type="button" class="tour-play" aria-label="Pause the automatic tour">/);
    expect(html).toContain('class="course-controls" aria-live="off"');
    const js = read("assets/site.js");
    expect(js).toContain("playButton.hidden = still");
  });

  test("the contract list does not put a button inside a description list", () => {
    const html = read("index.html");
    const list = html.slice(html.indexOf('class="addr-list"') - 10, html.indexOf("</ul>", html.indexOf('class="addr-list"')));
    expect(list).not.toContain("<dl");
    expect(list).not.toContain("<dt");
  });
});

describe("verify check", () => {
  test("compares the chain with the API and does not hard-code the cap or limits", () => {
    const js = read("assets/site.js");
    const block = js.slice(js.indexOf("const check = document.querySelector('.check-now')"), js.indexOf("// The receipt illustration"));
    expect(block).not.toMatch(/50000000|=== ?'50'|maxMilestones ?=== ?5/);
    for (const selector of ["0x355274ea", "0xfe25e00a", "0x2b7ac3f3", "0xf5b91b7b", "0x313ce567"]) expect(block).toContain(selector);
    // v2.1: the owner must be a different account from the arbiter, and revoked keys are reported
    for (const selector of ["0x8da5cb5b", "0xe30c3978", "0xfa01dc06"]) expect(block).toContain(selector);
    expect(block).toMatch(/address\(owner\) !== address\(arbiter\)/);
    expect(block).toContain("config.arbiter");
    expect(block).toContain("config.verifier");
    expect(block).toContain("arbiterKeyPq");
  });
});

describe("escrow v2.1 and the cutover script", () => {
  const text = pages.map((p) => [p, read(p)] as const);
  const escrowOf = (html: string) => /robinhoodchain\.blockscout\.com\/address\/(0x[0-9a-fA-F]{40})/.exec(html)![1]!;

  test("the escrow address appears only as the full literal that scripts/ops/cutover-site.sh swaps", () => {
    // the script replaces the literal string, so any other casing or an ellipsized form on the site would survive a cutover
    const escrow = escrowOf(read("index.html"));
    const prefix = escrow.slice(0, 6).toLowerCase();
    const suffix = escrow.slice(-4).toLowerCase();
    const files = [...pages, "assets/topics.json", "assets/site.js"];
    for (const file of files) {
      const content = read(file);
      const lower = content.toLowerCase();
      for (let at = lower.indexOf(prefix); at !== -1; at = lower.indexOf(prefix, at + 1)) {
        expect({ file, text: content.slice(at, at + 42) }).toEqual({ file, text: escrow });
      }
      expect({ file, ellipsized: lower.includes(`${prefix}…${suffix}`) || lower.includes(`${prefix}...${suffix}`) }).toEqual({ file, ellipsized: false });
    }
    expect(read("index.html")).toMatch(/Deployed at block \d+/);
  });

  test("the escrow, verify and docs overview pages name the same current escrow as the landing page", () => {
    const escrow = escrowOf(read("index.html"));
    for (const page of ["docs/escrow.html", "docs/verify.html", "docs/index.html"]) expect({ page, has: read(page).includes(escrow) }).toEqual({ page, has: true });
    expect(read("docs/verify.html")).toContain(`data-copy="${escrow}"`);
    expect(read("index.html")).toContain(`data-copy="${escrow}"`);
  });

  test("pages describe v2.1: no v2 typed data, expiry splits, owner is not the arbiter, still unaudited", () => {
    const escrow = read("docs/escrow.html");
    expect(escrow).toContain('version: "2.1"');
    expect(escrow).not.toMatch(/version: "2"/);
    expect(escrow).toContain("Release(bytes32 id, address payee, bytes32 receiptHash, uint256 validBefore)");
    expect(escrow).toContain("OwnerIsArbiter");
    expect(escrow).toContain("TIMEOUT_PAYEE_BPS");
    for (const [page, html] of text) {
      expect({ page, stale: /Release\(id, payee\)|Dispute\(id\)|Deliver\(id, receiptHash\)|Resolve\(id, toPayee\)|Attest\(id, receiptHash\)/.test(html) }).toEqual({ page, stale: false });
      // a dispute nobody ruled on is split 50/50, never "refunded in full"
      expect({ page, refund: /(timeout|expireDispute|does not rule|stays silent)[^.]{0,160}(refund(s|ed)? (to )?(the )?(requester|payer)|refunded to you)/i.test(html) }).toEqual({ page, refund: false });
      expect({ page, multisig: /multisig/i.test(html) && !/not a multisig|optional later|a multisig is an optional/i.test(html) }).toEqual({ page, multisig: false });
    }
    expect(read("index.html")).toMatch(/has not been audited/);
    expect(escrow).toMatch(/has not been audited/);
    expect(read("docs/index.html")).toMatch(/unaudited/);
    expect(read("docs/roadmap.html")).toMatch(/It has not been audited/);
  });

  test("the escrow page either still carries the previous-escrow marker the cutover script fills (once, after #versions) or already has the history paragraph", () => {
    const html = read("docs/escrow.html");
    const marker = "<!-- cutover:previous-escrow -->";
    if (html.includes(marker)) {
      expect(html.split(marker)).toHaveLength(2);
      expect(html.indexOf(marker)).toBeGreaterThan(html.indexOf('id="versions"'));
    } else {
      expect(html).toContain("<p>The previous escrow, ");
    }
  });
});
