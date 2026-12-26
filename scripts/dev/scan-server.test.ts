// The scan service's own checks (scanner/scan_server.py), with a stand-in for Slither. Needs python3.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const home = mkdtempSync(join(tmpdir(), "scan-"));
const socket = join(home, "scan.sock");
mkdirSync(join(home, "solc"));
writeFileSync(join(home, "solc", "0.8.28"), "#!/bin/sh\n");
chmodSync(join(home, "solc", "0.8.28"), 0o755);
// Writes a report that names the files it can see; sleeps when the source asks it to.
writeFileSync(
  join(home, "slither"),
  `#!/usr/bin/env python3
import json, os, sys, time
out = sys.argv[sys.argv.index("--json") + 1]
seen = sorted(os.path.relpath(os.path.join(d, f)) for d, _, fs in os.walk(".") for f in fs)
if any("SLEEP" in open(f).read() for f in seen): time.sleep(30)
detectors = [{"check": "note", "impact": "Informational"}, {"check": "low", "impact": "Low", "confidence": "High", "description": ",".join(seen)},
             {"check": "bad", "impact": "High", "confidence": "Medium", "description": "x" * 2000}]
json.dump({"success": True, "results": {"detectors": detectors}}, open(out, "w"))
`,
);
chmodSync(join(home, "slither"), 0o755);

const server = Bun.spawn(["python3", resolve(import.meta.dir, "..", "..", "scanner", "scan_server.py")], {
  env: { PATH: process.env.PATH!, SCAN_HOME: home, SCAN_SOCKET: socket, SCAN_SLITHER: join(home, "slither"), SCAN_TIMEOUT_SECONDS: "3" },
  stdout: "pipe",
  stderr: "ignore",
});
await server.stdout.getReader().read(); // it prints once the socket accepts
afterAll(() => {
  server.kill();
  rmSync(home, { recursive: true, force: true });
});

async function scan(body: Record<string, unknown>) {
  const res = await fetch("http://scan/scan", { unix: socket, method: "POST", body: JSON.stringify({ compiler: "0.8.28", sources: { "src/A.sol": "contract A {}" }, ...body }) });
  return { status: res.status, ...((await res.json()) as { error?: string; counts?: Record<string, number>; findings?: { check: string; description: string }[] }) };
}

describe("scan_server.py", () => {
  test("lays the sources out, orders findings by impact and cuts long ones", async () => {
    const r = await scan({ sources: { "src/A.sol": "contract A {}", "lib/b/B.sol": "contract B {}" } });
    expect(r.status).toBe(200);
    expect(r.counts).toEqual({ High: 1, Medium: 0, Low: 1, Informational: 1 });
    expect(r.findings!.map((f) => [f.check, f.description.length > 700])).toEqual([["bad", false], ["low", false]]);
    expect(r.findings![1]!.description).toBe("lib/b/B.sol,src/A.sol");
  });

  test("refuses paths that leave the work directory, unknown compilers and junk", async () => {
    for (const name of ["../escape.sol", "/etc/passwd", "a/../../b.sol", "a\\b.sol"]) {
      expect((await scan({ sources: { [name]: "x" } })).status, name).toBe(422);
    }
    expect((await scan({ compiler: "0.8.99" })).error).toContain("not installed");
    expect((await scan({ compiler: "../../bin/sh" })).status).toBe(422);
    expect((await scan({ sources: {} })).status).toBe(422);
    expect((await scan({ sources: { "a.sol": "x".repeat(2_000_001) } })).status).toBe(422);
  });

  test("gives up on a scan that runs too long, and serves the next one", async () => {
    expect((await scan({ sources: { "a.sol": "SLEEP" } })).error).toBe("the scan took too long");
    expect((await scan({})).status).toBe(200);
  });
});
