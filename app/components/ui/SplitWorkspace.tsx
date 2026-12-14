"use client";

import type { ReactNode } from "react";
import { ChevronLeftIcon } from "./Icons";

type Props = {
  center: ReactNode;
  inspector: ReactNode;
  inspectorOpen: boolean;
  inspectorTitle?: string;
  onCloseInspector: () => void;
};

export function SplitWorkspace({
  center,
  inspector,
  inspectorOpen,
  inspectorTitle = "Details",
  onCloseInspector
}: Props) {
  return (
    <div className="split-workspace">
      <section className="split-center">{center}</section>
      <aside
        className={`split-inspector ${inspectorOpen ? "mobile-open" : ""}`}
        aria-label={inspectorTitle}
      >
        <div className="inspector-mobile-header">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCloseInspector}>
            <ChevronLeftIcon size={15} />
            <span>Back</span>
          </button>
          <span className="subtle">{inspectorTitle}</span>
        </div>
        {inspector}
      </aside>
    </div>
  );
}
