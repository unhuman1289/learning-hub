"use client";
import { useEffect, useState } from 'react';
import { lessonReconnectScopeKey } from './lesson-v2/offline-draft';

export async function changeOfflineProfile(id: string) {
  window.dispatchEvent(new CustomEvent("lh:profile-change", { detail: id }));
  try {
    sessionStorage.removeItem('lh:verified-lesson-view');
    sessionStorage.removeItem(lessonReconnectScopeKey);
    sessionStorage.removeItem('lh:resume-lesson');
    // Kept for storage change notifications only.
    if (id) localStorage.setItem('lh-offline-profile', id); else localStorage.removeItem('lh-offline-profile');
  } catch { /* BroadcastChannel also notifies other tabs. */ }
  if ('BroadcastChannel' in window) { const channel = new BroadcastChannel('lh-profile'); channel.postMessage(id); channel.close(); }
}
export function OfflineClient() {
  const [update, setUpdate] = useState<ServiceWorker | null>(null);
  useEffect(() => {
    try {
      sessionStorage.removeItem('lh:reconnecting');
      sessionStorage.removeItem('lh:verified-lesson-view');
    } catch { /* Storage is unavailable. */ }
    if (!('serviceWorker' in navigator)) return;
    let alive = true;
    const channel = 'BroadcastChannel' in window ? new BroadcastChannel('lh-profile') : null;
    if (channel) channel.onmessage = event => {
      window.dispatchEvent(new CustomEvent("lh:profile-change", { detail: event.data }));
      location.reload();
    };
    void navigator.serviceWorker.register('/sw.js').then(registration => {
      if (!alive) return;
      const check = () => { if (registration.waiting && navigator.serviceWorker.controller) setUpdate(registration.waiting); };
      check();
      registration.addEventListener('updatefound', () => registration.installing?.addEventListener('statechange', check));
    }).catch(() => {});
    return () => { alive = false; channel?.close(); };
  }, []);
  if (!update) return null;
  return <button type="button" className="notebook-button notebook-secondary lh-update-notice fixed bottom-4 right-4 z-50 bg-paper text-ink-paper shadow-page" onClick={() => {
    navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    update.postMessage({ type: 'activate' });
  }}>Có bản mới — tải lại</button>;
}
