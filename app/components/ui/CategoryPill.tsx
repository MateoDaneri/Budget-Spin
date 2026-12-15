"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { setCategoryInlineAction } from "@/src/actions/import-categories";
import { formErrorMessage } from "@/src/actions/error-codes";
import { useToast } from "./ToastProvider";

export type CategoryOption = {
  id: number;
  name: string;
};

const PALETTE = ["#5e8bff", "#34d399", "#f5b951", "#a78bfa", "#f87171", "#38bdf8", "#fb923c", "#e879f9"];

export function categoryColor(id: number | null): string {
  if (id === null) return "#6c7486";
  return PALETTE[Math.abs(id) % PALETTE.length];
}

type Props = {
  source: "transaction" | "splitwise";
  id: number;
  categoryId: number | null;
  categories: CategoryOption[];
  allowClear?: boolean;
};

export function CategoryPill({ source, id, categoryId, categories, allowClear = false }: Props) {
  const router = useRouter();
  const { notify } = useToast();
  const [isPending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [optimisticId, setOptimisticId] = useState<number | null | undefined>(undefined);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const effectiveId = optimisticId !== undefined ? optimisticId : categoryId;
  const activeCategory = categories.find((c) => c.id === effectiveId) ?? null;

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      if (buttonRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    function onScroll(event: Event) {
      if (popoverRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    }
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  function toggleOpen(event: React.MouseEvent) {
    event.stopPropagation();
    if (open) {
      setOpen(false);
      return;
    }
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) {
      const extraRows = allowClear && effectiveId !== null ? 1 : 0;
      const menuHeight = Math.min(280, (categories.length + extraRows) * 34 + 16);
      const spaceBelow = window.innerHeight - rect.bottom;
      const top = spaceBelow < menuHeight + 12 ? Math.max(8, rect.top - menuHeight - 6) : rect.bottom + 6;
      const left = Math.min(window.innerWidth - 210, Math.max(8, rect.left));
      setCoords({ top, left });
    }
    setOpen(true);
  }

  function selectCategory(nextId: number | null) {
    setOpen(false);
    if (nextId === effectiveId) return;
    const prevId = categoryId;
    setOptimisticId(nextId);

    startTransition(async () => {
      const res = await setCategoryInlineAction({ source, id, categoryId: nextId });
      if (!res.ok) {
        setOptimisticId(undefined);
        notify(formErrorMessage(res.errorCode) ?? "Could not save category.", { tone: "error" });
        return;
      }
      setOptimisticId(undefined);
      router.refresh();
      const canUndo = prevId !== null || allowClear;
      if (nextId === null) {
        notify("Tag removed (excluded from spending)", {
          onUndo:
            prevId !== null
              ? async () => {
                  const undoRes = await setCategoryInlineAction({ source, id, categoryId: prevId });
                  if (undoRes.ok) router.refresh();
                }
              : undefined
        });
      } else {
        const chosen = categories.find((c) => c.id === nextId)?.name ?? "Category";
        notify(`Saved: ${chosen}`, {
          onUndo: canUndo
            ? async () => {
                const undoRes = await setCategoryInlineAction({ source, id, categoryId: prevId });
                if (undoRes.ok) router.refresh();
              }
            : undefined
        });
      }
    });
  }

  const emptyLabel = allowClear ? "Add tag" : "Uncategorized";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="cat-pill-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={isPending}
        onClick={toggleOpen}
        title={allowClear ? "Tag transfer" : "Change category"}
      >
        <span className="cat-dot" style={{ background: categoryColor(effectiveId) }} />
        <span className="cat-pill-text">{activeCategory ? activeCategory.name : emptyLabel}</span>
      </button>
      {open && coords ? (
        <div
          ref={popoverRef}
          className="cat-popover"
          role="listbox"
          aria-label="Choose category"
          style={{ top: coords.top, left: coords.left }}
          onClick={(e) => e.stopPropagation()}
        >
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="option"
              aria-selected={cat.id === effectiveId}
              className={`cat-popover-item ${cat.id === effectiveId ? "active" : ""}`}
              onClick={() => selectCategory(cat.id)}
            >
              <span className="cat-dot" style={{ background: categoryColor(cat.id) }} />
              <span>{cat.name}</span>
            </button>
          ))}
          {allowClear && effectiveId !== null ? (
            <button
              type="button"
              role="option"
              aria-selected={false}
              className="cat-popover-item"
              style={{
                borderTop: "1px solid var(--line)",
                marginTop: 4,
                paddingTop: 7,
                color: "var(--danger)"
              }}
              onClick={() => selectCategory(null)}
            >
              <span>Remove tag (exclude)</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
