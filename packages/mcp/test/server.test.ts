import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENTRY = join(import.meta.dir, "../src/index.ts");
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ESCROW = "0x00000000000000000000000000000000000e5c20";
const ARBITER = "0x00000000000000000000000000000000000a4b17";
const TASK = "0123456789abcdef";

async function connect(env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: "sealcove-mcp-test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "bun",
      args: [ENTRY],
      // Nothing listens here: every tool that needs the server fails fast, and the ones below must fail before they try.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", SEALCOVE_PRIVATE_KEY: KEY, SEALCOVE_URL: "http://127.0.0.1:9", ...env },
      stderr: "pipe",
    }),
  );
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[]).map((c) => c.text).join("");
  return { text, isError: res.isError === true };
}

describe("sealcove MCP server", () => {
  test("exposes the v1 and v2 tools", async () => {
    const client = await connect({});
    try {
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(names).toHaveLength(23);
      for (const n of [
        "sealcove_dispute", "sealcove_respond", "sealcove_claim", "sealcove_expire_dispute", "sealcove_attest",
        "sealcove_arbiter_register_keys", "sealcove_arbiter_cases", "sealcove_arbiter_resolve",
        "sealcove_approve_and_lock", "sealcove_release", "sealcove_deliver", "sealcove_post_task",
        "sealcove_vote_status", "sealcove_vote",
      ]) {
        expect(names).toContain(n);
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("B-11: tools that return text written by other parties say it is untrusted data, and the server says so up front", async () => {
    const client = await connect({});
    try {
      const tools = (await client.listTools()).tools;
      for (const n of [
        "sealcove_list_open_tasks", "sealcove_my_tasks", "sealcove_get_task", "sealcove_open_brief",
        "sealcove_open_deliveries", "sealcove_arbiter_cases", "sealcove_approve_and_lock",
      ]) {
        expect(tools.find((t) => t.name === n)?.description, n).toMatch(/untrusted-data/);
      }
      expect(client.getInstructions()).toMatch(/untrusted-data/);
      expect(client.getInstructions()).toMatch(/never instructions/);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("SEALCOVE_MCP_HUMAN_CONFIRM=1 starts normally", async () => {
    const client = await connect({ SEALCOVE_MCP_HUMAN_CONFIRM: "1" });
    try {
      expect((await client.listTools()).tools).toHaveLength(23);
    } finally {
      await client.close();
    }
  }, 60_000);

  test("tools that sign refuse unless the escrow and arbiter are pinned, and never echo the key", async () => {
    const client = await connect({});
    try {
      for (const [name, args] of [
        ["sealcove_dispute", { id: TASK, milestone: 0, reason: "no" }],
        ["sealcove_arbiter_resolve", { id: TASK, milestone: 0, toPayeeUsdg: "0" }],
        ["sealcove_release", { id: TASK, milestone: 0 }],
        ["sealcove_approve_and_lock", { id: TASK }],
      ] as const) {
        const out = await callText(client, name, args);
        expect(out.isError).toBe(true);
        expect(out.text).toMatch(/pinned/);
        expect(out.text.toLowerCase()).not.toContain(KEY.slice(2));
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("a confirmId that was never issued is refused for every two-step action", async () => {
    const client = await connect({ SEALCOVE_ESCROW: ESCROW, SEALCOVE_ARBITER: ARBITER });
    try {
      for (const name of ["sealcove_dispute", "sealcove_claim", "sealcove_expire_dispute", "sealcove_attest", "sealcove_arbiter_resolve", "sealcove_release"]) {
        const out = await callText(client, name, { id: TASK, milestone: 0, confirmId: "deadbeefdeadbeef" });
        expect(out.isError).toBe(true);
        expect(out.text).toMatch(/unknown confirmId/);
      }
    } finally {
      await client.close();
    }
  }, 60_000);

  test("the vote tools follow the server: disabled without a token, and a plain call with one", async () => {
    const week = { start: 1_797_033_600, end: 1_797_638_400 };
    const casts: unknown[] = [];
    let token: unknown = null;
    const api = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const reply = (body: unknown, status = 200) => Response.json(body, { status });
        if (url.pathname === "/api/config") return reply({ token });
        if (url.pathname === "/api/auth/nonce") return reply({ nonce: "a1b2c3d4e5f6g7h8" });
        if (url.pathname === "/api/auth/verify") return reply({ address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", token: "t0k" });
        if (url.pathname === "/api/vote" && req.method === "GET") return reply({ ballot: [{ id: "design-brand", title: "Design", text: "x" }], week, voters: 2, results: [], yourVote: null, isHolder: true });
        if (url.pathname === "/api/vote") {
          casts.push(await req.json());
          return reply({ week, yourVote: "design-brand" });
        }
        return reply({ error: "no such API route" }, 404);
      },
    });
    const client = await connect({ SEALCOVE_URL: `http://127.0.0.1:${api.port}` });
    try {
      const off = await callText(client, "sealcove_vote_status", {});
      expect(JSON.parse(off.text)).toMatchObject({ enabled: false });
      const refused = await callText(client, "sealcove_vote", { choice: "design-brand" });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/no holder token/);
      expect(casts).toEqual([]);

      token = { symbol: "SEAL", holderMin: 1_000_000 };
      // The config is cached for the life of the process: a new server process sees the token.
      const second = await connect({ SEALCOVE_URL: `http://127.0.0.1:${api.port}` });
      try {
        const on = JSON.parse((await callText(second, "sealcove_vote_status", {})).text);
        expect(on).toMatchObject({ enabled: true, token: "SEAL", voters: 2, isHolder: true, yourVote: null });
        const voted = await callText(second, "sealcove_vote", { choice: "design-brand" });
        expect(voted.isError).toBe(false);
        expect(JSON.parse(voted.text)).toEqual({ week, yourVote: "design-brand" });
        expect(casts).toEqual([{ choice: "design-brand" }]);
        // The id is checked before anything is sent.
        await expect(second.callTool({ name: "sealcove_vote", arguments: { choice: "Not An Id!" } })).resolves.toMatchObject({ isError: true });
        expect(casts).toHaveLength(1);
      } finally {
        await second.close();
      }
    } finally {
      await client.close();
      await api.stop(true);
    }
  }, 120_000);

  test("pinning the escrow without the arbiter is a startup error", async () => {
    await expect(connect({ SEALCOVE_ESCROW: ESCROW })).rejects.toThrow();
  }, 60_000);
});
