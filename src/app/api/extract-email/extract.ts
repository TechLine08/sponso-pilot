import * as cheerio from "cheerio";

export type Contact = { email: string; source: string };

// Basic email regex used for validation and visible-text scanning.
const EMAIL_REGEX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}(?:\.[A-Z]{2,})?/gi;

// Generic role-based local-parts — what's actually useful for outreach,
// preferred over individual first-name addresses.
const ROLE_LOCAL_PARTS = new Set([
  "info", "contact", "contacts", "hello", "hi", "enquiries", "enquiry",
  "inquiries", "press", "media", "pr", "membership", "members", "support",
  "help", "sales", "hr", "jobs", "careers", "recruitment", "admin", "office",
  "general", "mail", "email", "partnerships", "partnership", "sponsor",
  "sponsorship", "marketing", "team", "events",
]);

// A single page yielding more than this many distinct local-parts at the
// org domain is treated as a staff directory, not a list of real contacts.
const DIRECTORY_THRESHOLD = 6;

// Max contacts returned per domain.
const MAX_RESULTS = 5;

const BAD_EMAIL_SUBSTRINGS = [
  "example.com",
  "test.com",
  "mail.acme.com",
  "acme.com",
];

// Known third-party service domains to exclude (analytics, payment, social, CRM, etc.)
const THIRD_PARTY_DOMAINS = [
  "google.com",
  "gmail.com",
  "microsoft.com",
  "msft.com",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "paddle.com",
  "stripe.com",
  "paypal.com",
  "hcaptcha.com",
  "recaptcha.com",
  "wordpress.org",
  "wordpress.com",
  "vgwort.de",
  "facebook.com",
  "twitter.com",
  "linkedin.com",
  "instagram.com",
  "youtube.com",
  "github.com",
  "npmjs.com",
  "cloudflare.com",
  "amazonaws.com",
  "sentry.io",
  "analytics.google.com",
  "googletagmanager.com",
  "doubleclick.net",
  "adservice.google",
  "facebook.net",
  "pinterest.com",
  "tiktok.com",
  "snapchat.com",
  "mailchimp.com",
  "sendgrid.com",
  "mailgun.com",
  "postmarkapp.com",
  "mandrill.com",
  "zendesk.com",
  "intercom.com",
  "drift.com",
  "hubspot.com",
  "salesforce.com",
  "shopify.com",
  "woocommerce.com",
  "bigcommerce.com",
  "squarespace.com",
  "wix.com",
  "typeform.com",
  "formspree.io",
  "form.io",
  "jotform.com",
  "123formbuilder.com",
];

function looksTrashy(email: string) {
  return (
    email.startsWith("u0") || // u003eprivacy@... (escaped HTML)
    email.includes("@2x.") || // bg-info@2x.png (retina image asset)
    email.includes(".png") ||
    email.includes(".jpg") ||
    email.includes(".jpeg") ||
    email.includes(".gif") ||
    email.includes(".webp") ||
    email.includes(".svg") ||
    email.includes("your@email.com")
  );
}

function isThirdPartyEmail(email: string): boolean {
  const emailDomain = email.split("@").pop()?.toLowerCase() || "";
  return THIRD_PARTY_DOMAINS.some(
    (domain) => emailDomain === domain || emailDomain.endsWith(`.${domain}`)
  );
}

function isBad(email: string) {
  const e = email.toLowerCase();
  return BAD_EMAIL_SUBSTRINGS.some((bad) => e.includes(bad));
}

function deobfuscate(raw: string) {
  let s = raw;

  // Common "at"/"dot" obfuscations
  s = s.replace(/\s*\[at\]\s*/gi, "@");
  s = s.replace(/\s*\(at\)\s*/gi, "@");
  s = s.replace(/\s+at\s+/gi, "@");

  s = s.replace(/\s*\[dot\]\s*/gi, ".");
  s = s.replace(/\s*\(dot\)\s*/gi, ".");
  s = s.replace(/\s+dot\s+/gi, ".");

  // HTML entity encoded @ and .
  s = s.replace(/&#64;|&commat;/gi, "@");
  s = s.replace(/&#46;|&period;/gi, ".");

  // zero-width chars
  s = s.replace(/[​-‍﻿]/g, "");

  return s;
}

/**
 * Extract candidate email addresses from a page using a real HTML parser.
 *
 * Priority order:
 *   1. `mailto:` links (highest signal)
 *   2. `data-email` / email-ish attributes
 *   3. Visible text content (scripts/styles/noscript/iframes stripped out)
 */
export function extractEmailsFromHtml(html: string): string[] {
  const emails = new Set<string>();

  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch {
    return [];
  }

  const add = (candidate: string) => {
    const cleaned = deobfuscate(candidate).toLowerCase().trim();
    // Strip trailing punctuation that often gets captured from prose.
    const finalEmail = cleaned.replace(/[.,;:!?)\]]+$/, "");
    if (finalEmail) {
      // Reset stateful regex before each test.
      EMAIL_REGEX.lastIndex = 0;
      if (EMAIL_REGEX.test(finalEmail)) emails.add(finalEmail);
    }
  };

  // 1) mailto: links
  $("a[href^='mailto:']").each((_, el) => {
    const href = $(el).attr("href") || "";
    let raw = href.replace(/^mailto:/i, "").split("?")[0];
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw as-is if it isn't valid percent-encoding
    }
    add(raw);
  });

  // 2) data-email / email-ish attributes
  $("[data-email], [data-contact-email], [data-support-email]").each((_, el) => {
    const attrs = el.type === "tag" ? el.attribs : {};
    for (const key of ["data-email", "data-contact-email", "data-support-email"]) {
      if (attrs[key]) add(attrs[key]);
    }
  });

  // 3) Visible text. Remove non-content elements that frequently hold
  //    third-party service emails so they don't pollute results.
  $("script, style, noscript, iframe").remove();
  const text = deobfuscate($("body").length ? $("body").text() : $.text());
  const matches = text.match(EMAIL_REGEX);
  if (matches) matches.forEach((m) => add(m));

  return Array.from(emails);
}

// --- Domain matching / ranking -------------------------------------------

function brandToken(host: string) {
  return host.replace(/^www\./, "").split(".")[0].toLowerCase();
}

function sameOrgDomain(email: string, host: string) {
  if (!email || !host) return false;

  const cleanHost = host.replace(/^www\./, "").toLowerCase().trim();
  const emailDomain = email.split("@").pop()?.toLowerCase().trim() || "";
  if (!emailDomain || !cleanHost) return false;

  // Exact match (contact@company.com for company.com)
  if (emailDomain === cleanHost) return true;

  // Common mail subdomains (mail.company.com, contact.company.com, ...)
  const mailSubdomains = [
    "mail",
    "email",
    "contact",
    "info",
    "hello",
    "hi",
    "support",
    "sales",
    "business",
    "partnership",
    "sponsor",
    "sponsorship",
    "partners",
    "press",
    "media",
    "marketing",
    "team",
    "hr",
    "careers",
    "jobs",
  ];
  for (const sub of mailSubdomains) {
    if (emailDomain === `${sub}.${cleanHost}`) return true;
  }

  // Any subdomain of the main domain
  if (emailDomain.endsWith(`.${cleanHost}`)) return true;

  // Multi-part TLDs (company.co.uk, company.com.au)
  const hostParts = cleanHost.split(".");
  if (hostParts.length >= 2) {
    const mainDomain = hostParts[0];
    const tld = hostParts.slice(1).join(".");
    const emailParts = emailDomain.split(".");
    if (emailParts.length >= 2) {
      const emailTld = emailParts.slice(-hostParts.length + 1).join(".");
      if (emailTld === tld && emailParts.includes(mainDomain)) return true;
      if (emailTld === tld && emailDomain.includes(`.${mainDomain}.`)) return true;
    }
  }

  return false;
}

function brandMatch(email: string, host: string) {
  const token = brandToken(host);
  if (!token || token.length < 4) return false;
  const emailDomain = email.split("@").pop()?.toLowerCase() || "";
  return emailDomain.includes(token);
}

function isValidEmailFormat(email: string): boolean {
  const emailRegex = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
  if (!emailRegex.test(email)) return false;

  const invalidPatterns = [
    /example\.(com|org|net)/i,
    /test\.(com|org|net)/i,
    /noreply/i,
    /no-reply/i,
    /donotreply/i,
    /@localhost/i,
    /@test/i,
    /\.local$/i,
  ];
  return !invalidPatterns.some((pattern) => pattern.test(email));
}

function isBusinessEmail(email: string): boolean {
  const businessPatterns = [
    /^(contact|info|hello|hi|support|sales|business|partnership|sponsor)/i,
    /@.*\.(com|org|net|co\.|io|ai)$/i,
  ];
  return businessPatterns.some((pattern) => pattern.test(email));
}

function localPart(email: string): string {
  return email.split("@")[0]?.toLowerCase() ?? "";
}

/** True if the address is a generic role inbox (info@, press@, hr@, ...). */
function isRoleBased(email: string): boolean {
  const lp = localPart(email);
  // Also catch dotted/hyphenated role inboxes: "press.team", "hr-uk".
  const head = lp.replace(/[._-].*$/, "");
  return ROLE_LOCAL_PARTS.has(lp) || ROLE_LOCAL_PARTS.has(head);
}

/**
 * Filter, deduplicate, and rank contacts, preserving each email's source page.
 *
 *  1. Drop junk / third-party / invalid addresses; dedupe (first source wins).
 *  2. Directory detection: a single page yielding more than
 *     `directoryThreshold` distinct local-parts is treated as a staff roster —
 *     keep only its role-based addresses, drop the individual-name dump.
 *  3. Apply org-domain filter (strict by default).
 *  4. Rank role-based > org-domain/brand > business, then cap to `maxResults`.
 */
export function selectContacts(
  contacts: Contact[],
  host: string,
  strictDomainMatch: boolean = true,
  maxResults: number = MAX_RESULTS,
  directoryThreshold: number = DIRECTORY_THRESHOLD
): Contact[] {
  // 1) clean + dedupe (first source wins)
  const cleaned: Contact[] = [];
  const seen = new Set<string>();
  for (const c of contacts) {
    const email = c.email
      .toLowerCase()
      .trim()
      .replace(/[.,;:!?)\]]+$/, "");
    if (!email || seen.has(email)) continue;
    if (
      isBad(email) ||
      !isValidEmailFormat(email) ||
      isThirdPartyEmail(email) ||
      looksTrashy(email)
    ) {
      continue;
    }
    seen.add(email);
    cleaned.push({ email, source: c.source });
  }

  // 2) directory/roster pruning, per source page
  const bySource = new Map<string, Contact[]>();
  for (const c of cleaned) {
    const group = bySource.get(c.source);
    if (group) group.push(c);
    else bySource.set(c.source, [c]);
  }
  const survivors: Contact[] = [];
  for (const group of bySource.values()) {
    const distinctLocals = new Set(group.map((g) => localPart(g.email)));
    if (distinctLocals.size > directoryThreshold) {
      survivors.push(...group.filter((g) => isRoleBased(g.email)));
    } else {
      survivors.push(...group);
    }
  }

  // 3) domain filter (strict by default)
  let pool = survivors.filter((c) => sameOrgDomain(c.email, host));
  if (pool.length === 0) {
    if (strictDomainMatch) return [];
    pool = survivors;
  }

  // 4) rank — role-based dominates — then cap
  const score = (e: string) =>
    (isRoleBased(e) ? 100 : 0) +
    (sameOrgDomain(e, host) ? 20 : 0) +
    (brandMatch(e, host) ? 5 : 0) +
    (isBusinessEmail(e) ? 2 : 0);
  pool.sort(
    (a, b) => score(b.email) - score(a.email) || a.email.localeCompare(b.email)
  );
  return pool.slice(0, maxResults);
}
