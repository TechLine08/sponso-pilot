"use client";

/**
 * Status indicator shown next to an extracted contact's email field.
 *
 * Behaviour (driven by the email value + the backend `note`):
 *  - non-empty but malformed address  -> red "Invalid email" (a real error)
 *  - valid address                    -> nothing
 *  - empty + "Contact via support portal: <url>" -> amber badge, URL linked
 *  - empty + any other note/status    -> muted, non-error label
 *
 * This does NOT touch the editable `notes` field — it's a separate, read-only
 * visual cue.
 */

const PORTAL_PREFIX = "Contact via support portal:";

function isValidEmailFormat(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
}

// Map a backend note/status string to a friendly, muted label.
function statusLabel(note: string): string {
  switch (note) {
    case "no email mentioned":
      return "No email found";
    case "unreachable":
      return "Site unreachable";
    case "forbidden":
      return "Blocked by site";
    case "timeout":
      return "Timed out";
    default:
      return note || "No email found";
  }
}

export function EmailStatus({ email, note }: { email: string; note?: string }) {
  const trimmed = email.trim();

  // A real malformed address (scraper-returned or hand-edited) — the only error case.
  if (trimmed) {
    if (!isValidEmailFormat(trimmed)) {
      return (
        <div className="mt-1 text-xs text-rose-600 dark:text-rose-300">
          Invalid email
        </div>
      );
    }
    return null; // valid address — no indicator
  }

  // Empty email — classify by note.
  const n = (note ?? "").trim();

  if (n.startsWith(PORTAL_PREFIX)) {
    const url = n.slice(PORTAL_PREFIX.length).trim();
    return (
      <div className="mt-1 text-xs text-amber-700 dark:text-amber-300">
        Contact via support portal:{" "}
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:no-underline break-all"
          >
            {url}
          </a>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-1 text-xs text-slate-400 dark:text-slate-500">
      {statusLabel(n)}
    </div>
  );
}
