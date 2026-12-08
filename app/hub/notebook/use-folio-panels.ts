"use client";

import { useState } from "react";

type Panels = Record<string, boolean>;

export function useFolioPanels(scope: string, subjectId: string) {
  const [panels, setPanels] = useState<Panels>(() => {
    const saved = typeof window !== "undefined" ? window.history.state?.lhFolio : null;
    return saved?.scope === scope ? saved.panels : {};
  });
  return {
    isOpen: (panel: string, initial = false) => panels[panel] ?? initial,
    setOpen(panel: string, open: boolean) {
      if (panels[panel] === open || new URLSearchParams(location.search).get("sach") !== subjectId) return;
      const state = window.history.state;
      const saved = state?.lhFolio?.scope === scope ? state.lhFolio.panels : {};
      const next = { ...saved, [panel]: open };
      window.history.replaceState({ ...state, lhFolio: { scope, panels: next } }, "");
      setPanels(next);
    },
  };
}
