export type NavIconKey = "overview" | "commitments" | "activity" | "plans" | "settings";

export type NavLinkConfig = {
  href: string;
  label: string;
  mobileLabel: string;
  icon: NavIconKey;
};

export const navLinks: NavLinkConfig[] = [
  { href: "/", label: "Overview", mobileLabel: "Overview", icon: "overview" },
  { href: "/commitments", label: "Commitments", mobileLabel: "Commit", icon: "commitments" },
  { href: "/transactions", label: "Activity", mobileLabel: "Activity", icon: "activity" },
  { href: "/plans", label: "Plans", mobileLabel: "Plans", icon: "plans" },
  { href: "/settings", label: "Settings", mobileLabel: "Settings", icon: "settings" }
];

export function isNavLinkActive(pathname: string, href: string) {
  return href === "/"
    ? pathname === "/" || pathname === "/plan-vs-actual" || pathname.startsWith("/plan-vs-actual/")
    : pathname === href || pathname.startsWith(`${href}/`);
}

export function matchNavLink(pathname: string): NavLinkConfig {
  return navLinks.find((link) => isNavLinkActive(pathname, link.href)) ?? navLinks[0];
}
