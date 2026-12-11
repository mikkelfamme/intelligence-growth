import type { Metadata } from "next";
import "@fontsource-variable/inter";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Intelligence & Growth", template: "%s | Intelligence & Growth" },
  description: "Personligt værktøj til marketinganalyse og beslutninger.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="da" suppressHydrationWarning><body>{children}</body></html>;
}
