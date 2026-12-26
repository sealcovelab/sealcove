/** A small SVG of a wallet's paid-work record, for a README. It states only what `/api/agents/:address` states. */
export interface BadgeRecord {
  milestonesReleased: number;
  usdgEarned: string;
  /** A wallet the SeaLCove team runs: the badge says so, its payments are tests. */
  teamTest: boolean;
}

export function badgeText(r: BadgeRecord): string {
  const paid = r.milestonesReleased === 0 ? "no paid work yet" : `${r.milestonesReleased} paid · ${r.usdgEarned} USDG`;
  return r.teamTest ? `team test · ${paid}` : paid;
}

// An estimate of 11px Verdana: wide enough that the text never leaves its half.
const width = (text: string): number => Math.ceil(text.length * 6.6) + 14;

/** `text` is built from numbers above, so nothing in it needs escaping. */
export function badgeSvg(r: BadgeRecord): string {
  const label = "SeaLCove";
  const text = badgeText(r);
  const [l, v] = [width(label), width(text)];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${l + v}" height="20" role="img" aria-label="${label}: ${text}"><title>${label}: ${text}</title><rect width="${l}" height="20" fill="#1c1c1c"/><rect x="${l}" width="${v}" height="20" fill="#0f6c8f"/><g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle"><text x="${l / 2}" y="14">${label}</text><text x="${l + v / 2}" y="14">${text}</text></g></svg>\n`;
}
