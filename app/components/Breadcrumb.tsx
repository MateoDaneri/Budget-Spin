"use client";

import { usePathname } from "next/navigation";
import { matchNavLink } from "@/app/components/nav-config";

export function Breadcrumb() {
  const pathname = usePathname();
  const current = matchNavLink(pathname);

  return (
    <div className="breadcrumb">
      <span>BudgetSpin</span>
      <span className="breadcrumb-sep" aria-hidden="true">/</span>
      <strong>{current.label}</strong>
    </div>
  );
}
