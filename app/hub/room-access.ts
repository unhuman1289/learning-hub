"use client";

import { flushSync } from "react-dom";

export function roomAccessDenied(response: Response, profileId: string) {
  return [401, 403, 404].includes(response.status) ||
    (response.ok && response.headers.get("X-LH-Profile") !== profileId);
}

export function denyRoomAccess(profileId: string) {
  // Commit the invalidation before Back or a view transition can paint the old scope.
  flushSync(() => window.dispatchEvent(new CustomEvent("lh:room-denied", { detail: profileId })));
  navigator.serviceWorker?.controller?.postMessage({ type: "room-denied", id: profileId });
}

export function onRoomDenied(profileId: string, clear: () => void) {
  const local = (event: Event) => { if ((event as CustomEvent).detail === profileId) clear(); };
  const otherTab = (event: MessageEvent) => {
    if (event.data?.type === "room-invalidated" && event.data.id === profileId) flushSync(clear);
  };
  window.addEventListener("lh:room-denied", local);
  navigator.serviceWorker?.addEventListener("message", otherTab);
  return () => {
    window.removeEventListener("lh:room-denied", local);
    navigator.serviceWorker?.removeEventListener("message", otherTab);
  };
}
