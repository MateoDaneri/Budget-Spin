"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

type ToastTone = "default" | "error";

type ToastEntry = {
  id: string;
  message: string;
  tone: ToastTone;
  onUndo?: () => void | Promise<void>;
};

type ToastContextValue = {
  notify: (message: string, options?: { tone?: ToastTone; onUndo?: () => void | Promise<void> }) => void;
};

const ToastContext = createContext<ToastContextValue>({
  notify: () => {}
});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback(
    (message: string, options?: { tone?: ToastTone; onUndo?: () => void | Promise<void> }) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const entry: ToastEntry = {
        id,
        message,
        tone: options?.tone ?? "default",
        onUndo: options?.onUndo
      };
      setToasts((prev) => [...prev.slice(-3), entry]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, options?.onUndo ? 6000 : 3500);
    },
    []
  );

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
      <div className="toast-stack" role="status" aria-live="polite" aria-atomic="true">
        {toasts.map((toast) => (
          <div key={toast.id} className={`toast-item ${toast.tone === "error" ? "error" : ""}`}>
            <span>{toast.message}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              {toast.onUndo ? (
                <button
                  type="button"
                  className="toast-undo"
                  onClick={() => {
                    const fn = toast.onUndo;
                    dismiss(toast.id);
                    if (fn) void fn();
                  }}
                >
                  Undo
                </button>
              ) : null}
              <button
                type="button"
                className="btn-ghost btn-sm"
                aria-label="Dismiss notification"
                onClick={() => dismiss(toast.id)}
              >
                ×
              </button>
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
