const recovery = document.querySelector('#local-work');
let reloadKey;
function profileChanged() {
  recovery.hidden = true;
  recovery.querySelector('dl').replaceChildren();
  reloadKey = undefined;
  location.reload();
}
if ('BroadcastChannel' in window) {
  const channel = new BroadcastChannel('lh-profile');
  channel.onmessage = profileChanged;
}
addEventListener('storage', event => { if (event.key === 'lh-offline-profile') profileChanged(); });
let wasOffline = !navigator.onLine;
function reconnect() {
  wasOffline=false;
  if (reloadKey) {
    try { sessionStorage.setItem('lh:resume-lesson', reloadKey); } catch { /* Retry remains available in the reader. */ }
  }
  location.reload();
}
document.querySelector('#reconnect').addEventListener('click', reconnect);
addEventListener('online', reconnect);
addEventListener('offline', () => { wasOffline = true; });
document.addEventListener('visibilitychange', () => {
  // A tab can be suspended while the connection returns.
  if (!document.hidden && wasOffline && navigator.onLine) reconnect();
});

function readWork(key) {
  try {
    return JSON.parse(JSON.parse(localStorage.getItem('lh:lesson-draft:' + key))?.draft);
  } catch { return null; }
}

(async () => {
  const ownerId = localStorage.getItem('lh-offline-profile');
  const worker = navigator.serviceWorker.controller;
  if (!ownerId || !worker) { document.querySelector('#empty').textContent = 'Chưa có bàn học đã lưu.'; return; }
  const channel = new MessageChannel();
  const { body: value, verified } = await new Promise(resolve => {
    channel.port1.onmessage = event => resolve(event.data);
    worker.postMessage({ type: 'today', id: ownerId }, [channel.port2]);
  });
  const params = new URLSearchParams(location.search);
  const id = params.get('bai2');
  let view;
  try { view = JSON.parse(sessionStorage.getItem('lh:verified-lesson-view')); } catch { /* Use the desk. */ }
  if (verified && ownerId === localStorage.getItem('lh-offline-profile') && location.pathname === '/' &&
    /^les_[a-f0-9]{20}$/.test(id ?? '') && view?.ownerId === ownerId && view.id === id &&
    [...params.keys()].every(key => key === 'bai2' || (key === 'xem' && params.get('xem') === 'sua'))) {
    const lessonKey = 'v2:' + ownerId + ':' + id;
    let key = lessonKey;
    try {
      const preferred = sessionStorage.getItem('lh:lesson-editor:' + lessonKey);
      const start = lessonKey + ':editor:';
      if (preferred?.startsWith(start) && /^[a-f0-9-]{36}$/.test(preferred.slice(start.length))) key = preferred;
    } catch { /* The legacy record can still be read. */ }
    let queued = readWork(key + ':submission');
    try {
      const marker = sessionStorage.getItem('lh:rejected:' + key + ':submission');
      if (queued && marker === 'saved:' + queued.clientSubmissionId) queued = null;
    } catch { /* The record is still available to copy. */ }
    const answers = readWork(key)?.answers ?? queued?.answers;
    if (queued || answers) {
      reloadKey = lessonKey;
      recovery.hidden = false;
      document.querySelector('#desk').hidden = true;
      document.querySelector('#offline-status').textContent = 'Đang mất mạng. Có thể sao chép bài làm trong lúc chờ kết nối.';
      recovery.querySelector('h1').textContent = queued ? 'Lượt nộp còn trên máy này' : 'Bài làm còn trên máy này';
      for (const [item, answer] of Object.entries(answers ?? {})) {
        if (typeof answer?.answer !== 'string') continue;
        const label = document.createElement('dt'), text = document.createElement('dd');
        label.textContent = 'Câu ' + item.replace(/^i/, '');
        text.textContent = answer.answer;
        if (answer.attachmentIds?.length) text.append(document.createElement('br'), answer.attachmentIds.length + ' ảnh đính kèm');
        recovery.querySelector('dl').append(label, text);
      }
      return;
    }
  }
  if (!value) { document.querySelector('#empty').textContent = 'Chưa có bàn học đã lưu.'; return; }
  document.querySelector('#greeting').textContent = value.greeting?.hello ?? '';
  for (const item of value.items ?? []) { const li = document.createElement('li'); li.textContent = `${item.subjectTitle} — ${item.title}`; document.querySelector('#items').append(li); }
  if (!value.items?.length) document.querySelector('#empty').textContent = 'Không có bài cần làm trong bản đã lưu.';
})().catch(() => { document.querySelector('#empty').textContent = 'Chưa mở được bàn học đã lưu.'; });
