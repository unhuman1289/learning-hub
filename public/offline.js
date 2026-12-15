let wasOffline = !navigator.onLine;
const retryKey = 'lh:reconnecting';
function reconnect() {
  try { sessionStorage.setItem(retryKey, '1'); } catch { /* Manual reload still works. */ }
  wasOffline = false;
  if (location.pathname === '/' && new URLSearchParams(location.search).has('bai2')) {
    try { sessionStorage.setItem('lh:resume-lesson', '1'); } catch { /* Retry remains available in the reader. */ }
  }
  location.reload();
}
document.querySelector('#reconnect').addEventListener('click', reconnect);
addEventListener('online', reconnect);
addEventListener('offline', () => { wasOffline = true; });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && wasOffline && navigator.onLine) reconnect();
});

// An online event can precede connectivity in the service worker. If its
// navigation returned this fallback again, allow just one verified GET retry.
async function recoverReconnect() {
  try {
    if (!sessionStorage.getItem(retryKey)) return;
    sessionStorage.removeItem(retryKey);
    if (!navigator.onLine) return;
    const response = await fetch('/api/health', { cache: 'no-store' });
    if (response.ok && navigator.onLine && !sessionStorage.getItem(retryKey)) location.reload();
  } catch { /* Keep the retry button available. */ }
}
void recoverReconnect();
