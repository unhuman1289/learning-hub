let wasOffline = !navigator.onLine;
function reconnect() {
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
