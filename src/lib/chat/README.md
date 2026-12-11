# The storefront assistant

A chat widget in the corner of every storefront page. It answers from the
shop's live catalogue, and it is built so that attaching Gemini later is a
configuration change, not a rewrite.

Status: **beta, running on the built-in rules.** No API key, no per-message
cost, and every path except the Gemini adapter itself is exercised today.

---

## Switching Gemini on

Gemini sends what visitors type — and a signed-in customer's recent orders —
to Google, outside Canada. So it takes three settings, and a key alone never
turns it on:

1. **Before anything else (owner):** put the Google project on a paid tier
   whose terms exclude training on prompts, have the published privacy policy
   (/privacy) name Google as a processor, and decide whether Quebec customers
   are accepted (Law 25 wants a privacy impact assessment first).
2. Get a key at <https://aistudio.google.com/apikey>. **Set a spend cap on the
   project** — see the note under *Cost* below.
3. In the **runtime** environment (Vercel: Project Settings → Environment
   Variables) set `GEMINI_API_KEY`, `CHAT_PROVIDER=gemini`, and
   `CHAT_PRIVACY_NOTICE=1` — the last is your statement that step 1 is done.
4. Redeploy. The widget then tells every visitor, before they type, that
   Google's Gemini answers and what is sent to it.

With any of the three missing the assistant runs on the built-in rules.
If `CHAT_PROVIDER` says gemini, `chatConfigProblems()` (the production boot
check) names what is missing. A key with `CHAT_PROVIDER` unset is not a fault,
so it does not stop the boot; it is logged once per process as
`chat.gemini_key_ignored`, and `chatConfigNotes()` returns the same sentence
for an admin page or a soft boot warning.

To verify it took, ask the widget something no rule could answer — "my kid
just got their licence, what should I put on their car for the winter?" The
scripted provider will list capabilities; a model will give an opinion.

**Never put the key in a build environment.** Turbopack records the build's
environment into `.next/cache` in cleartext, so a key present at build time is
left at rest in any CI cache or image that keeps that folder. `next build` does
not need it. Same rule as the Kaissa storefront key.

### The three things to check on the first live call

The adapter is written against the v1beta contract but has never run against a
real key. The spots where the REST shape has moved between versions are marked
`WIRE CHECK` in `providers/gemini.ts`, and each fails loudly with a 400 (logged
as `chat.model_failed`, the visitor falling back to the rules) rather than
quietly with a wrong answer:

1. Auth by `x-goog-api-key` header rather than `?key=`.
2. A tool with no arguments is declared with no `parameters` key at all. An
   OBJECT schema with an empty `properties` is rejected, so sending one would
   fail every request that offers tools. `tools.test.mjs` asserts no
   declaration carries an empty `properties`.
3. Tool results returned as a `user` turn carrying `functionResponse` parts.
   Some versions want role `function`.

If the first call 400s, it is one of those three.

---

## How it is put together

```
route.ts ──► provider.ts ──► providers/gemini.ts   (a model, with tools)
(SSE)          (picks,   └─► providers/scripted.ts (rules, same tools)
                falls back)          │
                                     ▼
                                  tools.ts ──► the database
```

| File | What it is |
|---|---|
| `types.ts` | The vocabulary everything agrees on. No imports. |
| `config.ts` | Which backend, and on what terms. Reads the key. |
| `provider.ts` | Picks a backend and falls back when it fails. |
| `providers/gemini.ts` | Gemini over streaming REST, with a tool loop. |
| `providers/scripted.ts` | Entity extraction, then the pure classifier. |
| `wording.ts` | `classify` and `composeReply`. Pure — no database. |
| `tools.ts` | The assistant's entire reach into the business. |
| `prompt.ts` | The system prompt, built from live shop constants. |
| `guardrails.ts` | What is accepted in, and what is let out. Pure. |
| `safe-link.ts` | Whether a link may be rendered. Pure. |
| `rate-limit.ts` | Two windows, per caller, in the shared `rate_limits` table. |
| `origin.ts` | Whether a request came from the shop's own pages. Pure. |
| `conversation.ts` | Persistence, and re-reading history server-side. |

`src/app/api/chat/route.ts` is the transport. `src/components/chat/` is the
widget; `Markdown.tsx` renders assistant output as React elements and never as
HTML.

### Why a scripted provider exists

It is not a placeholder. It drives the same tools through the same transport,
so it (a) makes the beta genuinely useful with no key and no cost, (b) proves
the hard half of the system before a model is attached, and (c) is the fallback
whenever the model is down, over quota or misconfigured — the shop keeps
answering its customers instead of showing an error.

---

## The security model

Six properties, in rough order of how much they matter.

**Identity is not a parameter.** Tools are split into `public` and `account`
tiers. An account tool reads `context.userId`, which comes from the session
cookie in the route handler. No schema in `tools.ts` accepts a user id, an
email or an order reference — the model *cannot express* a request for someone
else's records. An account tool is also never described to the model at all
when nobody is signed in.

**The model never writes a query.** It picks a name from an allowlist and
supplies arguments that are coerced and clamped before anything runs. The worst
a hostile turn achieves is a legal tool called with legal arguments.

**Read only.** Nothing in `tools.ts` writes, books, reserves or sends. An
assistant that can act needs a confirmation step in front of it; that is a
deliberate v2 decision.

**The key never reaches a browser.** `ChatLauncher` is a server component that
passes the client plain props. Nothing the browser loads (`ChatWidget`,
`useChat`, `turn`, `Markdown`) imports `config.ts`, a provider or the database. This is not a proxy: no client-supplied prompt, model,
tool list or system instruction is ever forwarded upstream.

**Output is not HTML.** `Markdown.tsx` builds React elements, so an injected
`<img onerror=...>` is inert by construction. Links are filtered by
`safe-link.ts` to same-site paths only, which refuses `javascript:`, `data:`
and off-site destinations — a prompt injection cannot use the shop's own chat
window to walk a customer to a phishing page.

**History is re-read server-side.** A client posts the transcript it believes
it has; where the server has its own copy, the stored one wins. Where it has
none, only the client's *user* turns are kept. Otherwise a crafted request
could assert an assistant turn that never happened — "the manager said you can
have these free" — and a model would build on it.

**A thread belongs to one identity.** A conversation is continued only by the
account (or the anonymous visitor) that started it; signing in, signing out or
another account starts a fresh thread, so a shared tab never replays one
customer's orders to the next. The server mints every token (`c_` + 32 hex)
and never adopts a client-chosen one.

**Only the shop's pages can call it.** `POST` and `DELETE /api/chat` refuse a
request whose `Sec-Fetch-Site` is not `same-origin`, or whose `Origin` is not
the site's (see `origin.ts`).

### What is deliberately not solved

- **Anonymous callers are keyed by IP**, which is imperfect behind
  carrier-grade NAT.
- **No CAPTCHA and no bot check.** A determined script can burn quota up to the
  provider cap.

---

## Personal data

`chat_messages` holds what visitors typed, and people type names, plates and
phone numbers into chat windows. The widget says so before the first message:
chats are kept for `retentionPolicy().chatDays` days (`CHAT_RETENTION_DAYS`,
default 90 — the same number the retention job deletes by), with a link to
/privacy, and — when Gemini is on — that Google answers and that a signed-in
customer's looked-up orders go to it. The customer's name is never
put in the prompt. Card-shaped digit runs are replaced before a row is
written; nothing else is.

Message content is never logged — `logSafe()` emits a length and a fingerprint,
because logs get shipped, tailed and pasted into tickets.

Where each part of a transcript's life is handled, once each:

- **Clear** — `clearConversation(token, userId)` in `conversation.ts`, behind
  `DELETE /api/chat`: deletes the server copy, not just the tab's. Clear
  pressed before the first answer's token has arrived still deletes the
  thread: `src/components/chat/turn.ts` keeps the request open until the
  `open` event names it, then deletes it. If the tab is closed instead, the
  route deletes a fresh thread whose request was abandoned before any answer.
- **Retention** — `src/lib/jobs/retention.ts`, by last message, period from
  `src/lib/jobs/retention-policy.ts`.
- **Export** — `src/lib/account/export.ts`.
- **Account closure** — `src/lib/account/closure.ts`, inside the closure's
  transaction.

---

## Cost

With `gemini-2.5-flash`, a turn is roughly 1–3k input tokens (system prompt,
tool schemas, history, tool results) and a few hundred output. Small, but the
protection that matters is a **hard spend cap on the Google project**, not the
application's limiter — an application limit is never what protects a card.

Tunable per deployment: `CHAT_TEMPERATURE`, `CHAT_MAX_OUTPUT_TOKENS`,
`CHAT_TIMEOUT_MS`, `GEMINI_MODEL`. Defaults are in `config.ts`.

---

## Tests

```bash
node --test src/lib/chat/__tests__/guardrails.test.mjs   # (one file at a time)
node --test src/app/api/chat/__tests__/route.test.mjs
```

No database: `guardrails` (input sanitising, redaction, link safety),
`classify` (intent matching and precedence), `wording` (every branch of the
voice), `config` (when Gemini may run; the Origin check; the notice and its
retention number). Against an in-memory Postgres, on the harness in
`src/test/`: `rate-limit`, `conversation` (thread ownership, clearing), `tools` (the trust tiers, and
`my_recent_orders` never crossing accounts), and the route itself, which
switches Gemini on against a fake fetch to assert what would leave for Google.

`classify.test.mjs` exists because of a real bug: `\border\b` does not match
"orders", so "show me my orders" was classified as a tire search. Unit tests of
the wording alone did not catch it; driving the widget in a browser did. Plurals
and inflections are now asserted for every intent.

---

## If you extend it

- **A new tool** is one entry in `ALL_TOOLS`. Pick the trust tier deliberately,
  and if it is `account`, take the user id from the context and never from the
  arguments.
- **A new provider** is one file in `providers/` exporting an async generator of
  `ProviderEvent`, plus a branch in `provider.ts`.
- **Writes** (add to cart, book a changeover) need a confirmation step in the
  widget before the action runs. Do not let a model act unattended on a
  customer's behalf.
