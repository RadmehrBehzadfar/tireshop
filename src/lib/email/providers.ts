import { demoKind } from "@/lib/platform/demo-mode";

import { demoInboxProvider } from "./demo-inbox";
import "server-only";

import type { EmailCategory, EmailKind } from "@/db/enums";
import { log } from "@/lib/platform/log";
import { isProduction } from "@/lib/platform/settings";

import { signRequest } from "./sigv4";
import { isMailbox, parseAddress } from "./text";

/**
 * The transports that actually deliver mail, chosen with EMAIL_PROVIDER.
 *
 *   log       Development only. Prints one line per message and reports it
 *             sent. Refused in production: "sent" to a log is how a shop goes
 *             a month without noticing no customer got a confirmation.
 *   postmark  Postmark's HTTP API.
 *   ses       Amazon SES v2 SendEmail, signed with SigV4 (./sigv4.ts).
 *
 * All over fetch, no SDKs, each call bounded by a 10-second timeout.
 *
 * ── WHAT NEVER LEAVES THIS FILE ─────────────────────────────────────────────
 * A provider's response body and a recipient's address are never logged and
 * never stored. Provider error messages quote the recipient ("Found inactive
 * addresses: amara@example.ca"), so a failure is reduced to the provider's
 * name, the HTTP status and the provider's error code — enough to act on,
 * nothing to leak. The same reduced string is what email_outbox.last_error
 * holds, and /admin/emails shows it to staff.
 * ────────────────────────────────────────────────────────────────────────────
 */

export type OutgoingEmail = {
  /** email_outbox.id: tagged onto the message so a provider's log can be matched to the row. */
  outboxId: number;
  kind: EmailKind;
  category: EmailCategory;
  to: string;
  subject: string;
  text: string;
  /**
   * Extra message headers, set by the outbox for mail the recipient can turn
   * off: List-Unsubscribe and List-Unsubscribe-Post (RFC 8058). Names and
   * values are the outbox's own, never typed by a person.
   */
  headers?: Record<string, string>;
};

/** Header pairs as both APIs take them, minus anything that could break a header line. */
function headerList(headers: Record<string, string> | undefined): { Name: string; Value: string }[] {
  if (!headers) return [];
  return Object.entries(headers)
    .filter(([name, value]) => /^[A-Za-z0-9-]{1,76}$/.test(name) && !/[\r\n]/.test(value))
    .map(([Name, Value]) => ({ Name, Value }));
}

export type SendResult =
  | { ok: true; messageId: string | null }
  | {
      ok: false;
      /**
       * True when trying again cannot help: the address is invalid or the
       * provider has it on a bounce or complaint suppression list. The row goes
       * straight to `dead` instead of burning five more attempts.
       */
      permanent: boolean;
      /**
       * True when the provider refused the shop's own setup rather than this
       * message: an unverified sender identity, an SES sandbox, a wrong region,
       * a bad key or token, a paused account. Every other message would fail
       * the same way, and the operator can fix it. The drain does not count
       * the attempt, retries after DELIVERY_POLICY.setupRetryMs, stops claiming more rows this
       * run and raises `email.provider_setup_rejected`. Never set together
       * with `permanent`.
       */
      setup?: boolean;
      /** Safe to store and show: provider, status and code only. */
      error: string;
    };

export type EmailProvider = {
  readonly name: string;
  send(email: OutgoingEmail): Promise<SendResult>;
};

export type ProviderName = "log" | "postmark" | "ses";

const TIMEOUT_MS = 10_000;

/**
 * Appended to a stored error when the provider refused the shop's setup, so
 * /admin/emails says so and emailBacklog() can find it. Fixed text, never the
 * provider's own message.
 */
export const SETUP_ERROR_SUFFIX = " (account or sender setup)";

/* ─────────────────────────────────────────────────────────── configuration ── */

function env(name: string): string | null {
  const value = (process.env[name] ?? "").trim();
  return value === "" ? null : value;
}

/** Which provider the environment asks for, or null when it names none (or an unknown one). */
function requestedProvider(): ProviderName | null {
  const explicit = env("EMAIL_PROVIDER");
  if (explicit === "log" || explicit === "postmark" || explicit === "ses") return explicit;
  if (explicit) return null;
  // Unset: development and tests print to the console; production must choose.
  return isProduction() ? null : "log";
}

type Sender = { from: string; replyTo: string | null };

/**
 * EMAIL_FROM and EMAIL_REPLY_TO, validated. In development an unset sender
 * falls back to a placeholder so the log provider has something to print; a
 * real provider never gets a fallback.
 */
function sender(provider: ProviderName): Sender | null {
  const from = parseAddress(env("EMAIL_FROM"));
  const replyToRaw = env("EMAIL_REPLY_TO");
  const replyTo = replyToRaw === null ? null : parseAddress(replyToRaw);
  if (replyToRaw !== null && replyTo === null) return null;

  /* RFC 5322: a display name with a comma, period or other special must be
     quoted, or "BandB Tire, Inc." reads as two recipients. */
  const format = (value: { name: string | null; address: string }) => {
    if (!value.name) return value.address;
    const name = /[()<>[\]:;@\\,."]/.test(value.name) ? `"${value.name}"` : value.name;
    return `${name} <${value.address}>`;
  };

  if (from) return { from: format(from), replyTo: replyTo ? format(replyTo) : null };
  if (provider === "log" && env("EMAIL_FROM") === null) {
    return { from: "dev <dev@localhost.invalid>", replyTo: replyTo ? format(replyTo) : null };
  }
  return null;
}

type SesSettings = { region: string; accessKeyId: string; secretAccessKey: string; sessionToken: string | null };

/**
 * SES credentials come from SES_* variables, NOT the standard AWS_* ones.
 * Vercel reserves AWS_REGION and the AWS_* credential names for its own
 * runtime; reading them would sign with the platform's identity, in whatever
 * region the function happens to run.
 */
function sesSettings(): SesSettings | null {
  const region = env("SES_REGION");
  const accessKeyId = env("SES_ACCESS_KEY_ID");
  const secretAccessKey = env("SES_SECRET_ACCESS_KEY");
  if (!region || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region) || !accessKeyId || !secretAccessKey) return null;
  return { region, accessKeyId, secretAccessKey, sessionToken: env("SES_SESSION_TOKEN") };
}

/** Where the shop's own alerts go, including "this customer email could not be delivered". */
export function shopAlertAddress(): string | null {
  const address = env("SHOP_NOTIFY_EMAIL");
  return address && isMailbox(address) ? address : null;
}

/**
 * Everything about email that would stop mail going out, as sentences an
 * operator can act on. The boot check refuses to start production on any of
 * them; outside production only an explicit, broken setting is reported.
 */
export function emailProblems(): string[] {
  const problems: string[] = [];
  const production = isProduction();
  const explicit = env("EMAIL_PROVIDER");
  const provider = requestedProvider();

  if (explicit && !provider) {
    problems.push(`EMAIL_PROVIDER is "${explicit}", which is not a provider this app has. Use postmark or ses.`);
  } else if (!provider) {
    problems.push(
      "EMAIL_PROVIDER is not set. Without it no email is sent: password resets, order confirmations and the shop's alerts all stay queued. Use postmark or ses.",
    );
  } else if (provider === "log" && production) {
    problems.push(
      "EMAIL_PROVIDER is `log`, which only prints to the server log and is refused in production. Use postmark or ses.",
    );
  }

  if (provider === "postmark" && !env("POSTMARK_SERVER_TOKEN")) {
    problems.push("EMAIL_PROVIDER is postmark but POSTMARK_SERVER_TOKEN is not set.");
  }
  if (provider === "ses" && !sesSettings()) {
    problems.push(
      "EMAIL_PROVIDER is ses but SES_REGION (e.g. ca-central-1), SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY are not all set. The AWS_* names are reserved on Vercel and are not read.",
    );
  }

  const fromRaw = env("EMAIL_FROM");
  if (fromRaw !== null && !parseAddress(fromRaw)) {
    problems.push('EMAIL_FROM is not a valid sender. Use "Shop Name <orders@mail.example.ca>" or a bare address.');
  } else if (fromRaw === null && (production || (provider !== null && provider !== "log"))) {
    problems.push(
      'EMAIL_FROM is not set. Set it to an address on the verified sending domain, e.g. "Shop Name <orders@mail.example.ca>".',
    );
  }
  const replyTo = env("EMAIL_REPLY_TO");
  if (replyTo !== null && !parseAddress(replyTo)) {
    problems.push("EMAIL_REPLY_TO is set but is not a valid address.");
  }

  if (production && !shopAlertAddress()) {
    problems.push(
      "SHOP_NOTIFY_EMAIL is not set to a valid address. Payment, integration and undeliverable-email alerts have nowhere to go.",
    );
  }
  return problems;
}

/* ────────────────────────────────────────────────────────────── transports ── */

/** A fetch that cannot hang a request or a cron run. Throws only on network failure or timeout. */
async function post(url: string, headers: Record<string, string>, body: string): Promise<Response> {
  return await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
}

/** Reads a JSON body without trusting it to be JSON. Never logged. */
async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json();
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A network failure or timeout, reduced to its kind. Retryable. */
function networkFailure(provider: string, error: unknown): SendResult {
  const name = error instanceof Error ? error.name : "Error";
  return { ok: false, permanent: false, error: `${provider}: ${name === "TimeoutError" ? "timed out" : `network error (${name})`}` };
}

function logProvider(): EmailProvider {
  return {
    name: "log",
    send(email) {
      /* One line, and never a body or a recipient: an auth email's body is a
         working reset link, and a customer's address is personal data. */
      log.info("email.log_provider", {
        outboxId: email.outboxId,
        kind: email.kind,
        category: email.category,
        subjectLength: email.subject.length,
        bodyLength: email.text.length,
      });
      return Promise.resolve({ ok: true, messageId: `log-${email.outboxId}` });
    },
  };
}

/**
 * Reads a provider's error message in memory, to classify it, and nothing
 * else: the text often quotes the recipient, so it is never returned, logged
 * or stored.
 */
function messageOf(json: Record<string, unknown>): string {
  for (const key of ["Message", "message"]) {
    const value = json[key];
    if (typeof value === "string") return value.slice(0, 2_000);
  }
  return "";
}

/**
 * Postmark error codes that mean "this address will never take this message":
 * 300 invalid request (a malformed recipient address; one naming the From or
 * Reply-To header is the shop's setup instead), 406 inactive recipient (hard
 * bounce, spam complaint or manual suppression).
 */
const POSTMARK_PERMANENT = new Set([300, 406]);

/**
 * Postmark error codes that are the shop's account, not the message:
 * 10 bad or missing server token, 400 sender signature not found, 401 sender
 * signature not confirmed, 405 account out of credits, 412 account pending
 * approval, 1235 message stream not found.
 */
const POSTMARK_SETUP = new Set([10, 400, 401, 405, 412, 1235]);

/** How a Postmark refusal is handled. Exported for the test suite. */
export function classifyPostmark(status: number, code: number | null, message: string): { permanent: boolean; setup: boolean } {
  if (status === 401 || status === 403 || (code !== null && POSTMARK_SETUP.has(code))) return { permanent: false, setup: true };
  if (status === 422 && code === 300 && /\b(from|reply-?to)\b/i.test(message)) return { permanent: false, setup: true };
  return { permanent: status === 422 && code !== null && POSTMARK_PERMANENT.has(code), setup: false };
}

function postmarkProvider(token: string, from: Sender): EmailProvider {
  return {
    name: "postmark",
    async send(email) {
      const headers = headerList(email.headers);
      const body = JSON.stringify({
        From: from.from,
        To: email.to,
        ...(from.replyTo ? { ReplyTo: from.replyTo } : {}),
        Subject: email.subject,
        TextBody: email.text,
        ...(headers.length > 0 ? { Headers: headers } : {}),
        MessageStream: "outbound",
        Tag: email.kind,
        Metadata: { outbox_id: String(email.outboxId), kind: email.kind },
        // No tracking pixels or rewritten links: nothing this shop sends needs them.
        TrackOpens: false,
        TrackLinks: "None",
      });

      let response: Response;
      try {
        response = await post(
          "https://api.postmarkapp.com/email",
          { Accept: "application/json", "Content-Type": "application/json", "X-Postmark-Server-Token": token },
          body,
        );
      } catch (error) {
        return networkFailure("postmark", error);
      }

      const json = await jsonOf(response);
      const code = typeof json.ErrorCode === "number" ? json.ErrorCode : null;
      if (response.ok && (code === 0 || code === null)) {
        return { ok: true, messageId: typeof json.MessageID === "string" ? json.MessageID : null };
      }
      const { permanent, setup } = classifyPostmark(response.status, code, messageOf(json));
      return {
        ok: false,
        permanent,
        ...(setup ? { setup: true } : {}),
        error: `postmark: HTTP ${response.status}${code !== null ? ` code ${code}` : ""}${setup ? SETUP_ERROR_SUFFIX : ""}`,
      };
    },
  };
}

/**
 * SES v2 exceptions that are the shop's account, not the message. A paused or
 * suspended account, an unverified MAIL FROM domain, a missing configuration
 * set, or credentials SES does not accept.
 */
const SES_SETUP = new Set([
  "SendingPausedException",
  "AccountSuspendedException",
  "MailFromDomainNotVerifiedException",
  "NotFoundException",
  "AccessDeniedException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "SignatureDoesNotMatch",
  "IncompleteSignature",
  "InvalidClientTokenId",
  "ExpiredTokenException",
  "MissingAuthenticationToken",
]);

/**
 * SES answers MessageRejected for "Email address is not verified. The
 * following identities failed the check in region …" — an unverified From
 * identity, the wrong SES_REGION, or a sandboxed account sending to anyone not
 * on its verified list. None of that is the customer's address, and all of it
 * is the operator's to fix.
 */
const SES_IDENTITY_MESSAGE = /not verified|identit(y|ies)|sandbox|failed the check|sending (is )?paused|not authori[sz]ed/i;

/**
 * An address SES cannot parse. The sender and reply-to are validated at boot
 * (emailProblems), so a syntax refusal at send time is about the recipient.
 */
const SES_BAD_ADDRESS_MESSAGE = /illegal address|invalid (recipient |destination |to |email )*address|missing final '@|local address contains|domain (contains|ends|starts) with/i;

/**
 * How an SES refusal is handled. Exported for the test suite.
 *
 * Permanent only for a malformed recipient address, recognised by its message.
 * MessageRejected is NOT permanent by name: SES uses it for setup mistakes the
 * operator fixes in minutes, and treating it as final killed every queued
 * order confirmation on its first attempt. In SES v2 a suppressed or bouncing
 * recipient is accepted and bounces later, so there is no synchronous
 * "this recipient is gone" to act on here. Everything else — throttling, 5xx,
 * an unexplained 400 — retries on the backoff schedule.
 */
export function classifySes(status: number, type: string, message: string): { permanent: boolean; setup: boolean } {
  if (status === 401 || status === 403 || SES_SETUP.has(type)) return { permanent: false, setup: true };
  if (type === "MessageRejected" && SES_IDENTITY_MESSAGE.test(message)) return { permanent: false, setup: true };
  if (status === 400 && (type === "MessageRejected" || type === "BadRequestException") && SES_BAD_ADDRESS_MESSAGE.test(message)) {
    return { permanent: true, setup: false };
  }
  return { permanent: false, setup: false };
}

/** RFC 2047 for a non-ASCII display name; SES rejects raw UTF-8 in the From header. */
function sesAddress(value: string): string {
  const parsed = parseAddress(value);
  if (!parsed || !parsed.name || /^[\x20-\x7e]*$/.test(parsed.name)) return value;
  return `=?UTF-8?B?${Buffer.from(parsed.name, "utf8").toString("base64")}?= <${parsed.address}>`;
}

function sesProvider(settings: SesSettings, from: Sender): EmailProvider {
  const url = `https://email.${settings.region}.amazonaws.com/v2/email/outbound-emails`;
  return {
    name: "ses",
    async send(email) {
      const configurationSet = env("SES_CONFIGURATION_SET");
      const messageHeaders = headerList(email.headers);
      const body = JSON.stringify({
        FromEmailAddress: sesAddress(from.from),
        Destination: { ToAddresses: [email.to] },
        ...(from.replyTo ? { ReplyToAddresses: [sesAddress(from.replyTo)] } : {}),
        Content: {
          Simple: {
            Subject: { Data: email.subject, Charset: "UTF-8" },
            Body: { Text: { Data: email.text, Charset: "UTF-8" } },
            // SES v2 Message.Headers: custom headers on a Simple message.
            ...(messageHeaders.length > 0 ? { Headers: messageHeaders } : {}),
          },
        },
        EmailTags: [
          { Name: "outbox_id", Value: String(email.outboxId) },
          { Name: "kind", Value: email.kind },
        ],
        ...(configurationSet ? { ConfigurationSetName: configurationSet } : {}),
      });

      const signed = signRequest(
        { method: "POST", url, headers: { "content-type": "application/json" }, body },
        {
          region: settings.region,
          service: "ses",
          credentials: {
            accessKeyId: settings.accessKeyId,
            secretAccessKey: settings.secretAccessKey,
            sessionToken: settings.sessionToken,
          },
        },
      );
      // fetch sets Host itself and refuses to be told.
      const headers = { ...signed.headers };
      delete headers.host;

      let response: Response;
      try {
        response = await post(url, headers, body);
      } catch (error) {
        return networkFailure("ses", error);
      }

      const json = await jsonOf(response);
      if (response.ok) {
        return { ok: true, messageId: typeof json.MessageId === "string" ? json.MessageId : null };
      }
      /* The exception name arrives in a header, or as __type / code in the
         body, depending on the endpoint's mood. Only the name is kept. */
      /* x-amzn-errortype is "Name:namespace-url"; a body __type is
         "namespace#Name". Either way, only the bare name survives. */
      const header = response.headers.get("x-amzn-errortype");
      const bodyType = typeof json.__type === "string" ? json.__type : typeof json.code === "string" ? json.code : "";
      const type = header ? header.split(":")[0] : (bodyType.split("#").pop() ?? "");
      const safeType = /^[A-Za-z]{1,80}$/.test(type) ? type : "";
      const { permanent, setup } = classifySes(response.status, safeType, messageOf(json));
      return {
        ok: false,
        permanent,
        ...(setup ? { setup: true } : {}),
        error: `ses: HTTP ${response.status}${safeType ? ` ${safeType}` : ""}${setup ? SETUP_ERROR_SUFFIX : ""}`,
      };
    },
  };
}

/* ────────────────────────────────────────────────────────────── selection ── */

let override: EmailProvider | null = null;

/**
 * Replace the configured provider. For the test suite (a fake that records
 * what it was handed) and nothing else; `null` restores the environment's
 * choice.
 */
export function useEmailProvider(next: EmailProvider | null): void {
  override = next;
}

/**
 * The provider this process sends through, or null when email is not
 * configured well enough to send. Null is not an error at the call site: the
 * row stays queued, and emailProblems() has already said why at boot.
 */
export function emailProvider(): EmailProvider | null {
  if (override) return override;

  /* A demo with no provider chosen keeps its mail for /demo/inbox
     (./demo-inbox.ts) rather than printing it to a log nobody can read. */
  if (!env("EMAIL_PROVIDER") && demoKind()) return demoInboxProvider();

  const name = requestedProvider();
  if (!name) return null;
  if (name === "log") return isProduction() ? null : logProvider();

  const from = sender(name);
  if (!from) return null;

  if (name === "postmark") {
    const token = env("POSTMARK_SERVER_TOKEN");
    return token ? postmarkProvider(token, from) : null;
  }
  const settings = sesSettings();
  return settings ? sesProvider(settings, from) : null;
}
