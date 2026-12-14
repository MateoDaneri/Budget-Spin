"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { MobileNav } from "@/app/components/MobileNav";
import { NavLinks } from "@/app/components/NavLinks";
import { ThemeToggle } from "@/app/components/ThemeToggle";
import { LogoutIcon, PanelLeftIcon } from "@/app/components/ui/Icons";
import { logoutAction } from "@/src/actions/auth";

const SIDEBAR_STORAGE_KEY = "budgetspin.sidebar.collapsed";

export function AppShell({
  pendingCommitments,
  children
}: {
  pendingCommitments: number;
  children: ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === "1") {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- deliberate one-time post-hydration sync with localStorage
        setCollapsed(true);
      }
    } catch {
      // Ignore storage access errors in restricted browsing modes.
    }
  }, []);

  function toggleSidebar() {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }

  return (
    <div className={`app-layout ${collapsed ? "sidebar-collapsed" : ""}`}>
      <aside className="sidebar" aria-label="Sidebar">
        <div className="sidebar-top-row">
          <Link className="sidebar-brand" href="/" title="BudgetSpin">
            <span className="brand-mark">B</span>
            <span className="brand-text">
              <span className="brand">BudgetSpin</span>
              <span className="brand-subtitle">Private ledger</span>
            </span>
          </Link>
          <button
            type="button"
            className="sidebar-collapse-btn"
            onClick={toggleSidebar}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>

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
  );
}
