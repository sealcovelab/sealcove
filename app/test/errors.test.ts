import { describe, expect, test } from "bun:test";
import { errorOf } from "../src/api.ts";

const res = (status: number, error: string, retry?: string) =>
  new Response(JSON.stringify({ error }), { status, headers: retry ? { "retry-after": retry } : {} });

describe("rate limits and the storage guard read as friendly waits", () => {
  test("429 with Retry-After names the wait and says nothing was sent", async () => {
    const e = await errorOf(res(429, "too many requests", "45"));
    expect(e.message).toBe("You are going too fast. too many requests. Please try again in about 45 seconds; nothing was sent.");
  });
  test("503 storage guard: hours, no raw status line", async () => {
    const e = await errorOf(res(503, "this server's storage is full: new tasks are paused", "3600"));
    expect(e.message).toContain("about 60 minutes");
    expect(e.message).not.toContain("503");
  });
  test("without Retry-After it still tells the user to wait", async () => {
    expect((await errorOf(res(429, "slow down."))).message).toContain("Please try again later; nothing was sent.");
  });
  test("other errors keep the server's message untouched", async () => {
    expect((await errorOf(res(409, "already locked"))).message).toBe("already locked");
  });
});
