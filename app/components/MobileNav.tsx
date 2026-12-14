"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isNavLinkActive, navLinks, type NavIconKey } from "./nav-config";
import { ActivityIcon, CommitmentsIcon, OverviewIcon, PlansIcon, SettingsIcon, SpendingIcon } from "./ui/Icons";

function NavIcon({ icon }: { icon: NavIconKey }) {
  switch (icon) {
    case "overview":
      return <OverviewIcon size={18} />;
    case "spending":
      return <SpendingIcon size={18} />;
    case "commitments":
      return <CommitmentsIcon size={18} />;
    case "activity":
      return <ActivityIcon size={18} />;
    case "plans":
      return <PlansIcon size={18} />;
    case "settings":
      return <SettingsIcon size={18} />;
  }
}

export function MobileNav({ pendingCommitments = 0 }: { pendingCommitments?: number }) {
  const pathname = usePathname();

  return (
    <nav aria-label="Mobile navigation">
      <ul className="mobile-nav-list">
        {navLinks.map((link) => {
          const active = isNavLinkActive(pathname, link.href);
          const showBadge = link.href === "/commitments" && pendingCommitments > 0;
          return (
            <li key={link.href}>
              <Link
                href={link.href}
                className={`mobile-nav-link ${active ? "active" : ""}`}
                aria-current={active ? "page" : undefined}
              >
                <NavIcon icon={link.icon} />
                <span>{link.mobileLabel}</span>
                {showBadge ? <span className="mobile-nav-badge">{pendingCommitments}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
