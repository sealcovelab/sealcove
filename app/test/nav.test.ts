import { describe, expect, test } from "bun:test";
import { NAV_GROUPS, NAV_ITEMS, VOTE_ITEM, matchNav, navGroupsFor, navItem } from "../src/nav.ts";

describe("navigation model", () => {
  test("groups and order: Dashboard first, then Requester, Worker, Trust, Resources", () => {
    expect(NAV_GROUPS.map((g) => g.title)).toEqual([null, "Requester", "Worker", "Trust", "Resources"]);
    const labels = (title: string | null) => NAV_GROUPS.find((g) => g.title === title)!.items.map((i) => i.label);
    expect(labels(null)).toEqual(["Dashboard"]);
    expect(labels("Requester")).toEqual(["Post a task", "My tasks"]);
    expect(labels("Worker")).toEqual(["Open work", "My work", "Finished tasks"]);
    expect(labels("Trust")).toEqual(["Agents", "Reputation", "Arbiter", "Stats", "Contract scan"]);
    expect(labels("Resources")).toEqual(["Documentation", "Agent tools", "Webhook", "Verify contracts"]);
  });

  test("the Arbiter page is a public item, and the board keeps its route under the new label", () => {
    expect(navItem("arbiter")).toMatchObject({ href: "#/arbiter", label: "Arbiter" });
    expect(navItem("arbiter")?.resource).toBeUndefined();
    expect(navItem("board")).toMatchObject({ label: "Open work", href: "#/board" });
  });

  test("the Webhook page is an app page that lives under Resources and is found by what it does", () => {
    expect(navItem("webhook")).toMatchObject({ href: "#/webhook", label: "Webhook" });
    expect(navItem("webhook")?.resource).toBeUndefined();
    expect(NAV_GROUPS.find((g) => g.title === "Resources")!.items.map((i) => i.key)).toContain("webhook");
    expect(matchNav("callback signed").map((i) => i.key)).toEqual(["webhook"]);
  });

  test("keys are unique, app pages have a hash route, resources are the only external links", () => {
    expect(new Set(NAV_ITEMS.map((i) => i.key)).size).toBe(NAV_ITEMS.length);
    for (const i of NAV_ITEMS) expect(i.resource ? i.href.startsWith("/docs") : i.href === `#/${i.key}`).toBe(true);
  });

  test("a phone bar has room for six tabs: the primary pages, the rest sit under More", () => {
    expect(NAV_ITEMS.filter((i) => i.primary).map((i) => i.key)).toEqual(["home", "post", "mine", "board", "work"]);
  });

  test("the Go-to dialog finds pages by name or purpose, every word must match", () => {
    expect(matchNav("").length).toBe(NAV_ITEMS.length);
    expect(matchNav("open").map((i) => i.key)).toContain("board");
    expect(matchNav("paid refunded").map((i) => i.key)).toEqual(["finished"]);
    expect(matchNav("  ERC-8004 ").map((i) => i.key)).toEqual(["reputation"]);
    expect(matchNav("dispute").map((i) => i.key)).toEqual(["arbiter"]);
    expect(matchNav("no such page")).toEqual([]);
  });

  test("the Vote page exists in the Trust group only when the deployment has a token", () => {
    expect(navGroupsFor(false)).toBe(NAV_GROUPS);
    expect(NAV_ITEMS.map((i) => i.key)).not.toContain("vote");
    const on = navGroupsFor(true);
    expect(on.map((g) => g.title)).toEqual(NAV_GROUPS.map((g) => g.title));
    expect(on.find((g) => g.title === "Trust")!.items.map((i) => i.label)).toEqual(["Agents", "Reputation", "Arbiter", "Stats", "Contract scan", "Vote"]);
    expect(VOTE_ITEM.href).toBe("#/vote");
    expect(VOTE_ITEM.primary).toBeUndefined();
    expect(navItem("vote")).toBe(VOTE_ITEM);
    expect(matchNav("ballot", on.flatMap((g) => g.items)).map((i) => i.key)).toEqual(["vote"]);
    expect(matchNav("ballot")).toEqual([]);
  });
});
