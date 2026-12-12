import type { Metadata, Viewport } from "next";
import { Fraunces, IBM_Plex_Mono, Inter } from "next/font/google";
import "./globals.css";

// The Ledger type trio: Inter for body copy, Fraunces for display (page titles and
// hero money numerals), IBM Plex Mono for micro-labels and data chrome.
// latin-ext is required on all three — the rupee sign (U+20B9) lives there.
const inter = Inter({ subsets: ["latin", "latin-ext"], variable: "--font-inter", display: "swap" });
const fraunces = Fraunces({ subsets: ["latin", "latin-ext"], variable: "--font-fraunces", display: "swap", axes: ["opsz"] });
const plexMono = IBM_Plex_Mono({ subsets: ["latin", "latin-ext"], variable: "--font-plex-mono", display: "swap", weight: ["400", "500", "600"] });

// Every page reads local files / SQLite, so render on each request rather than at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  // OPS-04: each page sets its own title, e.g. "Holdings · PeaK".
  title: { default: "PeaK · Portfolio", template: "%s · PeaK" },
  description: "Personal net-worth and investment dashboard",
  appleWebApp: { capable: true, title: "PeaK", statusBarStyle: "black-translucent" },
  // UI-17: declaring `icons` replaces Next's automatic file-convention links, so the tab
  // icon has to be named here too — otherwise browsers fall back to /favicon.ico, which 404s.
  icons: { icon: "/icon.png", apple: "/apple-icon.png" },
};

// UI-12: let content extend under the iOS status bar; layouts pad with safe-area insets.
export const viewport: Viewport = { themeColor: "#12170f", viewportFit: "cover" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`h-full ${inter.variable} ${fraunces.variable} ${plexMono.variable}`}>
      <body className="min-h-full bg-page text-ink font-sans">{children}</body>
    </html>
  );
}
