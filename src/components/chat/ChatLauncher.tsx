import { getSession } from "@/lib/auth/session";
import { isChatEnabled, isModelBacked } from "@/lib/chat/config";
import { SUGGESTIONS, greeting } from "@/lib/chat/prompt";
import { CHAT_PRIVACY_HREF } from "@/lib/chat/types";
import { retentionPolicy } from "@/lib/jobs/retention-policy";

import { ChatWidget } from "./ChatWidget";

/**
 * Server-side gate in front of the widget.
 *
 * Three jobs. It keeps the config module — and therefore anything that reads
 * the API key — out of the client bundle entirely: the client component
 * receives plain props and has no idea a key exists. It renders nothing at all
 * when the assistant is switched off, so a deployment with CHAT_PROVIDER=off
 * ships no launcher, no panel and no fetch, rather than a button that
 * apologises when pressed.
 *
 * And it tells the widget WHO is viewing, as an opaque tag, so a sign-in or a
 * sign-out gives a fresh widget: the tag is the React key (a different person
 * never sees the last person's transcript on screen) and it scopes the tab's
 * stored conversation token. The server enforces the same rule on its own —
 * a conversation is only ever continued by the identity that started it — so
 * this is tidiness on the screen, not the security boundary.
 *
 * getSession() is per-request cached, and the storefront layout already reads
 * it, so this costs no extra query.
 */
export async function ChatLauncher() {
  if (!isChatEnabled()) return null;

  const modelBacked = isModelBacked();
  const session = await getSession();
  const viewer = session ? `u${session.id}` : "anon";

  return (
    <ChatWidget
      key={viewer}
      viewer={viewer}
      greeting={greeting(modelBacked)}
      suggestions={SUGGESTIONS}
      modelBacked={modelBacked}
      /* The retention job's own number, so the notice says what is enforced. */
      retentionDays={retentionPolicy().chatDays}
      privacyHref={CHAT_PRIVACY_HREF}
    />
  );
}
