"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isNavLinkActive, navLinks, type NavIconKey } from "./nav-config";
import { ActivityIcon, CommitmentsIcon, OverviewIcon, PlansIcon, SettingsIcon, SpendingIcon } from "./ui/Icons";

function NavIcon({ icon }: { icon: NavIconKey }) {
  switch (icon) {
    case "overview":
      return <OverviewIcon size={16} />;
    case "spending":
      return <SpendingIcon size={16} />;
    case "commitments":
      return <CommitmentsIcon size={16} />;
    case "activity":
      return <ActivityIcon size={16} />;
    case "plans":
      return <PlansIcon size={16} />;
    case "settings":
      return <SettingsIcon size={16} />;
  }
}

export function NavLinks({ pendingCommitments = 0 }: { pendingCommitments?: number }) {
  const pathname = usePathname();

  return (
    <nav className="nav-list" aria-label="Primary navigation">
      {navLinks.map((link) => {
        const active = isNavLinkActive(pathname, link.href);
        const showBadge = link.href === "/commitments" && pendingCommitments > 0;
        return (
          <Link
            key={link.href}
            href={link.href}
            className={`nav-item ${active ? "active" : ""}`}
            aria-current={active ? "page" : undefined}
            title={link.label}
          >
            <NavIcon icon={link.icon} />
            <span className="nav-item-label">{link.label}</span>
            {showBadge ? (
              <span className="nav-badge" aria-label={`${pendingCommitments} pending obligations`}>
                {pendingCommitments}
              </span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}
