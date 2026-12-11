import "server-only";

import { deliverDue } from "@/lib/email/outbox";
import { log } from "@/lib/platform/log";

import type { JobResult } from "./run";

/**
 * The outbox drain, every minute. deliverDue claims due rows atomically and
 * stops itself inside its own 45-second budget, so this is a thin wrapper
 * whose one job is to make a held outbox LOUD.
 *
 * When the provider refuses the shop's own setup — an unverified sender, the
 * SES sandbox, a revoked key — every email waits, customers' confirmations
 * included, and nothing else in the system will say so. That is logged at
 * ERROR and the run recorded `failed`, so the heartbeat and the error tracker
 * both show it until someone fixes the provider.
 */
export async function emailDeliverJob(): Promise<JobResult> {
  const report = await deliverDue();
  const data = {
    claimed: report.claimed,
    sent: report.sent,
    failed: report.failed,
    dead: report.dead,
    setupRejected: report.setupRejected === true,
  };
  if (report.setupRejected) {
    log.error("email.provider_setup_rejected", undefined, data);
    return {
      status: "failed",
      detail: `provider refused the sender setup; mail is held (claimed ${report.claimed})`,
      data,
    };
  }
  return {
    detail: `claimed ${report.claimed}, sent ${report.sent}, failed ${report.failed}, dead ${report.dead}`,
    data,
  };
}
