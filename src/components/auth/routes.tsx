/**
 * Every link the customer account area points at outside its own tree, in one
 * place. The storefront and admin routes belong to other streams; if either
 * moves, this file is the only edit.
 */

export const HOME_HREF = "/";
export const SHOP_HREF = "/tires";
export const ADMIN_HREF = "/admin";

/** Storefront, pre-filtered to a tire size: `225/65R17`. */
export function shopSizeHref(sizeCode: string): string {
  return `${SHOP_HREF}?size=${encodeURIComponent(sizeCode)}`;
}

export type AccountLink = {
  href: string;
  label: string;
  /** One-line description, used on the overview cards. */
  blurb: string;
};

export const ACCOUNT_LINKS: AccountLink[] = [
  { href: "/account", label: "Overview", blurb: "Everything at a glance" },
  { href: "/account/storage", label: "Storage", blurb: "Your sets in our racks" },
  { href: "/account/orders", label: "Orders", blurb: "Every order and invoice" },
  { href: "/account/vehicles", label: "Vehicles", blurb: "Saved fitment" },
  { href: "/account/addresses", label: "Addresses", blurb: "Where to reach you" },
  { href: "/account/profile", label: "Details", blurb: "Name, phone, contact preferences" },
  { href: "/account/security", label: "Security", blurb: "Password, devices, your data" },
];
