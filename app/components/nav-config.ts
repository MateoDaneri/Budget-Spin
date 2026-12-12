export type NavIconKey = "overview" | "income" | "expenses" | "plans" | "categories" | "transactions" | "splitwise" | "balance" | "bills" | "setup";

export type NavGroupKey = "overview" | "activity" | "planning";

export type NavLinkConfig = {
  href: string;
  label: string;
  icon: NavIconKey;
  group: NavGroupKey;
};

export const navGroups: Array<{ key: NavGroupKey; label: string }> = [
  { key: "overview", label: "Ledger" },
  { key: "activity", label: "Activity" },
  { key: "planning", label: "Planning" }
];

export const navLinks: NavLinkConfig[] = [
  { href: "/", label: "Overview", icon: "overview", group: "overview" },
  { href: "/balance", label: "Balance", icon: "balance", group: "overview" },
  { href: "/bills", label: "Bills", icon: "bills", group: "overview" },
  { href: "/transactions", label: "Transactions", icon: "transactions", group: "activity" },
  { href: "/splitwise", label: "Splitwise", icon: "splitwise", group: "activity" },
  { href: "/income", label: "Income", icon: "income", group: "planning" },
  { href: "/expenses", label: "Expenses", icon: "expenses", group: "planning" },
  { href: "/plans", label: "Plans", icon: "plans", group: "planning" },
  { href: "/categories", label: "Categories", icon: "categories", group: "planning" },
  { href: "/setup", label: "Setup", icon: "setup", group: "planning" }
];

export function isNavLinkActive(pathname: string, href: string) {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}

export function matchNavLink(pathname: string): NavLinkConfig {
  return navLinks.find((link) => isNavLinkActive(pathname, link.href)) ?? navLinks[0];
}
