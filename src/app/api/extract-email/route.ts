import { NextResponse } from "next/server";
import { extractEmailsFromHtml, selectContacts } from "./extract";
import {
  detectContactPortal,
  discoverCandidatePages,
  fetchText,
  findCrossOriginContactLink,
  makeBrowserHeaders,
  pickBestPortal,
  sleep,
} from "./discovery";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function normaliseOrigin(input: string) {
  let d = input.trim();
  if (!d) return null;
  if (!/^https?:\/\//i.test(d)) d = "https://" + d;
  try {
    const u = new URL(d);
    return u.origin;
  } catch {
    return null;
  }
}

type Contact = { email: string; source: string; note?: string };
type ResultRow = { domain: string; companyName?: string; contacts: Contact[] };

export async function POST(req: Request) {
  try {
    let body: { domains?: unknown; strictDomainMatch?: boolean } = {};
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid JSON in request body" },
        { status: 400 }
      );
    }

    const { domains, strictDomainMatch = true } = body;

    if (!Array.isArray(domains) || domains.length === 0) {
      return NextResponse.json(
        { ok: false, error: "No domains provided." },
        { status: 400 }
      );
    }

    const results: ResultRow[] = [];
    const queue = [...domains];
    const CONCURRENCY = Math.min(2, domains.length); // polite across domains

    async function processOne(raw: string) {
      const origin = normaliseOrigin(raw);
      if (!origin) {
        results.push({ domain: raw, contacts: [] });
        return;
      }

      try {
        const headers = makeBrowserHeaders(origin);

        // 1) Fetch homepage.
        const home = await fetchText(origin, headers, 15000);
        if (home === null) {
          results.push({
            domain: origin,
            contacts: [{ email: "", source: origin, note: "unreachable" }],
          });
          return;
        }
        if (home.status === 403) {
          results.push({
            domain: origin,
            contacts: [{ email: "", source: origin, note: "forbidden" }],
          });
          return;
        }
        if (!home.ok) {
          results.push({
            domain: origin,
            contacts: [{ email: "", source: origin, note: "unreachable" }],
          });
          return;
        }

        const html = home.text;

        // Record final origin after redirects (matters for brand/host logic).
        let finalOrigin = origin;
        try {
          finalOrigin = new URL(home.url).origin;
        } catch {}
        const host = new URL(finalOrigin).hostname;

        console.log(
          "[EMAIL EXTRACT]",
          "URL:", origin,
          "STATUS:", home.status,
          "FINAL URL:", finalOrigin,
          "HTML length:", html.length
        );

        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const companyName = titleMatch?.[1]?.trim();

        // 2) Smart page discovery (robots.txt / sitemap.xml / llms.txt / links).
        const { urls, crawlDelayMs } = await discoverCandidatePages({
          origin: finalOrigin,
          homepageHtml: html,
          headers,
        });

        console.log(
          "[EMAIL EXTRACT]",
          finalOrigin,
          "CANDIDATES:", urls.length,
          "CRAWL DELAY:", crawlDelayMs,
          urls
        );

        // 3) Extract from homepage + each discovered (same-origin) page.
        const all: Contact[] = extractEmailsFromHtml(html).map((email) => ({
          email,
          source: finalOrigin,
        }));

        // Collect contact-form / support-portal candidates across the pages we
        // see, so we can label results that turn up no extractable email.
        const portalCandidates: Array<string | null> = [
          detectContactPortal(html, finalOrigin),
        ];

        for (const url of urls) {
          await sleep(crawlDelayMs); // polite delay between requests
          const page = await fetchText(url, headers, 10000);
          if (!page?.ok) continue;
          for (const email of extractEmailsFromHtml(page.text)) {
            all.push({ email, source: url });
          }
          portalCandidates.push(detectContactPortal(page.text, url));
        }

        // 4) Exactly ONE cross-origin hop: if the homepage links out to a
        //    contact/support/help destination on another host, follow it once
        //    (one extra fetch, no recursion) and extract from that page only.
        const hopContacts: Contact[] = [];
        const crossLink = findCrossOriginContactLink(html, finalOrigin);
        if (crossLink) {
          portalCandidates.push(crossLink);
          await sleep(crawlDelayMs);
          const page = await fetchText(crossLink, headers, 10000);
          if (page?.ok) {
            for (const email of extractEmailsFromHtml(page.text)) {
              hopContacts.push({ email, source: crossLink });
            }
            portalCandidates.push(detectContactPortal(page.text, page.url || crossLink));
          }
        }

        const portalUrl = pickBestPortal(portalCandidates);

        console.log(
          "[EMAIL EXTRACT]",
          finalOrigin,
          "CANDIDATES(same-origin):", urls.length,
          "CROSS-ORIGIN HOP:", crossLink ?? "(none)",
          "HOPS:", crossLink ? 1 : 0,
          "PORTAL:", portalUrl ?? "(none)"
        );

        // Prefer same-origin org contacts; fall back to the one-hop page's
        // emails (the site itself directed us there, so don't require an exact
        // domain match) before giving up.
        let selected = selectContacts(all, host, strictDomainMatch);
        if (selected.length === 0 && hopContacts.length > 0) {
          selected = selectContacts(hopContacts, host, false);
        }

        console.log(
          "[EMAIL EXTRACT]",
          finalOrigin,
          "RAW count:", all.length + hopContacts.length,
          "SELECTED count:", selected.length,
          "SELECTED:", selected.map((c) => c.email)
        );

        if (selected.length === 0) {
          const note = portalUrl
            ? `Contact via support portal: ${portalUrl}`
            : "no email mentioned";
          results.push({
            domain: finalOrigin,
            companyName,
            contacts: [{ email: "", source: finalOrigin, note }],
          });
          return;
        }

        results.push({ domain: finalOrigin, companyName, contacts: selected });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error processing ${origin}:`, msg);
        results.push({ domain: origin, contacts: [] });
      }
    }

    async function worker() {
      while (queue.length > 0) {
        const d = queue.shift();
        if (!d) continue;
        try {
          await processOne(d);
        } catch (workerError: unknown) {
          const msg =
            workerError instanceof Error ? workerError.message : String(workerError);
          console.error("Worker error processing domain:", msg);
        }
      }
    }

    const workers = Array.from({ length: CONCURRENCY }, () => worker());
    await Promise.all(workers).catch((err) => {
      console.error("Worker pool error:", err);
    });

    return NextResponse.json({ ok: true, results });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error("Extract email error:", e);
    return NextResponse.json({ ok: false, error: msg }, { status: 500 });
  }
}
