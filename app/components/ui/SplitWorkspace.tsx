"use client";

import { useEffect, useState, type ReactNode } from "react";
import { ChevronLeftIcon, PanelRightIcon } from "./Icons";

const INSPECTOR_STORAGE_KEY = "budgetspin.inspector.collapsed";

type Props = {
  center: ReactNode;
  inspector: ReactNode;
  inspectorOpen: boolean;
  inspectorTitle?: string;
  onCloseInspector: () => void;
  /** Incrementing this counter automatically expands a collapsed desktop inspector. */
  expandSignal?: number;
};

export function SplitWorkspace({
  center,
  inspector,
  inspectorOpen,
  inspectorTitle = "Details",
  onCloseInspector,
  expandSignal = 0
}: Props) {
  const [collapseState, setCollapseState] = useState<{ collapsed: boolean; atSignal: number }>({
    collapsed: false,
    atSignal: expandSignal
  });

  useEffect(() => {
    try {
      if (window.localStorage.getItem(INSPECTOR_STORAGE_KEY) === "1") {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- deliberate one-time post-hydration sync with localStorage
        setCollapseState((prev) => ({ ...prev, collapsed: true }));
      }
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  // Any newer expandSignal opens the desktop inspector immediately without an effect.
  const desktopCollapsed = collapseState.collapsed && collapseState.atSignal === expandSignal;

  function toggleDesktopInspector() {
    const next = !desktopCollapsed;
    setCollapseState({ collapsed: next, atSignal: expandSignal });
    try {
      window.localStorage.setItem(INSPECTOR_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Ignore storage errors.
    }
  }

  return (
    <div className={`split-workspace ${desktopCollapsed ? "inspector-collapsed" : ""}`}>
      <section className="split-center">
        {desktopCollapsed ? (
          <div className="inspector-expand-bar">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={toggleDesktopInspector}
              aria-expanded={false}
              title={`Show ${inspectorTitle}`}
            >
              <PanelRightIcon size={14} />
              <span>Show {inspectorTitle}</span>
            </button>
          </div>
        ) : null}
        {center}
      </section>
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
        <div className="inspector-desktop-header">
          <span className="subtle" style={{ fontWeight: 600 }}>
            {inspectorTitle}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleDesktopInspector}
            aria-expanded={!desktopCollapsed}
            aria-label="Collapse right panel"
            title="Collapse right panel"
          >
            <PanelRightIcon size={14} />
          </button>
        </div>
        {inspector}
      </aside>
    </div>
  );
}
