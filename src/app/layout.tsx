import type { Metadata } from "next";
import { Archivo, Barlow, JetBrains_Mono } from "next/font/google";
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

export const metadata: Metadata = {
  title: {
    default: "Fahrenheit Tire — Tire storage, installation and sales in the GTA",
    template: "%s · Fahrenheit Tire",
  },
  description:
    "Order online. We install. We store. We swap every season. Seasonal tire storage, installation and tire sales in Markham and across the Greater Toronto Area since 2007.",
  metadataBase: new URL("https://fahrenheittire.ca"),
};

export const viewport = {
  themeColor: "#0C0F12",
  colorScheme: "dark",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${archivo.variable} ${barlow.variable} ${jetbrainsMono.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
