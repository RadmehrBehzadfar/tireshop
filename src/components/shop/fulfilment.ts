/**
 * Fulfilment options — pure data, no server dependency.
 *
 * This lives apart from cart.ts deliberately. cart.ts imports the database and
 * next/headers, so anything that pulls from it is dragged into the server
 * bundle; the client components that render these radio choices would take
 * the database driver into the browser with them. Constants and types only, here.
 */

export type FulfilmentChoice = "install" | "pickup" | "storage";

export const FULFILMENT_CHOICES: readonly {
  value: FulfilmentChoice;
  label: string;
  note: string;
}[] = [
  {
    value: "install",
    label: "Install at the shop",
    note: "Mounted, balanced and torqued. Usually under an hour.",
  },
  {
    value: "pickup",
    label: "Pick up loose",
    note: "Collect them at the counter and fit them yourself.",
  },
  {
    value: "storage",
    label: "Install and store my off-season set",
    note: "We fit the new set and rack the one that comes off.",
  },
];
