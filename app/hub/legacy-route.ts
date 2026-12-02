import type { BookPage, NotebookTab, Route } from "./use-route";

const pageForTab: Record<NotebookTab, BookPage> = { bai: "hom-nay", "muc-luc": "muc-luc", "muc-tieu": "cai-dat" };

/**
 * An old notebook address (`?so=Deutsch`) opens the same notebook's book once Hub 2 has a notebook for that track.
 * A single old lesson (`bai=`) has no place in the book and keeps the old screen; the retired Tài liệu tab opens the book.
 */
export function bookForLegacy(route: Route, subjects: { id: string; legacyTrack: string | null }[] | null | undefined): Route | null {
  if (route.view !== "notebook" || route.page || !subjects) return null;
  const subject = subjects.find((item) => item.legacyTrack === route.track);
  return subject ? { view: "book", id: subject.id, page: pageForTab[route.tab] } : null;
}
