/** Steam News API formatting, ported 1:1 from dragonwilds-news.sh. */

export type SteamNewsItem = {
  title?: string;
  url?: string;
  contents?: string;
  date?: number;
  tags?: string[];
};

export function newsUrl(appId: number, count: number, maxLength: number): string {
  return (
    "https://api.steampowered.com/ISteamNews/GetNewsForApp/v0002/" +
    `?appid=${appId}&count=${count}&maxlength=${maxLength}&format=json`
  );
}

/** Same heuristic as the script: an explicit phrase, or both words anywhere. */
export function mentionsServerRestart(body: string): boolean {
  return (
    /dedicated servers? will need to be restarted/i.test(body) ||
    (/dedicated servers?/i.test(body) && /restart/i.test(body))
  );
}

export function formatNews(payload: unknown): string {
  const items =
    ((payload as { appnews?: { newsitems?: SteamNewsItem[] } })?.appnews?.newsitems ?? []) as SteamNewsItem[];
  if (!items.length) return "No news items returned.";
  const out: string[] = [];
  for (const it of items) {
    const when = it.date ? new Date(it.date * 1000).toISOString().slice(0, 16) + "Z" : "?";
    const tags = (it.tags ?? []).join(", ") || "none";
    const body = (it.contents ?? "").replace(/\s+/g, " ").trim();
    out.push(
      "---",
      `TITLE: ${it.title ?? ""}`,
      `DATE: ${when}`,
      `TAGS: ${tags}`,
      `RESTART_SERVERS: ${mentionsServerRestart(body) ? "YES (mentioned in post)" : "not explicitly stated"}`,
      `URL: ${it.url ?? ""}`,
      "KEY POINTS / BODY:",
      body,
      "",
    );
  }
  return out.join("\n");
}
