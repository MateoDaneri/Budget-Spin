import type { Metadata } from "next";
import { Inter, JetBrains_Mono, Plus_Jakarta_Sans } from "next/font/google";
import Link from "next/link";
import { Breadcrumb } from "@/app/components/Breadcrumb";
import { NavLinks } from "@/app/components/NavLinks";
import { MobileNav } from "@/app/components/MobileNav";
import { ThemeToggle } from "@/app/components/ThemeToggle";
import { logoutAction } from "@/src/actions/auth";
import { getCurrentSession } from "@/src/auth/session";
import "./globals.css";

const plusJakartaSans = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["500", "600", "700", "800"],
  variable: "--font-display",
  display: "swap"
});

const inter = Inter({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap"
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-mono",
  display: "swap"
});

const fontClasses = `${plusJakartaSans.variable} ${inter.variable} ${jetbrainsMono.variable}`;

export const metadata: Metadata = {
  title: "BudgetSpin",
  description: "Local-first personal finance planning"
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await getCurrentSession();

  if (!session) {
    return (
      <html lang="en" className={fontClasses} suppressHydrationWarning>
        <body>
          <div className="nocturne-atmosphere" aria-hidden="true" />
          <div className="auth-shell">
            <header className="auth-topbar">
              <Link className="brand-block" href="/">
                <span className="brand">BudgetSpin</span>
                <span className="brand-subtitle">Private ledger</span>
              </Link>
              <ThemeToggle />
            </header>
            {children}
          </div>
        </body>
      </html>
    );
  }

  return (
    <html lang="en" className={fontClasses} suppressHydrationWarning>
      <body>
        <div className="nocturne-atmosphere" aria-hidden="true" />
        <a className="skip-link" href="#main-content">Skip to main content</a>
        <div className="app-layout">
          <aside className="sidebar">
            <Link className="brand-block sidebar-brand" href="/">
              <span className="brand">BudgetSpin</span>
              <span className="brand-subtitle">Private ledger</span>
            </Link>
            <NavLinks />
            <div className="sidebar-footer">
              <ThemeToggle />
              <form action={logoutAction}>
                <button className="button button-secondary" type="submit">
                  Logout
                </button>
              </form>
            </div>
          </aside>
          <div className="mobile-navigation"><MobileNav /></div>
          <main className="app-content" id="main-content" tabIndex={-1}>
            <div className="content-inner">
              <Breadcrumb />
              {children}
            </div>
          </main>
        </div>
      </body>
    </html>
  );
}
