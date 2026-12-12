"use client";

import { usePathname } from "next/navigation";
import { matchNavLink, navGroups } from "@/app/components/nav-config";

export function Breadcrumb() {
  const pathname = usePathname();
  const current = matchNavLink(pathname);
  const groupLabel = navGroups.find((group) => group.key === current.group)?.label ?? "Ledger";

  return (
    <div className="breadcrumb">
      <span>{groupLabel}</span>
      <span className="breadcrumb-sep" aria-hidden="true">/</span>
      <strong>{current.label}</strong>
    </div>
  );
}
