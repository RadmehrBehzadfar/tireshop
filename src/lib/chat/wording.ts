import { CATEGORIES } from "@/components/shop/categories";
import { SHOP } from "@/components/shop/shop-info";

import type { ToolResult } from "./types";

/**
 * How the scripted assistant words an answer.
 *
 * Split out from the provider so it can be tested without a database: this
 * module touches only two client-safe constant files, so every branch of the
 * assistant's voice is exercisable as a pure function. The provider decides
 * what to look up; this decides what to say about what came back.
 */

export type VehicleGuess = { year: number | null; make: string; model: string };

export type TurnPlan =
  | { kind: "orders" }
  | { kind: "sign-in-first" }
  | { kind: "shop" }
  | { kind: "services"; wantsStorage: boolean }
  | { kind: "fitment"; vehicle: VehicleGuess }
  | { kind: "search"; size: string | null; category: string | null; budget: number | null }
  | { kind: "greeting" }
  | { kind: "unknown" };

/* ──────────────────────────────────────────────────────── classification ── */

/** What extraction found in the turn. The vehicle needs a database; the rest do not. */
export type Entities = {
  vehicle: VehicleGuess | null;
  size: string | null;
  category: string | null;
  budget: number | null;
};

const asks = (text: string, ...patterns: RegExp[]) => patterns.some((pattern) => pattern.test(text));

/**
 * Decide what a turn is about, given the entities already pulled out of it.
 *
 * Pure, and separated from extraction for one reason: finding a vehicle needs
 * the fitment table, and intent matching is where the subtle bugs live. A
 * browser test caught `\border\b` failing to match "orders" — plural — and
 * silently answering an account question with a tire search. That class of
 * mistake belongs in a unit test, so this function has to be reachable
 * without a database.
 *
 * Ordered most specific first. An order question that mentions a tire size is
 * still an order question; a storage question that names a car is still a
 * storage question.
 */
export function classify(text: string, signedIn: boolean, entities: Entities): TurnPlan {
  const lower = text.toLowerCase();

  /* Every one of these takes an optional plural or gerund. English does not
     stop at the stem, and `\b` does not either. */
  if (
    asks(
      lower,
      /\borders?\b/,
      /\bordered\b/,
      /\bmy purchases?\b/,
      /\btrack(ing)?\b/,
      /\bwhere('?s| is)? my\b/,
      /\bdelivery\b/,
    )
  ) {
    return signedIn ? { kind: "orders" } : { kind: "sign-in-first" };
  }

  if (
    asks(
      lower,
      /\bhours?\b/,
      /\bopen(ing)?\b/,
      /\bclosed?\b/,
      /\bwhere are you\b/,
      /\baddress\b/,
      /\blocations?\b/,
      /\bdirections?\b/,
      /\bphone\b/,
      /\bcall you\b/,
      /\bhow do i (get|reach|find) (to )?you\b/,
    )
  ) {
    return { kind: "shop" };
  }

  const wantsStorage = asks(
    lower,
    /\bstor(e|es|age|ing)\b/,
    /\bchangeovers?\b/,
    /\bswaps?\b/,
    /\bswapping\b/,
    /\bracks?\b/,
  );
  if (
    wantsStorage ||
    asks(
      lower,
      /\bmount(ing|ed)?\b/,
      /\bbalanc(e|ed|ing)\b/,
      /\bfit(ting|ted)?\b/,
      /\binstall(ation|ing|ed)?\b/,
      /\btpms\b/,
    )
  ) {
    return { kind: "services", wantsStorage };
  }

  if (entities.vehicle) return { kind: "fitment", vehicle: entities.vehicle };

  const shopping =
    entities.size !== null ||
    entities.category !== null ||
    asks(
      lower,
      /\btires?\b/,
      /\bprices?\b/,
      /\bcosts?\b/,
      /\bcheap(er|est)?\b/,
      /\bstock\b/,
      /\bbuy\b/,
      /\bshow me\b/,
      /\brecommend\b/,
      /\bhow much\b/,
    );
  if (shopping) {
    return { kind: "search", size: entities.size, category: entities.category, budget: entities.budget };
  }

  if (asks(lower, /^(hi|hey|hello|yo|good (morning|afternoon|evening))\b/)) {
    return { kind: "greeting" };
  }

  return { kind: "unknown" };
}

/** Which tool a plan needs, if any. */
export function toolForPlan(plan: TurnPlan): { name: string; args: Record<string, unknown> } | null {
  switch (plan.kind) {
    case "orders":
      return { name: "my_recent_orders", args: {} };
    case "shop":
      return { name: "shop_details", args: {} };
    case "services":
      return { name: "service_pricing", args: {} };
    case "fitment":
      return {
        name: "fitment_lookup",
        args: {
          ...(plan.vehicle.year !== null ? { year: plan.vehicle.year } : {}),
          make: plan.vehicle.make,
          model: plan.vehicle.model,
        },
      };
    case "search":
      return {
        name: "search_tires",
        args: {
          ...(plan.size ? { size: plan.size } : {}),
          ...(plan.category ? { category: plan.category } : {}),
          ...(plan.budget ? { maxPriceEach: plan.budget } : {}),
          inStockOnly: true,
        },
      };
    default:
      return null;
  }
}

type TireLike = {
  name: string;
  size: string;
  priceEach: string;
  priceSetOfFour: string;
  stock: string;
  promotion: string | null;
  href: string;
};

function listTires(tires: TireLike[]): string {
  return tires
    .map((tire) => {
      const promo = tire.promotion ? ` — ${tire.promotion}` : "";
      return `- [${tire.name}](${tire.href}) · ${tire.size} · ${tire.priceEach} each, ${tire.priceSetOfFour} for four · ${tire.stock}${promo}`;
    })
    .join("\n");
}

function capabilities(signedIn: boolean): string {
  return [
    "I can help with:",
    "- **What fits your car** — give me the year, make and model",
    "- **Tires in a size** — read it off the sidewall, like 225/65R17",
    "- **Prices and stock** — winter, all-season, all-weather, touring, performance, all-terrain",
    "- **Storage and fitting costs**",
    "- **Hours and directions**",
    signedIn ? "- **Your orders**" : "",
    "",
    `Anything I can't answer, the shop is on ${SHOP.phone}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function categoryLabelFor(slug: string | null): string | null {
  if (!slug) return null;
  return CATEGORIES.find((category) => category.slug === slug)?.label.toLowerCase() ?? null;
}

/** Turn a plan plus whatever the tool returned into the reply. */
export function composeReply(plan: TurnPlan, result: ToolResult | null, signedIn: boolean): string {
  switch (plan.kind) {
    case "sign-in-first":
      return "I can look your orders up once you're signed in — [sign in here](/login) and ask me again. If you ordered as a guest, your confirmation email has the reference on it.";

    case "orders": {
      const data = result?.data as
        | { orders?: { reference: string; status: string; placed: string; total: string }[] }
        | undefined;
      if (!result?.ok || !data?.orders?.length) {
        return "There are no orders on your account yet. Once you place one it'll show up in [your orders](/account/orders).";
      }
      const lines = data.orders
        .map((order) => `- **${order.reference}** · ${order.placed} · ${order.total} · ${order.status}`)
        .join("\n");
      return `Here's what's on your account:\n\n${lines}\n\nFull detail is in [your orders](/account/orders).`;
    }

    case "shop": {
      const data = result?.data as
        | { address: string; phone: string; hours: { days: string; open: string }[]; serviceArea: string }
        | undefined;
      if (!data) return `We're at ${SHOP.street}, ${SHOP.city}. Phone ${SHOP.phone}.`;
      const hours = data.hours.map((entry) => `- ${entry.days}: ${entry.open}`).join("\n");
      return `**${data.address}**\nPhone ${data.phone}\n\n${hours}\n\nWe cover ${data.serviceArea}.`;
    }

    case "services": {
      const data = result?.data as { services?: { name: string; price: string; per: string }[] } | undefined;
      if (!data?.services?.length) {
        return `Give the shop a ring on ${SHOP.phone} and they'll price that up for you.`;
      }
      const relevant = plan.wantsStorage
        ? data.services.filter((service) => /storage|changeover|swap/i.test(service.name))
        : data.services.filter((service) => /mount|balanc|install|fit|tpms|valve/i.test(service.name));
      const shown = (relevant.length > 0 ? relevant : data.services).slice(0, 5);
      const lines = shown.map((service) => `- **${service.name}** — ${service.price} ${service.per}`).join("\n");
      const tail = plan.wantsStorage
        ? "\n\nHow it works is on the [storage page](/storage): we wash them, bag them, log them to a bay, and they're at the bay when you book your next changeover."
        : "\n\nThe full list is on [services](/services).";
      return `${lines}\n\nPrices exclude HST.${tail}`;
    }

    case "fitment": {
      const data = result?.data as
        | {
            vehicle?: { year: number; make: string; model: string };
            fitments?: { position: string; size: string; stockedCount: number; tires: TireLike[] }[];
          }
        | undefined;
      if (!result?.ok || !data?.fitments?.length) {
        const named = [plan.vehicle.year, plan.vehicle.make, plan.vehicle.model].filter(Boolean).join(" ");
        return `I don't have a ${named} in the fitment table. Read the size off the tire sidewall or the sticker in the driver's door jamb — it looks like 225/65R17 — and I'll take it from there. You can also search by vehicle on the [fitment page](/fitment).`;
      }
      const found = data.vehicle;
      const blocks = data.fitments.map((fitment) => {
        const label =
          fitment.position === "all" ? `**${fitment.size}**` : `**${fitment.size}** (${fitment.position})`;
        if (fitment.tires.length === 0) {
          return `${label} — nothing on the shelf in that size right now. The shop can order it in.`;
        }
        return `${label} — ${fitment.stockedCount} in stock:\n${listTires(fitment.tires)}`;
      });
      return `A ${found?.year} ${found?.make} ${found?.model} runs:\n\n${blocks.join("\n\n")}`;
    }

    case "search": {
      const data = result?.data as
        | { matched?: number; tires?: TireLike[]; error?: string; received?: string }
        | undefined;
      if (data?.error === "unparseable_size") {
        return `I couldn't read "${data.received}" as a tire size. They look like **225/65R17** — three digits, slash, two digits, R, two digits. It's moulded into the sidewall.`;
      }
      const describe = [
        plan.budget ? `under $${plan.budget} each` : null,
        categoryLabelFor(plan.category),
        plan.size ? `in ${plan.size}` : null,
      ]
        .filter(Boolean)
        .join(" ");
      if (!result?.ok || !data?.tires?.length) {
        return `Nothing on the shelf ${describe || "matching that"} at the moment. Try the [full catalogue](/tires) — there may be something close — or the shop can order a size in; give them a ring on ${SHOP.phone}.`;
      }
      const count = data.matched ?? data.tires.length;
      const trimmed = count > data.tires.length ? `, here are ${data.tires.length}` : "";
      return `${count} ${count === 1 ? "tire" : "tires"} ${describe || "in stock"}${trimmed}:\n\n${listTires(
        data.tires,
      )}\n\nAll prices exclude HST and the eco fee. [Browse everything](/tires).`;
    }

    case "greeting":
      return `Hello. ${capabilities(signedIn)}`;

    default:
      return `I'm not sure I follow. ${capabilities(signedIn)}`;
  }
}
