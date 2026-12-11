import { NextResponse, type NextRequest } from "next/server";

import { unsubscribe } from "@/lib/compliance/unsubscribe";
import { log } from "@/lib/platform/log";

/**
 * RFC 8058 one-click unsubscribe: the target of the List-Unsubscribe header,
 * which lets Gmail, Outlook and Apple Mail show their own "Unsubscribe" button.
 *
 * The mail client POSTs `List-Unsubscribe=One-Click` here with no cookies and
 * no page in between, so this acts at once and answers with a status only.
 * GET never acts: the RFC exists precisely so that fetching the URL (as every
 * scanner does) unsubscribes nobody. A person who opens it in a browser is
 * sent to the confirm page instead.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

function callerIp(request: NextRequest): string | null {
  const forwarded = request.headers.get("x-forwarded-for");
  const ip = forwarded ? forwarded.split(",")[0]!.trim() : request.headers.get("x-real-ip");
  return ip ? ip.slice(0, 64) : null;
}

/* Larger than any real one-click body by two orders of magnitude. */
const MAX_BODY_BYTES = 4096;

/**
 * The `List-Unsubscribe` field of the POST body, or null. RFC 8058 s.3.1 says
 * the mailbox provider SHOULD send it as multipart/form-data and MAY send it
 * urlencoded, so both are read; reading only one would turn a real
 * unsubscribe from the other kind of client into a 400.
 */
async function oneClickField(request: NextRequest): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  try {
    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) return null;
    const type = request.headers.get("content-type") ?? "";
    if (/^multipart\/form-data/i.test(type)) {
      const form = await new Response(body, { headers: { "content-type": type } }).formData();
      const value = form.get("List-Unsubscribe");
      return typeof value === "string" ? value.trim() : null;
    }
    return new URLSearchParams(body.trim()).get("List-Unsubscribe");
  } catch {
    return null; // an unreadable or malformed body is treated like a missing one
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;

  if ((await oneClickField(request)) !== "One-Click") {
    return NextResponse.json({ error: "Expected List-Unsubscribe=One-Click." }, { status: 400, headers: NO_STORE });
  }

  try {
    const result = await unsubscribe(token, { ip: callerIp(request), userAgent: request.headers.get("user-agent") });
    if (!result.ok) return NextResponse.json({ error: "Unknown link." }, { status: 404, headers: NO_STORE });
    return new NextResponse(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    log.error("compliance.one_click_unsubscribe_failed", error);
    return NextResponse.json({ error: "Try again." }, { status: 503, headers: NO_STORE });
  }
}

export async function GET(request: NextRequest, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;
  const response = NextResponse.redirect(new URL(`/unsubscribe/${encodeURIComponent(token)}`, request.url), 303);
  for (const [name, value] of Object.entries(NO_STORE)) response.headers.set(name, value);
  return response;
}
