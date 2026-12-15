import { escapeHtml } from "./dom.ts";

/**
 * Small, safe markdown renderer. Every input character is HTML-escaped FIRST; only the tags produced below are ever
 * emitted. Links are limited to http(s)/mailto and open in a new tab without referrer.
 * Supports: headings, paragraphs, line breaks, fenced code, inline code, bold, italic, strike, links, autolinks,
 * ordered/unordered/task lists, blockquotes, horizontal rules.
 */
export function renderMarkdown(src: string): string {
  return blocks(src.replace(/[\u0001\u0002]/g, "").replace(/\r\n?/g, "\n").split("\n"));
}

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;

function blocks(lines: string[]): string {
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) code.push(lines[i++]!);
      i++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const hd = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (hd) {
      flush();
      const lvl = Math.min(6, hd[1]!.length + 2);
      out.push(`<h${lvl}>${inline(hd[2]!)}</h${lvl}>`);
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      flush();
      const q: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s{0,3}>\s?/, ""));
      out.push(`<blockquote>${blocks(q)}</blockquote>`);
      continue;
    }
    const li = LIST_RE.exec(line);
    if (li) {
      flush();
      const ordered = /\d/.test(li[2]!);
      const items: string[] = [];
      while (i < lines.length) {
        const m = LIST_RE.exec(lines[i]!);
        if (m && /\d/.test(m[2]!) === ordered) {
          items.push(m[3]!);
          i++;
        } else if (items.length && /^\s{2,}\S/.test(lines[i]!)) {
          items[items.length - 1] += `\n${lines[i++]!.trim()}`;
        } else break;
      }
      const tag = ordered ? "ol" : "ul";
      const body = items
        .map((t) => {
          const task = /^\[([ xX])\]\s+(.*)$/s.exec(t);
          if (task) return `<li class="task"><span class="tick">${task[1] === " " ? "☐" : "☑"}</span> ${inlineLines(task[2]!)}</li>`;
          return `<li>${inlineLines(t)}</li>`;
        })
        .join("");
      out.push(`<${tag}>${body}</${tag}>`);
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out.join("\n");
}

const inlineLines = (s: string): string => s.split("\n").map(inline).join("<br>");

const SAFE_URL = /^(https?:\/\/|mailto:)/i;

function inline(raw: string): string {
  const slots: string[] = [];
  const slot = (html: string) => `\u0001${slots.push(html) - 1}\u0002`;
  let t = escapeHtml(raw);
  t = t.replace(/`([^`]+)`/g, (_, c: string) => slot(`<code>${c}</code>`));
  t = t.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (_, text: string, url: string) =>
    SAFE_URL.test(url) ? slot(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${emphasis(text)}</a>`) : emphasis(text),
  );
  t = t.replace(/\bhttps?:\/\/[^\s\u0001]+/g, (m: string) => {
    const url = m.replace(/[.,;:!?)\]]+$/, "");
    return slot(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`) + m.slice(url.length);
  });
  t = emphasis(t);
  // Slots may nest (code inside link text): restore until none are left.
  for (let pass = 0; pass < 4 && t.includes("\u0001"); pass++) t = t.replace(/\u0001(\d+)\u0002/g, (_, n: string) => slots[Number(n)] ?? "");
  return t;
}

function emphasis(t: string): string {
  return t
    .replace(/\*\*(?=\S)(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)(.+?)__/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)(.+?)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_\n]+?)_(?!\w)/g, "$1<em>$2</em>");
}
