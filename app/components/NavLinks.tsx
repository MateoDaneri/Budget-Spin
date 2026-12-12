"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { NavIcon } from "@/app/components/NavIcon";
import { isNavLinkActive, navGroups, navLinks } from "@/app/components/nav-config";

export function NavLinks() {
  const pathname = usePathname();

  return (
    <nav className="nav" aria-label="Main navigation">
      {navGroups.map((group) => {
        const items = navLinks.filter((link) => link.group === group.key);
        return (
          <div className="nav-group" key={group.key}>
            <span className="nav-group-label">{group.label}</span>
            <div className="nav-group-items">
              {items.map((link) => {
                const active = isNavLinkActive(pathname, link.href);
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    className={active ? "is-active" : undefined}
                    aria-current={active ? "page" : undefined}
                  >
                    <NavIcon icon={link.icon} />
                    <span>{link.label}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        );
      })}
    </nav>
  );
}
