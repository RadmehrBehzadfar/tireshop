"use server";

import { headers } from "next/headers";

import { unsubscribe } from "@/lib/compliance/unsubscribe";
import { log } from "@/lib/platform/log";

import type { UnsubscribeFormState } from "./state";

/**
 * The confirm button on /unsubscribe/[token]. A POST, by construction: server
 * actions cannot be triggered by a link prefetcher or a mail scanner following
 * the URL, which is the whole reason the GET only shows a button.
 *
 * No sign-in, deliberately (CASL: an unsubscribe must work without one). The
 * token is the authority — it can only have come from an email this server
 * sent to that address — and the worst a replay can do is withdraw the same
 * consent again, which writes nothing.
 */
export async function unsubscribeAction(
  _previous: UnsubscribeFormState,
  formData: FormData,
): Promise<UnsubscribeFormState> {
  const token = formData.get("token");
  const everything = formData.get("everything") === "on";

  const requestHeaders = await headers();
  const forwarded = requestHeaders.get("x-forwarded-for");
  const ip = (forwarded ? forwarded.split(",")[0]!.trim() : requestHeaders.get("x-real-ip")) || null;
  const userAgent = requestHeaders.get("user-agent");

  try {
    const result = await unsubscribe(token, { everything, ip, userAgent });
    if (!result.ok) return { status: "invalid" };
    return { status: "done", stopped: result.stopped, alreadyStopped: result.alreadyStopped };
  } catch (error) {
    log.error("compliance.unsubscribe_failed", error, { everything });
    return { status: "error" };
  }
}
