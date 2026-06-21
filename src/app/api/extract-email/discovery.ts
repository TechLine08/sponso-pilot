import * as cheerio from "cheerio";

/**
 * Page-discovery for the email extractor.
 *
 * Instead of blindly guessing ~40 common URL paths, we discover candidate
 * pages from the site itself: robots.txt (sitemap pointers + crawl rules),
 * sitemap.xml, llms.txt, and the homepage's own links. Candidates are scored
 * by how contact-relevant their path looks, deduped, and capped.
 */

// Path keywords that suggest a page worth visiting, with a rough priority weight.
const PATH_KEYWORDS: Array<{ re: RegExp; score: number }> = [
  { re: /\b(contact|contact-us|contactus|get-in-touch|reach-out|connect)\b/i, score: 10 },
  { re: /\b(sponsor|sponsorship|partnership|partners)\b/i, score: 9 },
  { re: /\b(about|about-us|team|leadership|management|people|staff)\b/i, score: 7 },
  { re: /\b(press|media|newsroom|press-kit)\b/i, score: 5 },
  { re: /\b(support|help|customer-service)\b/i, score: 4 },
  { re: /\b(impressum|legal|privacy)\b/i, score: 3 },
  { re: /\b(careers|jobs|join-us)\b/i, score: 2 },
];

// Obvious non-contact noise we never want to crawl. Also excludes blog/news/
// article and date-stamped paths — e.g. a dated blog post whose slug happens
// to contain "team" ("security-team") should never score as a team page.
const PATH_BLOCKLIST =
  /\.(png|jpe?g|gif|svg|webp|css|js|pdf|zip|ico|mp4|webm)(\?|$)|\/(cart|checkout|login|signin|signup|account|wp-admin|wp-json|tag|category|product|search|weblog|blog|posts?|articles?|author)\b|\/(?:19|20)\d\d(?:\/|$)/i;

export type RobotsRules = {
  sitemaps: string[];
  crawlDelayMs: number;
  disallow: string[];
};

export function makeBrowserHeaders(origin: string): Record<string, string> {
  return {
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "accept-language": "en-AU,en;q=0.9",
    "cache-control": "no-cache",
    pragma: "no-cache",
    "upgrade-insecure-requests": "1",
    referer: origin + "/",
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

type FetchTextResult = { ok: boolean; status: number; url: string; text: string };

/** Fetch a URL as text with a timeout. Returns null on any error. */
export async function fetchText(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<FetchTextResult | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers,
      redirect: "follow",
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, url: res.url, text: "" };
    const text = await res.text();
    return { ok: true, status: res.status, url: res.url, text };
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Parse robots.txt for sitemap locations, a polite crawl delay, and disallow
 * rules. Disallow is collected from the generic `User-agent: *` group (good
 * enough for our purposes — we only use it to skip candidate paths).
 */
export function parseRobots(text: string): RobotsRules {
  const sitemaps: string[] = [];
  const disallow: string[] = [];
  let crawlDelayMs = 0;

  let inStarGroup = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue; // sitemap directives are group-independent
    }
    if (field === "user-agent") {
      inStarGroup = value === "*";
      continue;
    }
    if (!inStarGroup) continue;

    if (field === "disallow" && value) {
      disallow.push(value);
    } else if (field === "crawl-delay") {
      const n = parseFloat(value);
      if (!Number.isNaN(n) && n > 0) crawlDelayMs = Math.min(n * 1000, 5000);
    }
  }

  return { sitemaps, crawlDelayMs, disallow };
}

/** Is `pathname` allowed given robots disallow rules? (prefix match). */
export function isPathAllowed(pathname: string, disallow: string[]): boolean {
  return !disallow.some((rule) => rule !== "" && pathname.startsWith(rule));
}

/**
 * Parse a sitemap. Handles both a urlset (<loc> page URLs) and a sitemapindex
 * (<loc> nested sitemap URLs). Returns { pages, sitemaps } so the caller can
 * follow nested sitemaps one level deep.
 */
export function parseSitemap(
  xml: string,
  base: string
): { pages: string[]; sitemaps: string[] } {
  const pages: string[] = [];
  const sitemaps: string[] = [];
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(xml, { xml: true });
  } catch {
    return { pages, sitemaps };
  }

  const isIndex = $("sitemapindex").length > 0;
  $("loc").each((_, el) => {
    const loc = $(el).text().trim();
    if (!loc) return;
    let abs: string;
    try {
      abs = new URL(loc, base).toString();
    } catch {
      return;
    }
    if (isIndex) sitemaps.push(abs);
    else pages.push(abs);
  });

  return { pages, sitemaps };
}

/** Parse llms.txt for links (markdown `[text](url)` and bare URLs). */
export function parseLlmsTxt(text: string, base: string): string[] {
  const urls: string[] = [];
  const push = (raw: string) => {
    try {
      urls.push(new URL(raw, base).toString());
    } catch {
      // ignore unparseable links
    }
  };
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) push(m[1]);
  for (const m of text.matchAll(/(?<!\()\bhttps?:\/\/[^\s)]+/g)) push(m[0]);
  return urls;
}

/** Same-origin anchor hrefs from the homepage HTML. */
export function collectHomepageLinks(html: string, base: string): string[] {
  const urls = new Set<string>();
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch {
    return [];
  }
  const baseHost = new URL(base).host;
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (!href || href.startsWith("mailto:") || href.startsWith("tel:")) return;
    try {
      const u = new URL(href, base);
      if (u.host === baseHost) urls.add(u.toString());
    } catch {
      // ignore unparseable href
    }
  });
  return Array.from(urls);
}

// Anchor text/href that signals a contact/support destination (used for the
// single cross-origin hop). Mirrors the same-origin keyword set + support/help.
const CONTACT_LINK_RE = /contact|support|help|get-in-touch|reach-out/i;

// Known external help/ticketing portal hosts — used to label a result when no
// email exists but the site routes contact through a portal.
const PORTAL_HOST_RE =
  /(zendesk\.com|freshdesk\.com|freshworks\.com|intercom\.help|typeform\.com|hubspot\.com|tawk\.to|helpscout|gorgias|gladly|kustomer|desk\.com|helpshift)/i;

/**
 * Find a single CROSS-ORIGIN contact/support/help link on the homepage.
 *
 * Returns the first anchor (in document order) whose visible text OR href
 * matches a contact/support keyword and resolves to a different host than the
 * site itself. Used for the one-hop external follow — returns at most one URL.
 */
export function findCrossOriginContactLink(
  html: string,
  base: string
): string | null {
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch {
    return null;
  }
  const baseHost = new URL(base).host;
  for (const el of $("a[href]").toArray()) {
    const href = $(el).attr("href") || "";
    if (
      !href ||
      href.startsWith("mailto:") ||
      href.startsWith("tel:") ||
      href.startsWith("#")
    ) {
      continue;
    }
    let u: URL;
    try {
      u = new URL(href, base);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    if (u.host === baseHost) continue; // cross-origin only

    const text = ($(el).text() || "").trim();
    if (
      CONTACT_LINK_RE.test(text) ||
      CONTACT_LINK_RE.test(u.pathname) ||
      PORTAL_HOST_RE.test(u.host)
    ) {
      return u.toString();
    }
  }
  return null;
}

/**
 * Detect whether a page routes contact through a form or external ticketing
 * portal. Returns a representative URL (the external portal, or the page's own
 * URL if it hosts a contact form) or null. Used to label results that have no
 * extractable email address.
 */
export function detectContactPortal(
  html: string,
  pageUrl: string
): string | null {
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch {
    return null;
  }

  // 1) Explicit links/iframes to known help/ticketing portals.
  const refs = [...$("a[href]").toArray(), ...$("iframe[src]").toArray()];
  for (const el of refs) {
    const raw = $(el).attr("href") || $(el).attr("src") || "";
    if (raw && PORTAL_HOST_RE.test(raw)) {
      try {
        return new URL(raw, pageUrl).toString();
      } catch {
        return raw;
      }
    }
  }

  // 2) A contact form on the page: a real <form> with an email field, or a
  //    *rendered* form-plugin container (not just globally-loaded plugin
  //    assets, which appear site-wide and would false-positive every page).
  const hasEmailForm = $("form").toArray().some((f) => {
    const $f = $(f);
    return $f.find("input[type='email'], [name*='email' i]").length > 0;
  });
  const hasRenderedForm =
    /gform_wrapper|id=["']gform_\d|wpcf7-form|class=["'][^"']*\bwpcf7\b|hbspt-form|\bhs-form\b|jotform-form|data-form-id=/i.test(
      html
    );
  if (hasEmailForm || hasRenderedForm) return pageUrl;

  return null;
}

/**
 * Choose the most useful portal URL from a set of detected candidates.
 * Priority: a known external help/ticketing host > a contact/support-pathed
 * URL > the first candidate. This keeps a dedicated /contact/ page ahead of a
 * site-wide footer form that shows up on the homepage and every other page.
 */
export function pickBestPortal(urls: Array<string | null>): string | null {
  const unique = Array.from(new Set(urls.filter((u): u is string => !!u)));
  if (unique.length === 0) return null;

  const hostMatch = (u: string) => {
    try {
      return PORTAL_HOST_RE.test(new URL(u).host);
    } catch {
      return false;
    }
  };
  const pathMatch = (u: string) => {
    try {
      return CONTACT_LINK_RE.test(new URL(u).pathname);
    } catch {
      return false;
    }
  };

  return unique.find(hostMatch) ?? unique.find(pathMatch) ?? unique[0];
}

/** Score a URL by how contact-relevant its path looks. Negative = skip. */
function scoreUrl(url: string): number {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return -1;
  }
  if (PATH_BLOCKLIST.test(pathname)) return -1;
  let score = 0;
  for (const { re, score: s } of PATH_KEYWORDS) {
    if (re.test(pathname)) score += s;
  }
  // Prefer shallower paths when scores tie.
  const depth = pathname.split("/").filter(Boolean).length;
  return score > 0 ? score - depth * 0.1 : -1;
}

export type DiscoveryResult = {
  /** Candidate page URLs to crawl, best-first. */
  urls: string[];
  /** Delay to apply between requests (from robots Crawl-delay, with a floor). */
  crawlDelayMs: number;
};

/**
 * Discover candidate contact pages for an origin. Fetches robots.txt,
 * sitemap(s), and llms.txt, combines them with homepage links, then scores
 * and caps the result. `homepageHtml` is the already-fetched homepage.
 */
export async function discoverCandidatePages(args: {
  origin: string;
  homepageHtml: string;
  headers: Record<string, string>;
  max?: number;
  defaultCrawlDelayMs?: number;
  timeoutMs?: number;
}): Promise<DiscoveryResult> {
  const {
    origin,
    homepageHtml,
    headers,
    max = 8,
    defaultCrawlDelayMs = 500,
    timeoutMs = 10000,
  } = args;

  // 1) robots.txt — sitemap pointers + crawl rules.
  const robotsRes = await fetchText(`${origin}/robots.txt`, headers, timeoutMs);
  const robots: RobotsRules = robotsRes?.ok
    ? parseRobots(robotsRes.text)
    : { sitemaps: [], crawlDelayMs: 0, disallow: [] };

  // 2) sitemaps — those declared in robots plus the conventional location.
  const sitemapQueue = Array.from(
    new Set([...robots.sitemaps, `${origin}/sitemap.xml`])
  );
  const sitemapPages: string[] = [];
  let followedIndex = false;
  for (const sm of sitemapQueue.slice(0, 5)) {
    const res = await fetchText(sm, headers, timeoutMs);
    if (!res?.ok) continue;
    const { pages, sitemaps } = parseSitemap(res.text, origin);
    sitemapPages.push(...pages);
    // Follow a sitemap index one level deep (first couple of child sitemaps).
    if (!followedIndex && sitemaps.length > 0) {
      followedIndex = true;
      for (const child of sitemaps.slice(0, 2)) {
        const childRes = await fetchText(child, headers, timeoutMs);
        if (childRes?.ok) sitemapPages.push(...parseSitemap(childRes.text, origin).pages);
      }
    }
  }

  // 3) llms.txt — increasingly published for AI agents.
  const llmsRes = await fetchText(`${origin}/llms.txt`, headers, timeoutMs);
  const llmsPages = llmsRes?.ok ? parseLlmsTxt(llmsRes.text, origin) : [];

  // 4) homepage links.
  const homepageLinks = collectHomepageLinks(homepageHtml, origin);

  // Combine, keep same-origin, respect robots disallow, score, dedupe, cap.
  const originHost = new URL(origin).host;
  const seen = new Set<string>();
  const scored: Array<{ url: string; score: number }> = [];

  for (const url of [...sitemapPages, ...llmsPages, ...homepageLinks]) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    if (u.host !== originHost) continue;
    if (!isPathAllowed(u.pathname, robots.disallow)) continue;

    const normalized = `${u.origin}${u.pathname}`; // drop query/hash for dedupe
    if (seen.has(normalized)) continue;

    const score = scoreUrl(normalized);
    if (score < 0) continue;
    seen.add(normalized);
    scored.push({ url: normalized, score });
  }

  scored.sort((a, b) => b.score - a.score);

  return {
    urls: scored.slice(0, max).map((s) => s.url),
    crawlDelayMs: Math.max(robots.crawlDelayMs, defaultCrawlDelayMs),
  };
}
