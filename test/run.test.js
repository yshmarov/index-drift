import assert from "node:assert/strict";
import { test } from "node:test";
import { QuotaExhausted, SearchConsole } from "../src/gsc.js";
import { visibilityTrend } from "../src/analyze.js";
import { run } from "../src/run.js";
import { emptyState, pickUrls } from "../src/state.js";

const sitemapFetch = (locs) => async () => ({
  ok: true,
  arrayBuffer: async () => Buffer.from(`<urlset>${locs.map((l) => `<url><loc>${l}</loc></url>`).join("")}</urlset>`),
});

function fakeGsc(results, { quotaAfter = Infinity } = {}) {
  let calls = 0;
  return {
    site: "sc-domain:x.com",
    listSitemaps: async () => [{ path: "https://x.com/sitemap.xml", isPending: false, lastDownloaded: new Date().toISOString() }],
    pageImpressions: async () => new Map([["https://x.com/b", { clicks: 1, impressions: 10 }]]),
    dailyTotals: async () => new Map(),
    inspect: async (url) => {
      if (++calls > quotaAfter) throw new QuotaExhausted("Quota exceeded");
      return results[url] ?? { verdict: "PASS", coverageState: "Submitted and indexed" };
    },
  };
}

test("pickUrls inspects new URLs first, then the oldest checks", () => {
  const state = emptyState("sc-domain:x.com");
  state.urls = { "https://x.com/a": { checkedAt: "2026-11-02" }, "https://x.com/b": { checkedAt: "2026-11-01" } };
  assert.deepEqual(pickUrls(["https://x.com/a", "https://x.com/b", "https://x.com/c"], state, 2), ["https://x.com/c", "https://x.com/b"]);
});

test("run reports drops, prunes URLs that left the sitemap, and keeps the rest", async () => {
  const state = emptyState("sc-domain:x.com");
  state.urls = {
    "https://x.com/a": { checkedAt: "2026-11-01", verdict: "PASS", coverageState: "Submitted and indexed" },
    "https://x.com/old": { checkedAt: "2026-11-01", verdict: "PASS" },
  };
  const gsc = fakeGsc({ "https://x.com/a": { verdict: "NEUTRAL", coverageState: "Crawled - currently not indexed" } });

  const result = await run({ gsc, state, fetch: sitemapFetch(["https://x.com/a", "https://x.com/b"]) });

  assert.deepEqual(result.changes.map((c) => [c.type, c.url]), [["dropped", "https://x.com/a"]]);
  assert.equal(result.removed, 1);
  assert.deepEqual(Object.keys(state.urls).sort(), ["https://x.com/a", "https://x.com/b"]);
  assert.deepEqual(result.reasons, { "Crawled - currently not indexed": ["https://x.com/a"] });
});

test("run stops at the daily quota and keeps what it already checked", async () => {
  const state = emptyState("sc-domain:x.com");
  const urls = ["https://x.com/1", "https://x.com/2", "https://x.com/3"];
  const result = await run({ gsc: fakeGsc({}, { quotaAfter: 1 }), state, concurrency: 1, fetch: sitemapFetch(urls) });

  assert.equal(result.quotaHit, true);
  assert.equal(result.inspected, 1);
  assert.deepEqual(Object.keys(state.urls).filter((url) => state.urls[url].checkedAt), ["https://x.com/1"]);
});

test("SearchConsole treats a 429 that outlasts the retries as the daily quota", async () => {
  const fetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "Quota exceeded" } }) });
  const gsc = new SearchConsole({ token: "t", site: "sc-domain:x.com", fetch, sleep: async () => {} });
  await assert.rejects(gsc.inspect("https://x.com/"), QuotaExhausted);
});

test("SearchConsole retries a dropped connection", async () => {
  let calls = 0;
  const fetch = async () => {
    if (++calls === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    return { ok: true, json: async () => ({ inspectionResult: { indexStatusResult: { verdict: "PASS" } } }) };
  };
  const gsc = new SearchConsole({ token: "t", site: "sc-domain:x.com", fetch, sleep: async () => {} });
  assert.deepEqual(await gsc.inspect("https://x.com/"), { verdict: "PASS" });
});

test("run keeps saved URLs when a sitemap could not be read", async () => {
  const state = emptyState("sc-domain:x.com");
  state.urls = { "https://x.com/kept": { checkedAt: "2026-11-01", verdict: "PASS" } };
  const fetch = async () => ({ ok: false, status: 503 });

  const result = await run({ gsc: fakeGsc({}), state, fetch });

  assert.equal(result.removed, 0);
  assert.deepEqual(Object.keys(state.urls), ["https://x.com/kept"]);
  assert.match(result.sitemapProblems[0].problem, /could not fetch \(HTTP 503\)/);
});

test("run lists indexed pages with no impressions and records one history entry per day", async () => {
  const state = emptyState("sc-domain:x.com");
  const fetch = sitemapFetch(["https://x.com/a/", "https://x.com/b/"]);
  const now = new Date("2026-11-16T08:00:00Z");

  await run({ gsc: fakeGsc({}), state, fetch, now });
  const result = await run({ gsc: fakeGsc({}), state, fetch, now });

  assert.deepEqual(result.impressions.invisible, ["https://x.com/a/"]);
  assert.deepEqual([result.impressions.startDate, result.impressions.endDate], ["2026-08-16", "2026-11-13"]);
  assert.equal(state.history.length, 1);
  assert.equal(state.history[0].invisible, 1);
});

test("run stops a sweep after ten failures in a row and survives a Search Analytics outage", async () => {
  const state = emptyState("sc-domain:x.com");
  const urls = Array.from({ length: 30 }, (_, i) => `https://x.com/${i}`);
  let calls = 0;
  const gsc = {
    ...fakeGsc({}),
    inspect: async () => {
      calls++;
      throw new Error("fetch failed (ENOTFOUND)");
    },
    pageImpressions: async () => {
      throw new Error("fetch failed (ENOTFOUND)");
    },
    dailyTotals: async () => {
      throw new Error("fetch failed (ENOTFOUND)");
    },
  };

  const result = await run({ gsc, state, concurrency: 1, fetch: sitemapFetch(urls) });

  assert.equal(calls, 10);
  assert.equal(result.stoppedOnErrors, true);
  assert.match(result.impressions.error, /^Search Analytics: fetch failed/);
});

test("run lists URLs that joined the sitemaps, but not on the first run", async () => {
  const state = emptyState("sc-domain:x.com");
  const first = await run({ gsc: fakeGsc({}), state, fetch: sitemapFetch(["https://x.com/a"]) });
  const second = await run({ gsc: fakeGsc({}), state, fetch: sitemapFetch(["https://x.com/a", "https://x.com/new"]) });

  assert.equal(first.added, null);
  assert.deepEqual(second.added, ["https://x.com/new"]);
  assert.match(state.urls["https://x.com/new"].firstSeen, /^\d{4}-\d{2}-\d{2}$/);
});

test("visibilityTrend flags a week below half of the four weeks before it", () => {
  const days = new Map();
  for (let d = 0; d < 35; d++) {
    const date = new Date(Date.UTC(2026, 9, 1 + d)).toISOString().slice(0, 10);
    if (d < 28) days.set(date, { clicks: 5, impressions: 400 });
    else if (d % 2) days.set(date, { clicks: 0, impressions: 14 });
  }
  const trend = visibilityTrend(days, "2026-11-04");

  assert.deepEqual(trend.recent, { from: "2026-10-29", to: "2026-11-04", clicks: 0, impressions: 6 });
  assert.equal(trend.baseline.impressions, 400);
  assert.equal(trend.dropped, true);
  assert.equal(visibilityTrend(new Map([["2026-11-04", { clicks: 0, impressions: 3 }]]), "2026-11-04").dropped, false);
});
