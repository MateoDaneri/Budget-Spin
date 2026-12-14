import type { Metadata } from "next";
import { Inter, JetBrains_Mono } from "next/font/google";
import Link from "next/link";
import { MobileNav } from "@/app/components/MobileNav";
import { NavLinks } from "@/app/components/NavLinks";
import { ThemeToggle } from "@/app/components/ThemeToggle";
import { LogoutIcon } from "@/app/components/ui/Icons";
import { ToastProvider } from "@/app/components/ui/ToastProvider";
import { logoutAction } from "@/src/actions/auth";
import { getCurrentSession } from "@/src/auth/session";
import { listCommitmentCycles, listCommitments } from "@/src/db/commitments";
import { listCardPayments } from "@/src/db/repository";
import { currentMonthKey } from "@/src/finance/dates";
import { countOccurrencesInMonth } from "@/src/finance/recurrence";
import "./globals.css";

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

const fontClasses = `${inter.variable} ${jetbrainsMono.variable}`;

export const metadata: Metadata = {
  title: "BudgetSpin",
  description: "Local-first personal finance planning"
};

function countPendingManualObligations(): number {
  const month = currentMonthKey();
  const commitments = listCommitments(false);
  const paidIds = new Set(listCommitmentCycles(month).map((c) => c.commitmentId));
  const hasCardPaymentNotice = listCardPayments(month).length > 0;
  let pending = 0;
  for (const c of commitments) {
    if (c.paymentMode !== "manual") continue;
    if (paidIds.has(c.id)) continue;
    if (c.isCardPayment && hasCardPaymentNotice) continue;
    if (countOccurrencesInMonth({ ...c, month }) > 0) {
      pending += 1;
    }
  }
  return pending;
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const session = await getCurrentSession();

  if (!session) {
    return (
      <html lang="en" className={fontClasses} suppressHydrationWarning>
        <body>
          <div className="auth-shell">
            <header className="auth-topbar">
              <Link className="sidebar-brand" href="/">
                <span className="brand-mark">B</span>
                <span className="brand-text">
                  <span className="brand">BudgetSpin</span>
                  <span className="brand-subtitle">Private ledger</span>
                </span>
              </Link>
              <ThemeToggle />
            </header>
            {children}
          </div>
        </body>
      </html>
    );
  }

  const pendingCommitments = countPendingManualObligations();

  return (
    <html lang="en" className={fontClasses} suppressHydrationWarning>
      <body>
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>
        <ToastProvider>
          <div className="app-layout">
            <aside className="sidebar">
              <Link className="sidebar-brand" href="/" title="BudgetSpin">
                <span className="brand-mark">B</span>
                <span className="brand-text">
                  <span className="brand">BudgetSpin</span>
                  <span className="brand-subtitle">Private ledger</span>
                </span>
              </Link>
              <NavLinks pendingCommitments={pendingCommitments} />
              <div className="sidebar-footer">
                <ThemeToggle />
                <form action={logoutAction}>
                  <button className="sidebar-logout" type="submit" title="Sign out">
                    <LogoutIcon size={15} />
                    <span>Sign out</span>
                  </button>
                </form>
              </div>
            </aside>
            <div className="mobile-navigation">
              <MobileNav pendingCommitments={pendingCommitments} />
            </div>
            <main className="app-content" id="main-content" tabIndex={-1}>
              {children}
            </main>
          </div>
        </ToastProvider>
      </body>
    </html>
  );
}
