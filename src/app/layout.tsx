import type { Metadata } from "next";
import { Archivo, Barlow, JetBrains_Mono } from "next/font/google";
import { connection } from "next/server";

import { MotionRoot } from "@/components/motion/MotionRoot";
import { SHOP } from "@/components/shop/shop-info";
import { siteOrigin } from "@/lib/platform/settings";

import "./globals.css";

/* Three families, self-hosted at build time by next/font — no Google Fonts
   request at runtime, no layout shift. Weights per the locked type stack:
   Archivo 400/600/700/800/900 · Barlow 400/500/600 · JetBrains Mono 400/500/700 */

const archivo = Archivo({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-archivo",
});

const barlow = Barlow({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
  variable: "--font-barlow",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-jetbrains-mono",
});

/* metadataBase is where relative OG and canonical URLs resolve. It follows
   SITE_ORIGIN, so a preview deployment points at itself rather than at
   production, and nothing points at the retired domain. Null only in a
   production deployment without SITE_ORIGIN, which the boot check refuses. */
export async function generateMetadata(): Promise<Metadata> {
  const origin = siteOrigin();
  return {
    title: {
      default: `${SHOP.operatingName} — Tire storage, installation and sales in the GTA`,
      template: `%s · ${SHOP.operatingName}`,
    },
    description:
      "Order online. We install. We store. We swap every season. Seasonal tire storage, installation and tire sales in Markham and across the Greater Toronto Area since 2007.",
    ...(origin ? { metadataBase: new URL(origin) } : {}),
  };
}

export const viewport = {
  themeColor: "#0C0F12",
  colorScheme: "dark",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  /* Every page renders per request. The Content-Security-Policy (src/proxy.ts)
     allows scripts by a nonce that changes on every request, and Next can only
     stamp it on a page rendered for that request: a page prerendered at build
     time would ship scripts the browser refuses, and would not hydrate. Almost
     every page was dynamic already (the shop reads the session and the cart);
     this makes the rest — not-found, the legal pages — safe too. */
  await connection();

  return (
    <html
      lang="en"
      className={`${archivo.variable} ${barlow.variable} ${jetbrainsMono.variable}`}
    >
      <body>
        <MotionRoot>{children}</MotionRoot>
      </body>
    </html>
  );
}
