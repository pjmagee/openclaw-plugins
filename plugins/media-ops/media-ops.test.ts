import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawPluginApi, OpenClawToolDefinition } from "openclaw/plugin-sdk/plugin-entry";
import register from "./index.ts";
import { formatMatches, matchByTitle, removePaths } from "./arr.ts";
import { chooseLookup, resolveProfile, resolveRoot, summarizeQueue } from "./arr-library.ts";
import { summarizeTorrents } from "./qbit.ts";
import { ConfirmGate, PREVIEW_TTL_MS } from "./confirm.ts";
import { isProblem, summarizeHealth } from "./nzbget.ts";
import { summarizeSearch } from "./plex.ts";
import { resolveSecret } from "./secrets.ts";
import { normalizeToolPath, redactSecretFields, scrub } from "./util.ts";

const SONARR_KEY = "sonarr-key-0123456789";

// ------------------------------------------------------------------ fixtures

type Factory = (ctx: Record<string, unknown>) => OpenClawToolDefinition;

function load(config: unknown, live?: unknown, system?: unknown) {
  const tools = new Map<string, OpenClawToolDefinition | Factory>();
  const api: OpenClawPluginApi = {
    pluginConfig: config,
    runtime:
      live === undefined && system === undefined
        ? undefined
        : { config: live === undefined ? undefined : { current: () => live }, system },
    registerTool(tool, opts) {
      if (typeof tool === "function") tools.set(opts!.names![0], tool as unknown as Factory);
      else tools.set(tool.name, tool);
    },
    registerRealtimeVoiceProvider() {},
    on() {},
  };
  register(api);
  const tool = (name: string, ctx: Record<string, unknown> = {}) => {
    const t = tools.get(name)!;
    return typeof t === "function" ? t(ctx) : t;
  };
  const call = async (name: string, params: Record<string, unknown>, ctx?: Record<string, unknown>) =>
    (await tool(name, ctx).execute("call", params)).content[0].text;
  return { tools, call };
}

type Route = (url: URL, init: RequestInit) => { status: number; body?: unknown } | undefined;

function stubFetch(route: Route) {
  const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ method: init.method ?? "GET", url: input, headers: (init.headers ?? {}) as Record<string, string> });
    const r = route(url, init) ?? { status: 404, body: { message: "not found" } };
    const text = r.body === undefined ? "" : typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(text, { status: r.status });
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

// ------------------------------------------------------------------ manifest

describe("manifest", () => {
  it("declares every tool it registers and every secret path it resolves", async () => {
    const manifest = JSON.parse(readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"));
    const { tools } = load({});
    expect([...tools.keys()].sort()).toEqual([...manifest.contracts.tools].sort());
    const paths = manifest.configContracts.secretInputs.paths.map((p: any) => p.path).sort();
    expect(paths).toEqual(["nzbget.password", "plex.token", "radarr.apiKey", "sonarr.apiKey"]);
    for (const p of manifest.configContracts.secretInputs.paths) expect(p.ownerKind).toBe("capability");
  });
});

// ------------------------------------------------------------------ secrets

describe("resolveSecret", () => {
  const api = (pluginConfig: unknown, live?: unknown) =>
    ({ pluginConfig, runtime: live === undefined ? undefined : { config: { current: () => live } } }) as OpenClawPluginApi;

  it("accepts a plain string", async () => {
    expect(await resolveSecret(api({ plex: { token: " abc " } }), "plex.token")).toEqual({ ok: true, value: "abc" });
  });

  it("prefers the gateway's resolved runtime config over the authored SecretRef", async () => {
    const ref = { source: "exec", provider: "onepassword", id: "v/i/f" };
    const live = { plugins: { entries: { "media-ops": { config: { plex: { token: "resolved" } } } } } };
    expect(await resolveSecret(api({ plex: { token: ref } }, live), "plex.token")).toEqual({ ok: true, value: "resolved" });
  });

  it("reports an unresolved SecretRef without echoing it", async () => {
    const ref = { source: "exec", provider: "onepassword", id: "vault/item/field" };
    const r = await resolveSecret(api({ plex: { token: ref } }), "plex.token");
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("vault/item/field");
    expect(JSON.stringify(r)).toContain("not resolved");
  });

  it("reports a missing secret", async () => {
    const r = await resolveSecret(api({}), "nzbget.password");
    expect(r).toEqual({ ok: false, error: "plugins.entries.media-ops.config.nzbget.password is not set." });
  });
});

describe("redaction", () => {
  it("masks credential fields, including *arr settings arrays", () => {
    const out = redactSecretFields({
      apiKey: "k",
      password: "p",
      passwordConfirmation: "p",
      title: "ok",
      fields: [
        { name: "apiKey", value: "indexer-key" },
        { name: "baseUrl", value: "http://x" },
      ],
    }) as any;
    expect(out.apiKey).toBe("[redacted]");
    expect(out.password).toBe("[redacted]");
    expect(out.passwordConfirmation).toBe("[redacted]");
    expect(out.title).toBe("ok");
    expect(out.fields[0].value).toBe("[redacted]");
    expect(out.fields[1].value).toBe("http://x");
  });

  it("scrubs literal secret values from any text", () => {
    expect(scrub(`url?key=${SONARR_KEY}&x=1`, [SONARR_KEY])).toBe("url?key=[redacted]&x=1");
  });
});

// ------------------------------------------------------------------ confirm gate

describe("ConfirmGate", () => {
  it("refuses a confirm in the same run as the preview, accepts a later run once", () => {
    const g = new ConfirmGate();
    const a = { sessionKey: "s", runId: "r1" };
    expect(g.checkConfirm(a, "x")).toMatch(/no matching preview/);
    expect(g.recordPreview(a, "x")).toBe(true);
    expect(g.checkConfirm(a, "x")).toMatch(/same turn/);
    const b = { sessionKey: "s", runId: "r2" };
    expect(g.checkConfirm(b, "x")).toBeNull();
    g.consume(b, "x");
    expect(g.checkConfirm(b, "x")).toMatch(/no matching preview/);
  });

  it("is scoped to the session and the action", () => {
    const g = new ConfirmGate();
    g.recordPreview({ sessionKey: "s1", runId: "r1" }, "x");
    expect(g.checkConfirm({ sessionKey: "s2", runId: "r2" }, "x")).not.toBeNull();
    expect(g.checkConfirm({ sessionKey: "s1", runId: "r2" }, "y")).not.toBeNull();
  });

  it("expires previews and fails closed without a run id", () => {
    let t = 0;
    const g = new ConfirmGate(() => t);
    g.recordPreview({ sessionKey: "s", runId: "r1" }, "x");
    t = PREVIEW_TTL_MS + 1;
    expect(g.checkConfirm({ sessionKey: "s", runId: "r2" }, "x")).toMatch(/no matching preview/);
    expect(g.recordPreview({ sessionKey: "s" }, "x")).toBe(false);
    expect(g.checkConfirm({ sessionKey: "s" }, "x")).toMatch(/no session or run id/);
  });
});

// ------------------------------------------------------------------ arr

describe("arr-find matching", () => {
  const items = [
    { id: 1, title: "Dune", year: 2021, alternateTitles: [{ title: "Dune: Part One" }] },
    { id: 2, title: "Dune", year: 1984 },
    { id: 3, title: "The Matrix", year: 1999 },
  ];

  it("matches titles and alternate titles, sorted by year", () => {
    expect(matchByTitle(items, "dune").map((i) => i.id)).toEqual([2, 1]);
    expect(matchByTitle(items, "part one").map((i) => i.id)).toEqual([1]);
  });

  it("treats a trailing year as a filter", () => {
    expect(matchByTitle(items, "Dune 2021").map((i) => i.id)).toEqual([1]);
  });

  it("prints the script's row format and caps at 15", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, title: `T${i}`, year: 2000, hasFile: true }));
    const out = formatMatches("radarr", many);
    expect(out.split("\n")[0]).toBe("MATCHES 15 of 20 radarr");
    expect(out).toContain("narrow the title");
    expect(out).toContain('- id=1 year=2000 title="T0" monitored=undefined files=yes size=unknown externalId=? path=undefined');
  });

  it("builds the delete URLs the scripts used", () => {
    expect(removePaths("radarr", { id: 5, deleteFiles: false, exclude: false }).del).toBe(
      "/api/v3/movie/5?deleteFiles=false&addImportExclusion=false",
    );
    expect(removePaths("sonarr", { id: 7, deleteFiles: true, exclude: true }).del).toBe(
      "/api/v3/series/7?deleteFiles=true&addImportListExclusion=true",
    );
  });
});

describe("media_arr_remove", () => {
  const cfg = { sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY } };

  function sonarrWithSeries() {
    let present = true;
    const calls = stubFetch((url, init) => {
      if (url.pathname === "/api/v3/series/42" && (init.method ?? "GET") === "GET") {
        return present
          ? { status: 200, body: { id: 42, title: "The Expanse", year: 2015, path: "/tv/The Expanse", statistics: { episodeFileCount: 62, episodeCount: 62, sizeOnDisk: 2147483648 } } }
          : { status: 404 };
      }
      if (url.pathname === "/api/v3/series/42" && init.method === "DELETE") {
        present = false;
        return { status: 200, body: {} };
      }
      return undefined;
    });
    return calls;
  }

  it("previews without deleting, refuses same-turn confirm, deletes in a later turn", async () => {
    const calls = sonarrWithSeries();
    const { call } = load(cfg);
    const turn1 = { sessionKey: "agent:media:discord", runId: "run-1" };
    const turn2 = { sessionKey: "agent:media:discord", runId: "run-2" };

    const preview = await call("media_arr_remove", { app: "sonarr", id: 42 }, turn1);
    expect(preview).toContain('PREVIEW sonarr id=42 year=2015 title="The Expanse" files=62/62 episode files size=2147483648 (2.00 GiB)');
    expect(preview).toContain("NOT DELETED");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    const same = await call("media_arr_remove", { app: "sonarr", id: 42, confirm: true }, turn1);
    expect(same).toMatch(/refused: the preview was made in this same turn/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    const done = await call("media_arr_remove", { app: "sonarr", id: 42, confirm: true, deleteFiles: true }, turn2);
    expect(done).toContain("HTTP 200 DELETE /api/v3/series/42?deleteFiles=true&addImportListExclusion=false");
    expect(done).toContain("DELETED");
    expect(done).toContain("verify GET HTTP 404 /api/v3/series/42");

    const again = await call("media_arr_remove", { app: "sonarr", id: 42, confirm: true }, { ...turn2, runId: "run-3" });
    expect(again).toMatch(/refused: no matching preview/);
  });

  it("refuses a confirm with no preview at all", async () => {
    const calls = sonarrWithSeries();
    const { call } = load(cfg);
    const out = await call("media_arr_remove", { app: "sonarr", id: 42, confirm: true }, { sessionKey: "s", runId: "r" });
    expect(out).toMatch(/NOT DELETED — refused/);
    expect(calls.length).toBe(0);
  });
});

describe("media_arr_api", () => {
  const cfg = { sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY } };

  it("sends the key as a header and redacts credentials in the response", async () => {
    const calls = stubFetch((url) =>
      url.pathname === "/api/v3/config/host"
        ? { status: 200, body: { apiKey: SONARR_KEY, username: "u", password: "p", port: 8989, note: `echo ${SONARR_KEY}` } }
        : undefined,
    );
    const { call } = load(cfg);
    const out = await call("media_arr_api", { app: "sonarr", method: "GET", path: "/api/v3/config/host" });
    expect(calls[0].headers["X-Api-Key"]).toBe(SONARR_KEY);
    expect(calls[0].url).not.toContain(SONARR_KEY);
    expect(out.startsWith("HTTP 200 GET sonarr /api/v3/config/host")).toBe(true);
    expect(out).not.toContain(SONARR_KEY);
    expect(out).toContain('"port": 8989');
  });

  it("will not delete library items", async () => {
    const calls = stubFetch(() => ({ status: 200 }));
    const { call } = load(cfg);
    const out = await call("media_arr_api", { app: "sonarr", method: "DELETE", path: "/api/v3/series/1" }, { sessionKey: "s", runId: "r" });
    expect(out).toMatch(/use media_arr_remove/);
    expect(calls.length).toBe(0);
  });

  it("gates queue deletes behind a later-turn confirm", async () => {
    const calls = stubFetch((url, init) => (init.method === "DELETE" && url.pathname === "/api/v3/queue/9" ? { status: 200 } : undefined));
    const { call } = load(cfg);
    const p = "/api/v3/queue/9?removeFromClient=true&blocklist=true";
    expect(await call("media_arr_api", { app: "sonarr", method: "DELETE", path: p }, { sessionKey: "s", runId: "r1" })).toContain("NOT SENT");
    expect(await call("media_arr_api", { app: "sonarr", method: "DELETE", path: p, confirm: true }, { sessionKey: "s", runId: "r1" })).toMatch(/refused/);
    expect(calls.length).toBe(0);
    const out = await call("media_arr_api", { app: "sonarr", method: "DELETE", path: p, confirm: true }, { sessionKey: "s", runId: "r2" });
    expect(out).toContain(`HTTP 200 DELETE sonarr ${p}`);
    expect(calls.length).toBe(1);
  });

  it("rejects paths outside /api/ and explains a missing key", async () => {
    const { call } = load({});
    expect(await call("media_arr_api", { app: "radarr", method: "GET", path: "http://evil/" })).toMatch(/path must start with \/api\//);
    expect(await call("media_arr_api", { app: "radarr", method: "GET", path: "/api/v3/system/status" })).toBe(
      "error: plugins.entries.media-ops.config.radarr.apiKey is not set.",
    );
  });

  it("accepts lookup terms with spaces and encodes them on the request", async () => {
    const calls = stubFetch((url) =>
      url.pathname === "/api/v3/series/lookup" ? { status: 200, body: [{ title: "Harry Potter", year: 2026 }] } : undefined,
    );
    const { call } = load(cfg);
    const out = await call("media_arr_api", {
      app: "sonarr",
      method: "GET",
      path: "/api/v3/series/lookup?term=Harry Potter",
    });
    expect(out.startsWith("HTTP 200 GET sonarr /api/v3/series/lookup?term=Harry%20Potter")).toBe(true);
    expect(calls[0].url).toBe("http://sonarr:8989/api/v3/series/lookup?term=Harry%20Potter");
  });

  it("still rejects whitespace in the path before the query string", async () => {
    const calls = stubFetch(() => ({ status: 200 }));
    const { call } = load(cfg);
    expect(await call("media_arr_api", { app: "sonarr", method: "GET", path: "/api/v3/series lookup" })).toMatch(
      /path must start with \/api\//,
    );
    expect(calls.length).toBe(0);
  });
});

describe("normalizeToolPath", () => {
  const arr = { prefix: "/api/", error: "error: path must start with /api/" };

  it("leaves an already-encoded lookup alone", () => {
    expect(normalizeToolPath("/api/v3/series/lookup?term=Harry%20Potter", arr)).toEqual({
      ok: true,
      path: "/api/v3/series/lookup?term=Harry%20Potter",
    });
  });

  it("rejects traversal and protocol-relative plex paths", () => {
    expect(normalizeToolPath("/api/../secret", arr).ok).toBe(false);
    expect(
      normalizeToolPath("//evil/identity", {
        prefix: "/",
        rejectDoubleSlash: true,
        error: "error: path must start with /",
      }).ok,
    ).toBe(false);
  });
});

// ------------------------------------------------------------------ plex

describe("plex", () => {
  it("keeps only library items, filters by type, ranks movies first", () => {
    const raw = {
      MediaContainer: {
        Hub: [
          { Metadata: [{ type: "show", title: "Dune: Prophecy", librarySectionTitle: "TV Programmes", librarySectionID: 2, ratingKey: "7" }] },
          { Metadata: [{ type: "movie", title: "Dune", year: 2021, librarySectionTitle: "Films", librarySectionID: 1, ratingKey: "5", Media: [{ videoResolution: "4k", Part: [{ file: "/movies/Dune.mkv" }] }] }] },
          { Metadata: [{ type: "person", title: "Denis Villeneuve" }] },
        ],
      },
    };
    const all = summarizeSearch(raw, "Dune", "");
    expect(all.count).toBe(2);
    expect(all.matches[0]).toMatchObject({ type: "movie", library: "Films", videoResolution: "4k", file: "/movies/Dune.mkv" });
    expect(all.message).toBe('Yes — 2 match(es) on Plex for "Dune".');
    const shows = summarizeSearch(raw, "Dune", "show");
    expect(shows.count).toBe(1);
    expect(summarizeSearch({}, "Nope", "").message).toBe('No library matches on Plex for "Nope".');
  });

  it("media_plex_get is GET-only and keeps the token out of the URL", async () => {
    const calls = stubFetch((url) => (url.pathname === "/identity" ? { status: 200, body: { MediaContainer: { machineIdentifier: "m" } } } : undefined));
    const { call } = load({ plex: { url: "http://plex:32400", token: "plex-token-xyz" } });
    const out = await call("media_plex_get", { path: "/identity" });
    expect(out.startsWith("HTTP 200 GET plex /identity")).toBe(true);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].url).toBe("http://plex:32400/identity");
    expect(calls[0].headers["X-Plex-Token"]).toBe("plex-token-xyz");
  });

  it("accepts plex query titles with spaces", async () => {
    const calls = stubFetch((url) =>
      url.pathname === "/library/sections/1/all" ? { status: 200, body: { MediaContainer: { size: 0 } } } : undefined,
    );
    const { call } = load({ plex: { url: "http://plex:32400", token: "plex-token-xyz" } });
    const out = await call("media_plex_get", { path: "/library/sections/1/all?title=Harry Potter" });
    expect(out.startsWith("HTTP 200 GET plex /library/sections/1/all?title=Harry%20Potter")).toBe(true);
    expect(calls[0].url).toBe("http://plex:32400/library/sections/1/all?title=Harry%20Potter");
  });
});

// ------------------------------------------------------------------ nzbget

describe("nzbget", () => {
  it("classifies problem history items like nzbget-health.sh", () => {
    expect(isProblem({ Status: "DELETED/MANUAL", FailedArticles: 9 })).toBe(false);
    expect(isProblem({ Status: "FAILURE/HEALTH" })).toBe(true);
    expect(isProblem({ Status: "SUCCESS/ALL", Health: 900, CriticalHealth: 950 })).toBe(true);
    expect(isProblem({ Status: "SUCCESS/ALL", FailedArticles: 3 })).toBe(false);
    expect(isProblem({ Status: "COPY", UnpackStatus: "FAILURE" })).toBe(true);
    expect(isProblem({ Status: "SUCCESS/UNPACK" })).toBe(false);
  });

  it("summarises status, queue, problems and log lines", () => {
    const out = summarizeHealth(
      { DownloadRate: 2 * 1024 * 1024, DownloadPaused: false },
      [{ NZBID: 1, NZBName: "a", Health: 1000, CriticalHealth: 900 }],
      [
        { NZBID: 2, NZBName: "b", Status: "FAILURE/PAR" },
        { NZBID: 3, NZBName: "c", Status: "SUCCESS/ALL" },
      ],
      [
        { Kind: "INFO", Text: "Collection b: article 4 missing, failed" },
        { Kind: "INFO", Text: "nothing to see" },
        { Kind: "ERROR", Text: "boom" },
      ],
      40,
    );
    expect(out.ok).toBe(false);
    expect(out.server.downloadRateMBps).toBe(2);
    expect(out.server.problemCount).toBe(1);
    expect(out.problems[0]).toMatchObject({ id: 2, name: "b" });
    expect(out.recentWarningsOrErrors.map((l) => l.text)).toEqual(["Collection b: article 4 missing, failed", "boom"]);
  });

  it("media_nzbget_edit previews, refuses same turn, sends editqueue in a later turn", async () => {
    const sent: unknown[] = [];
    const calls = stubFetch((_url, init) => {
      const req = JSON.parse(String(init.body));
      if (req.method === "listgroups") return { status: 200, body: { result: [{ NZBID: 11, NZBName: "Show.S01E01", Status: "DOWNLOADING", Health: 800, CriticalHealth: 900 }] } };
      if (req.method === "editqueue") {
        sent.push(req.params);
        return { status: 200, body: { result: true } };
      }
      return undefined;
    });
    const { call } = load({ nzbget: { url: "http://nzb:6789", password: "nzb-pass-123" } });
    const preview = await call("media_nzbget_edit", { command: "GroupDelete", ids: [11] }, { sessionKey: "s", runId: "r1" });
    expect(preview).toContain('- id=11 name="Show.S01E01" status=DOWNLOADING');
    expect(preview).toContain("NOT SENT");
    expect(await call("media_nzbget_edit", { command: "GroupDelete", ids: [11], confirm: true }, { sessionKey: "s", runId: "r1" })).toMatch(/refused/);
    expect(sent).toEqual([]);
    const done = await call("media_nzbget_edit", { command: "GroupDelete", ids: [11], confirm: true }, { sessionKey: "s", runId: "r2" });
    expect(done).toContain("DONE");
    expect(sent).toEqual([["GroupDelete", "", [11]]]);
    const auth = calls[0].headers.Authorization;
    expect(auth).toBe(`Basic ${Buffer.from("nzbget:nzb-pass-123").toString("base64")}`);
    expect(done).not.toContain("nzb-pass-123");
  });

  it("media_nzbget_query has no config method", async () => {
    const { call } = load({ nzbget: { password: "x" } });
    expect(await call("media_nzbget_query", { method: "config" })).toMatch(/method must be one of/);
  });
});

// ------------------------------------------------------------------ UI-style library

describe("arr library helpers", () => {
  it("picks a unique exact title and asks when Dune matches two years", () => {
    const items = [
      { title: "Dune", year: 2021, tmdbId: 438631 },
      { title: "Dune", year: 1984, tmdbId: 841 },
      { title: "Harry Potter", year: 2026, tvdbId: 433637 },
    ];
    expect(chooseLookup(items, "Harry Potter", undefined, "sonarr").match?.tvdbId).toBe(433637);
    expect(chooseLookup(items, "Dune", undefined, "radarr").match).toBeUndefined();
    expect(chooseLookup(items, "Dune 2021", undefined, "radarr").match?.tmdbId).toBe(438631);
    expect(chooseLookup(items, undefined, 841, "radarr").match?.year).toBe(1984);
  });

  it("resolves quality profiles and a single root folder", () => {
    const profiles = [
      { id: 1, name: "1080p up to 2160p" },
      { id: 4, name: "1080p" },
    ];
    expect(resolveProfile(profiles, undefined, profiles[1]).id).toBe(4);
    expect(resolveProfile(profiles, "1080p", profiles[0]).id).toBe(4);
    expect(resolveRoot([{ path: "/data/series" }], undefined).path).toBe("/data/series");
  });

  it("summarises queue percent from size and sizeleft", () => {
    const out = summarizeQueue("sonarr", {
      totalRecords: 1,
      records: [{ title: "Show S01E01", status: "queued", trackedDownloadState: "downloading", downloadClient: "NZBGet", protocol: "usenet", size: 100, sizeleft: 25, timeleft: "00:10:00" }],
    });
    expect(out).toContain("progress=75%");
    expect(out).toContain('client="NZBGet"');
  });

  it("includes the Sonarr import-block message", () => {
    const out = summarizeQueue("sonarr", {
      totalRecords: 1,
      records: [
        {
          title: "Harry Potter S01E01",
          seriesId: 122,
          status: "completed",
          trackedDownloadState: "importBlocked",
          trackedDownloadStatus: "warning",
          downloadClient: "NZBGet",
          statusMessages: [{ messages: ["Automatic import is not possible."] }],
        },
      ],
    });
    expect(out).toContain("state=importBlocked");
    expect(out).toContain('message="Automatic import is not possible."');
  });
});

describe("media_arr_wanted and activity", () => {
  const cfg = { sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY } };

  it("matches a series title even when the episode title does not contain it", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/v3/wanted/missing") {
        expect(url.searchParams.get("includeSeries")).toBe("true");
        return new Response(
          JSON.stringify({
            totalRecords: 2,
            records: [
              { id: 1, seriesId: 122, seasonNumber: 1, episodeNumber: 1, title: "The Boy Who Lived", series: { id: 122, title: "Harry Potter" } },
              { id: 2, seriesId: 9, seasonNumber: 1, episodeNumber: 1, title: "Pilot", series: { id: 9, title: "Other Show" } },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    });
    const { call } = load(cfg);
    const out = await call("media_arr_wanted", { app: "sonarr", query: "Harry Potter" });
    expect(out).toContain('WANTED 1 matching query="Harry Potter" of 2 missing sonarr');
    expect(out).toContain('title="Harry Potter"');
    expect(out).toContain("The Boy Who Lived");
    expect(out).not.toContain("Other Show");
  });

  it("reports a downloaded episode that Sonarr has not imported", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/v3/series") {
        return new Response(JSON.stringify([{ id: 122, title: "Harry Potter", year: 2026, monitored: true }]), { status: 200 });
      }
      if (url.pathname === "/api/v3/wanted/missing") {
        return new Response(
          JSON.stringify({
            totalRecords: 1,
            records: [{ id: 11767, seriesId: 122, seasonNumber: 1, episodeNumber: 1, title: "The Boy Who Lived", series: { id: 122, title: "Harry Potter" } }],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v3/queue") {
        return new Response(
          JSON.stringify({
            totalRecords: 1,
            records: [
              {
                title: "Harry Potter S01E01",
                seriesId: 122,
                status: "completed",
                trackedDownloadState: "importBlocked",
                downloadClient: "NZBGet",
                size: 100,
                sizeleft: 0,
                statusMessages: [{ messages: ["Automatic import is not possible."] }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v3/history/series") {
        return new Response(JSON.stringify([{ date: "2026-12-25T14:10:13Z", eventType: "grabbed", sourceTitle: "Harry Potter S01E01" }]), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    const { call } = load(cfg);
    const out = await call("media_arr_activity", { app: "sonarr", query: "Harry Potter" });
    expect(out).toContain('ACTIVITY sonarr id=122 title="Harry Potter"');
    expect(out).toContain("WANTED 1 matching id=122");
    expect(out).toContain("state=importBlocked");
    expect(out).toContain("Automatic import is not possible.");
    expect(out).toContain("event=grabbed");
  });
});

describe("media_arr_add", () => {
  const cfg = {
    sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY },
    radarr: { url: "http://radarr:7878", apiKey: "radarr-key-0123456789" },
  };

  function stubLibrary(app: "sonarr" | "radarr") {
    const posts: unknown[] = [];
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      calls.push({ method, url: input, body: typeof init.body === "string" ? init.body : undefined });
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

      if (app === "sonarr") {
        if (url.pathname === "/api/v3/series/lookup") {
          const term = url.searchParams.get("term") ?? "";
          if (term === "Harry Potter" || term === "tvdb:433637") {
            return json(200, [
              { title: "Harry Potter", year: 2026, tvdbId: 433637, seriesType: "standard" },
              { title: "Harry Potter: Wizards of Baking", year: 2024, tvdbId: 450159 },
            ]);
          }
          if (term === "Dune Show") {
            return json(200, [
              { title: "Dune Show", year: 2021, tvdbId: 1 },
              { title: "Dune Show", year: 1984, tvdbId: 2 },
            ]);
          }
          return json(200, []);
        }
        if (url.pathname === "/api/v3/qualityprofile") {
          return json(200, [
            { id: 1, name: "1080p up to 2160p" },
            { id: 4, name: "1080p" },
          ]);
        }
        if (url.pathname === "/api/v3/rootfolder") return json(200, [{ id: 2, path: "/data/series" }]);
        if (url.pathname === "/api/v3/series" && method === "GET") {
          return json(200, [{ id: 1, title: "Alien: Earth", qualityProfileId: 4 }]);
        }
        if (url.pathname === "/api/v3/series" && method === "POST") {
          posts.push(JSON.parse(String(init.body)));
          return json(201, { id: 123, title: "Harry Potter", year: 2026, path: "/data/series/Harry Potter" });
        }
      } else {
        if (url.pathname === "/api/v3/movie/lookup") {
          return json(200, [{ title: "Dune", year: 2021, tmdbId: 438631 }]);
        }
        if (url.pathname === "/api/v3/qualityprofile") {
          return json(200, [
            { id: 1, name: "Any" },
            { id: 4, name: "HD-1080p" },
          ]);
        }
        if (url.pathname === "/api/v3/rootfolder") return json(200, [{ id: 2, path: "/data/movies" }]);
        if (url.pathname === "/api/v3/movie" && method === "GET") {
          return json(200, [{ id: 9, title: "Arrival", qualityProfileId: 4 }]);
        }
        if (url.pathname === "/api/v3/movie" && method === "POST") {
          posts.push(JSON.parse(String(init.body)));
          return json(201, { id: 77, title: "Dune", year: 2021, path: "/data/movies/Dune (2021)" });
        }
      }
      return json(404, { message: "not found" });
    });
    return { calls, posts };
  }

  it("adds a unique Sonarr title with the library default profile and root", async () => {
    const { posts } = stubLibrary("sonarr");
    const { call } = load(cfg);
    const out = await call("media_arr_add", { app: "sonarr", query: "Harry Potter" });
    expect(out).toContain('ADDED sonarr id=123 year=2026 title="Harry Potter"');
    expect(out).toContain('quality="1080p"');
    expect(out).toContain('root="/data/series"');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      tvdbId: 433637,
      qualityProfileId: 4,
      rootFolderPath: "/data/series",
      monitored: true,
      addOptions: { searchForMissingEpisodes: true, monitor: "all" },
    });
  });

  it("does not add when the lookup is ambiguous", async () => {
    const { posts } = stubLibrary("sonarr");
    const { call } = load(cfg);
    const out = await call("media_arr_add", { app: "sonarr", query: "Dune Show" });
    expect(out).toContain("NOT ADDED");
    expect(out).toContain("tvdbId=1");
    expect(posts).toHaveLength(0);
  });

  it("adds a Radarr movie with HD-1080p and /data/movies", async () => {
    const { posts } = stubLibrary("radarr");
    const { call } = load(cfg);
    const out = await call("media_arr_add", { app: "radarr", query: "Dune 2021" });
    expect(out).toContain('ADDED radarr id=77 year=2021 title="Dune"');
    expect(out).toContain('quality="HD-1080p"');
    expect(posts[0]).toMatchObject({
      tmdbId: 438631,
      qualityProfileId: 4,
      rootFolderPath: "/data/movies",
      minimumAvailability: "released",
      addOptions: { searchForMovie: true },
    });
  });
});

describe("media_arr_search and update", () => {
  const cfg = { sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY } };

  it("posts SeriesSearch for a library id", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      if (url.pathname === "/api/v3/series/122" && method === "GET") {
        return new Response(JSON.stringify({ id: 122, title: "Harry Potter" }), { status: 200 });
      }
      if (url.pathname === "/api/v3/command" && method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 9, status: "queued", name: "SeriesSearch" }), { status: 201 });
      }
      if (url.pathname === "/api/v3/command/9" && method === "GET") {
        return new Response(JSON.stringify({ id: 9, status: "completed", name: "SeriesSearch" }), { status: 200 });
      }
      if (url.pathname === "/api/v3/wanted/missing") {
        return new Response(JSON.stringify({ records: [], totalRecords: 0 }), { status: 200 });
      }
      if (url.pathname === "/api/v3/queue") {
        return new Response(JSON.stringify({ records: [], totalRecords: 0 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    const { call } = load(cfg);
    const out = await call("media_arr_search", { app: "sonarr", id: 122 });
    expect(out).toContain("SEARCH sonarr id=122");
    expect(out).toContain("SEARCH DONE sonarr commandId=9 status=completed");
    expect(out).toContain("WANTED 0 matching id=122 of 0 missing sonarr");
    expect(posts).toEqual([{ name: "SeriesSearch", seriesId: 122 }]);
  });

  it("returns STILL RUNNING and wakes the session when the search outlives the turn", async () => {
    let commandStatus = "started";
    const wakes: string[] = [];
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      if (url.pathname === "/api/v3/series/122" && method === "GET") {
        return new Response(JSON.stringify({ id: 122, title: "Harry Potter" }), { status: 200 });
      }
      if (url.pathname === "/api/v3/command" && method === "POST") {
        return new Response(JSON.stringify({ id: 9, status: "queued", name: "SeriesSearch" }), { status: 201 });
      }
      if (url.pathname === "/api/v3/command/9" && method === "GET") {
        return new Response(JSON.stringify({ id: 9, status: commandStatus, name: "SeriesSearch" }), { status: 200 });
      }
      if (url.pathname === "/api/v3/wanted/missing") {
        return new Response(
          JSON.stringify({
            records: [{ id: 7, seriesId: 122, seasonNumber: 1, episodeNumber: 1, title: "Pilot", series: { title: "Harry Potter" } }],
            totalRecords: 1,
          }),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v3/queue") {
        return new Response(JSON.stringify({ records: [], totalRecords: 0 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    const { call } = load(
      { ...cfg, searchFollowup: { foregroundSeconds: 0, pollSeconds: 0, maxMinutes: 1 } },
      undefined,
      {
        captureSessionEventTarget: async () => ({ session: "media" }),
        enqueueSessionEvent: (text: string) => {
          wakes.push(text);
          return { accepted: Promise.resolve({ ok: true }) };
        },
      },
    );
    const out = await call(
      "media_arr_search",
      { app: "sonarr", id: 122 },
      { sessionKey: "agent:media:discord:channel:1", agentId: "media" },
    );
    expect(out).toContain("STILL RUNNING");
    commandStatus = "completed";
    await vi.waitFor(() => expect(wakes).toHaveLength(1));
    expect(wakes[0]).toContain("[media search finished");
    expect(wakes[0]).toContain("SEARCH DONE sonarr commandId=9 status=completed");
    expect(wakes[0]).toContain("Harry Potter");
    expect(wakes[0]).toContain("Never answer NO_REPLY");
  });

  it("changes a quality profile by name", async () => {
    let putBody: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      const url = new URL(input);
      const method = init.method ?? "GET";
      if (url.pathname === "/api/v3/series/122" && method === "GET") {
        return new Response(JSON.stringify({ id: 122, title: "Harry Potter", qualityProfileId: 1, monitored: true }), { status: 200 });
      }
      if (url.pathname === "/api/v3/qualityprofile") {
        return new Response(
          JSON.stringify([
            { id: 1, name: "1080p up to 2160p" },
            { id: 4, name: "1080p" },
          ]),
          { status: 200 },
        );
      }
      if (url.pathname === "/api/v3/series" && method === "GET") {
        return new Response(JSON.stringify([{ id: 1, qualityProfileId: 4 }]), { status: 200 });
      }
      if (url.pathname === "/api/v3/series/122" && method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return new Response(JSON.stringify(putBody), { status: 202 });
      }
      return new Response("{}", { status: 404 });
    });
    const { call } = load(cfg);
    const out = await call("media_arr_update", { app: "sonarr", id: 122, qualityProfile: "1080p" });
    expect(out).toContain('quality="1080p"');
    expect(putBody?.qualityProfileId).toBe(4);
  });
});

describe("qBittorrent progress", () => {
  it("formats torrent percent without writing", () => {
    const out = summarizeTorrents("v5.0", { dl_info_speed: 10, up_info_speed: 2, connection_status: "connected" }, [
      { name: "Movie", state: "downloading", progress: 0.42, dlspeed: 10, eta: 30, category: "radarr", size: 100 },
    ]);
    expect(out).toContain("progress=42%");
    expect(out).toContain('name="Movie"');
  });

  it("media_progress reports a down qBittorrent without failing the queues", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/api/v3/queue") {
        return new Response(JSON.stringify({ totalRecords: 0, records: [] }), { status: 200 });
      }
      if (url.pathname === "/jsonrpc") {
        return new Response(JSON.stringify({ result: url.href.includes("jsonrpc") ? {} : [] }), { status: 200 });
      }
      throw new Error("connect ECONNREFUSED");
    });
    const { call } = load({
      sonarr: { url: "http://sonarr:8989", apiKey: SONARR_KEY },
      radarr: { url: "http://radarr:7878", apiKey: "radarr-key-0123456789" },
      nzbget: { url: "http://nzb:6789", password: "nzb-pass-123" },
      qbittorrent: { url: "http://qbit:8123" },
    });
    const out = await call("media_progress", {});
    expect(out).toContain("QUEUE 0 matching of 0 sonarr");
    expect(out).toContain("=== qBittorrent ===");
    expect(out).toMatch(/qBittorrent ===\nerror:/);
  });
});
