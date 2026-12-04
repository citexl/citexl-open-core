/**
 * Shared fixtures for connectors.test.js and keyed.test.js. This file holds no tests (it is named *.test.js only so it sits in
 * the same glob as its users). The vendor responses are written to the documented nesting (DataForSEO
 * tasks[0].result[0].items[], CrUX record.metrics.*.percentiles.p75, PSI lighthouseResult.audits, Search Console rows[].keys)
 * from the vendors' API documentation, NOT captured from live calls: no vendor keys exist yet. Re-check each against a real
 * response when keys arrive.
 */
export const DOMAIN = "example.test";

const envelope = (result, { cost = 0.0006, path = "v3/test" } = {}) => ({
  version: "0.1.20250526",
  status_code: 20000,
  status_message: "Ok.",
  time: "0.9 sec.",
  cost,
  tasks_count: 1,
  tasks_error: 0,
  tasks: [{ id: "11021234-0001-0001-0000-abcdef012345", status_code: 20000, status_message: "Ok.", time: "0.8 sec.", cost, result_count: 1, path: path.split("/"), result: [result] }],
});

export const SERP_ORGANIC = envelope(
  {
    keyword: "geo audit tool",
    type: "organic",
    se_domain: "google.com",
    location_code: 2840,
    language_code: "en",
    check_url: "https://www.google.com/search?q=geo+audit+tool&num=100&hl=en&gl=US",
    item_types: ["ai_overview", "featured_snippet", "people_also_ask", "organic", "related_searches"],
    items_count: 6,
    items: [
      {
        type: "ai_overview", rank_group: 1, rank_absolute: 1,
        items: [{ type: "ai_overview_element", title: "What a GEO audit checks", text: "A GEO audit checks crawler access, structure and citations." }],
        references: [
          { type: "ai_overview_reference", source: "Other Site", domain: "other.com", url: "https://other.com/geo-guide", title: "GEO guide" },
          { type: "ai_overview_reference", source: "Example", domain: "www.example.test", url: "https://www.example.test/blog/geo-audit", title: "GEO audit" },
        ],
      },
      { type: "featured_snippet", rank_group: 1, rank_absolute: 2, domain: "other.com", url: "https://other.com/geo-guide", title: "GEO guide", description: "A GEO audit is..." },
      {
        type: "people_also_ask", rank_group: 1, rank_absolute: 3,
        items: [
          { type: "people_also_ask_element", title: "What is a GEO audit?", expanded_element: [{ type: "people_also_ask_expanded_element", url: "https://other.com/what-is-geo", domain: "other.com" }] },
          { type: "people_also_ask_element", title: "How do I audit for AI search?", expanded_element: [{ type: "people_also_ask_expanded_element", url: "https://www.example.test/blog/geo-audit", domain: "www.example.test" }] },
        ],
      },
      { type: "organic", rank_group: 1, rank_absolute: 4, domain: "competitor.com", url: "https://competitor.com/geo", title: "Competitor" },
      { type: "organic", rank_group: 2, rank_absolute: 5, domain: "other.com", url: "https://other.com/geo-guide", title: "Other" },
      { type: "organic", rank_group: 3, rank_absolute: 6, domain: "www.example.test", url: "https://www.example.test/blog/geo-audit", title: "GEO audit" },
    ],
  },
  { cost: 0.002 }
);

export const SERP_ORGANIC_NO_FEATURES = envelope({
  keyword: "obscure term",
  item_types: ["organic"],
  items: [{ type: "organic", rank_group: 1, rank_absolute: 1, domain: "competitor.com", url: "https://competitor.com/x" }],
});

export const AI_MODE = envelope(
  {
    keyword: "geo audit tool",
    type: "ai_mode",
    items: [
      {
        type: "ai_overview", rank_group: 1, markdown: "A GEO audit ...",
        items: [{ type: "ai_overview_element", text: "A GEO audit ..." }],
        references: [
          { type: "ai_overview_reference", domain: "third.com", url: "https://third.com/audit" },
          { type: "ai_overview_reference", domain: "example.test", url: "https://example.test/geo" },
        ],
      },
    ],
  },
  { cost: 0.004 }
);

const kwItem = (keyword, volume, kd, intent = "informational") => ({
  keyword,
  keyword_info: { search_volume: volume, cpc: 2.1, competition: 0.33, competition_level: "MEDIUM", monthly_searches: [{ year: 2026, month: 9, search_volume: volume }] },
  keyword_properties: { keyword_difficulty: kd },
  search_intent_info: { main_intent: intent },
});

export const KEYWORD_IDEAS = envelope({ seed_keywords: ["geo audit"], location_code: 2840, items_count: 2, items: [kwItem("geo audit checklist", 480, 31), kwItem("ai search audit", 1300, 44, "commercial")] }, { cost: 0.0184 });
export const KEYWORDS_OVERVIEW = envelope({ items_count: 1, items: [kwItem("geo audit tool", 720, 38)] }, { cost: 0.0132 });
export const DOMAIN_INTERSECTION = envelope(
  {
    items_count: 2,
    items: [
      { keyword_data: kwItem("answer engine optimization", 2900, 52), first_domain_serp_element: { type: "organic", rank_absolute: 4, url: "https://competitor.com/aeo" }, second_domain_serp_element: null },
      { keyword_data: kwItem("ai overview tracking", 390, 27), first_domain_serp_element: { type: "organic", rank_absolute: 9, url: "https://competitor.com/aio" }, second_domain_serp_element: null },
    ],
  },
  { cost: 0.0184 }
);

export const BACKLINKS_SUMMARY = envelope({ target: "example.test", first_seen: "2024-02-01 00:00:00 +00:00", rank: 214, backlinks: 5400, referring_domains: 612, referring_main_domains: 420, referring_ips: 380, broken_backlinks: 41 }, { cost: 0.02404 });
export const BACKLINKS_NEW_LOST = envelope(
  {
    target: "example.test",
    items: [
      { type: "backlinks_timeseries_new_lost_summary", date: "2026-09-01 00:00:00 +00:00", new_backlinks: 90, lost_backlinks: 40, new_referring_domains: 18, lost_referring_domains: 7 },
      { type: "backlinks_timeseries_new_lost_summary", date: "2026-10-01 00:00:00 +00:00", new_backlinks: 70, lost_backlinks: 55, new_referring_domains: 12, lost_referring_domains: 9 },
    ],
  },
  { cost: 0.0244 }
);
export const BACKLINKS_ANCHORS = envelope({ target: "example.test", items_count: 2, items: [{ anchor: "Example", backlinks: 310, referring_domains: 120, first_seen: "2024-03-01 00:00:00 +00:00" }, { anchor: "geo audit", backlinks: 44, referring_domains: 21, first_seen: "2025-01-01 00:00:00 +00:00" }] }, { cost: 0.0247 });
export const BACKLINKS_REFERRING_DOMAINS = envelope({ target: "example.test", items_count: 2, items: [{ domain: "news.site", backlinks: 12, rank: 480, first_seen: "2025-04-01 00:00:00 +00:00" }, { domain: "blog.one", backlinks: 3, rank: 210, first_seen: "2025-06-01 00:00:00 +00:00" }] }, { cost: 0.0276 });
export const BACKLINKS_GAP_COMPETITOR_A = envelope(
  {
    items_count: 2,
    items: [
      { domain_intersection: { 1: { target: "directory.example", rank: 520, backlinks: 14, first_seen: "2024-01-01 00:00:00 +00:00" } }, summary: { backlinks: 14 } },
      { domain_intersection: { 1: { target: "review.site", rank: 330, backlinks: 5, first_seen: "2024-05-01 00:00:00 +00:00" } }, summary: { backlinks: 5 } },
    ],
  },
  { cost: 0.0276 }
);
export const BACKLINKS_GAP_COMPETITOR_B = envelope(
  { items_count: 1, items: [{ domain_intersection: { 1: { target: "directory.example", rank: 520, backlinks: 6, first_seen: "2024-02-01 00:00:00 +00:00" } }, summary: { backlinks: 6 } }] },
  { cost: 0.0245 }
);

export const CRUX_PHONE = {
  record: {
    key: { formFactor: "PHONE", origin: "https://example.test" },
    metrics: {
      largest_contentful_paint: { histogram: [{ start: 0, end: 2500, density: 0.71 }], percentiles: { p75: 3100 } },
      interaction_to_next_paint: { percentiles: { p75: 180 } },
      cumulative_layout_shift: { percentiles: { p75: "0.05" } },
    },
    collectionPeriod: { firstDate: { year: 2026, month: 9, day: 28 }, lastDate: { year: 2026, month: 10, day: 25 } },
  },
  urlNormalizationDetails: { originalUrl: "https://example.test/", normalizedUrl: "https://example.test/" },
};
export const CRUX_DESKTOP = {
  record: {
    key: { formFactor: "DESKTOP", origin: "https://example.test" },
    metrics: {
      largest_contentful_paint: { percentiles: { p75: 2100 } },
      interaction_to_next_paint: { percentiles: { p75: 120 } },
      cumulative_layout_shift: { percentiles: { p75: "0.02" } },
    },
    collectionPeriod: { firstDate: { year: 2026, month: 9, day: 28 }, lastDate: { year: 2026, month: 10, day: 25 } },
  },
};
export const CRUX_NOT_FOUND = { error: { code: 404, message: "chrome ux report data not found", status: "NOT_FOUND" } };

export const PSI = {
  id: "https://example.test/",
  analysisUTCTimestamp: "2026-11-01T09:30:12.000Z",
  lighthouseResult: {
    configSettings: { formFactor: "mobile" },
    categories: { performance: { score: 0.62 } },
    audits: {
      "largest-contentful-paint": { numericValue: 3480.5, displayValue: "3.5 s" },
      "cumulative-layout-shift": { numericValue: 0.04, displayValue: "0.04" },
      "total-blocking-time": { numericValue: 310, displayValue: "310 ms" },
    },
  },
};

export const GSC_TOKEN = { access_token: "ya29.fake-access", expires_in: 3599, token_type: "Bearer" };
export const GSC_ANALYTICS = {
  rows: [
    { keys: ["2026-10-20", "https://example.test/blog/geo-audit", "geo audit"], clicks: 3, impressions: 120, ctr: 0.025, position: 12.4 },
    { keys: ["2026-10-21", "https://example.test/blog/geo-audit", "geo audit"], clicks: 4, impressions: 140, ctr: 0.0286, position: 11.8 },
  ],
  responseAggregationType: "byPage",
};
export const GSC_INSPECTION = {
  inspectionResult: {
    inspectionResultLink: "https://search.google.com/search-console/inspect?...",
    indexStatusResult: {
      verdict: "PASS", coverageState: "Submitted and indexed", robotsTxtState: "ALLOWED", indexingState: "INDEXING_ALLOWED", pageFetchState: "SUCCESSFUL",
      lastCrawlTime: "2026-10-30T03:12:00Z", googleCanonical: "https://example.test/", userCanonical: "https://example.test/",
    },
  },
};

export const BING_QUERY_STATS = { d: [{ Query: "geo audit", Impressions: 40, Clicks: 3, AvgImpressionPosition: 8, AvgClickPosition: 5, Date: "/Date(1761782400000)/" }] };
export const BING_URL_INFO = { d: { Url: "https://example.test/", HttpStatus: 200, DocumentSize: 51200, AnchorCount: 33, DiscoveryDate: "/Date(1700000000000)/", LastCrawledDate: "/Date(1761782400000)/", TotalChildUrlCount: 120 } };

/**
 * A mock fetch. `handlers` is [[matcher, responder]]: matcher is a substring (or RegExp) tested against the URL, responder
 * returns a body (JSON) or {status, body}. Every call is recorded in `.calls`. An unmatched URL throws, so a connector can
 * never silently reach a real endpoint in a test.
 */
export function mockFetch(handlers) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", headers: init.headers, body: init.body ? String(init.body) : null });
    for (const [matcher, responder] of handlers) {
      const hit = matcher instanceof RegExp ? matcher.test(u) : u.includes(matcher);
      if (!hit) continue;
      const out = typeof responder === "function" ? responder(u, init) : responder;
      const { status = 200, body } = out && out.__response ? out : { body: out };
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    }
    throw new Error(`mockFetch: no handler for ${u}`);
  };
  fn.calls = calls;
  return fn;
}

export const respond = (status, body) => ({ __response: true, status, body });

export const BACKLINKS_LIST = envelope({ target: "example.test", items_count: 2, items: [
  { type: "backlink", domain_from: "news.site", url_from: "https://news.site/story", url_to: "https://example.test/", anchor: "Example", dofollow: true, rank: 480, domain_from_rank: 520, first_seen: "2025-04-01 00:00:00 +00:00", page_from_title: "A story" },
  { type: "backlink", domain_from: "blog.one", url_from: "https://blog.one/post", url_to: "https://example.test/pricing", anchor: "geo audit", dofollow: false, rank: 210, domain_from_rank: 240, first_seen: "2025-06-01 00:00:00 +00:00", page_from_title: "A post" },
] }, { cost: 0.0276 });

export const BACKLINKS_HISTORY = envelope({ target: "example.test", items: [
  { type: "backlinks_history", date: "2026-09-01 00:00:00 +00:00", backlinks: 4800, referring_main_domains: 390, rank: 210 },
  { type: "backlinks_history", date: "2026-10-01 00:00:00 +00:00", backlinks: 5400, referring_main_domains: 420, rank: 214 },
] }, { cost: 0.0276 });
