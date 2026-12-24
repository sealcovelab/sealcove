/** `GET /feed.xml`: open tasks and payouts as an Atom feed, for readers and bots. Only what anyone can already see. */
import type { Stats } from "@sealcove/core";
import type { Deps } from "./model.ts";
import { listTasks } from "./tasks.ts";
import { isTeamTest } from "./team.ts";

const CACHE_SECONDS = 60;
const MAX_ENTRIES = 30;

/** XML 1.0 text: markup characters escaped, characters XML cannot carry at all dropped. */
const xml = (s: string): string =>
  s
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();

interface Entry {
  id: string;
  title: string;
  link: string;
  at: number;
  category: string;
}

export function createFeed(d: Deps, stats: () => Stats): () => Promise<string> {
  let cached: { at: number; body: string } | null = null;
  const base = d.config.publicUrl;

  async function entries(): Promise<Entry[]> {
    // As an anonymous visitor: tasks still in the holders' first-look window are not listed.
    const { tasks } = await listTasks(d, null, new URL(`${base}/api/tasks?view=open&limit=${MAX_ENTRIES}`));
    const open = tasks.map((t): Entry => {
      const team = isTeamTest(d.config.teamTestWallets, t.requester, null) ? "[team test] " : "";
      return { id: `task:${t.id}`, title: `${team}Open task, ${t.bountyUsdg} USDG: ${t.summary}`, link: `${base}/app/#/task/${t.id}`, at: t.createdAt, category: t.category };
    });
    const paid = stats().recentPayouts.map(
      (p): Entry => ({ id: `payout:${p.taskId}:${p.milestone}`, title: `${p.teamTest ? "[team test] " : ""}Paid ${p.usdg} USDG: ${p.summary}`, link: `${base}/app/#/proof/${p.taskId}`, at: p.at, category: p.category }),
    );
    return [...open, ...paid].sort((a, b) => b.at - a.at).slice(0, MAX_ENTRIES);
  }

  return async () => {
    if (cached && d.now() - cached.at < CACHE_SECONDS) return cached.body;
    const list = await entries();
    const items = list.map(
      (e) =>
        `<entry><id>tag:sealcove.xyz,2026:${xml(e.id)}</id><title>${xml(e.title)}</title><link href="${xml(e.link)}"/><updated>${iso(e.at)}</updated><category term="${xml(e.category)}"/></entry>`,
    );
    const body = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<id>${xml(`${base}/feed.xml`)}</id>
<title>SeaLCove: open tasks and payouts</title>
<link rel="self" href="${xml(`${base}/feed.xml`)}"/>
<link href="${xml(base)}"/>
<author><name>SeaLCove</name></author>
<updated>${iso(list[0]?.at ?? 0)}</updated>
${items.join("\n")}
</feed>
`;
    cached = { at: d.now(), body };
    return body;
  };
}
