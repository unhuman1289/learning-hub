'use client';

import { useState } from 'react';

const messages = {
  idle: '',
  loading: 'Đang chuẩn bị âm thanh…',
  ready: 'Cả hai giọng đã sẵn sàng. Tải lại trang để nghe.',
  conflict: 'Lượt chuẩn bị đã được dùng. Bạn có thể tải lại trang để kiểm tra.',
  denied: 'Bạn không còn quyền chuẩn bị âm thanh cho bản xem thử này.',
  unavailable: 'Chưa xác nhận được âm thanh. Vui lòng kiểm tra lại sau.',
};

export type PreparePath = '/api/admin/qa/de-listen/prepare' | '/api/admin/qa/zh-listen/prepare';

export function PrepareControl({
  manageOnly = false, preparePath = '/api/admin/qa/de-listen/prepare',
}: { manageOnly?: boolean; preparePath?: PreparePath }) {
  const [state, setState] = useState<keyof typeof messages>('idle');
  const manageOnlyReady = manageOnly && state === 'ready';
  const canReload = (state === 'ready' && !manageOnly) || state === 'conflict';

  async function prepare() {
    setState('loading');
    try {
      const response = await fetch(preparePath, {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
      });
      if (!response.ok) {
        const { status } = response;
        setState(status === 409 ? 'conflict'
          : status === 401 || status === 403 || status === 404 ? 'denied' : 'unavailable');
        return;
      }
      const receipt = await response.json() as { ready?: { f?: unknown; m?: unknown } } | null;
      setState(receipt?.ready?.f === true && receipt.ready.m === true ? 'ready' : 'unavailable');
    } catch {
      setState('unavailable');
    }
  }

  return <div>
    <button type="button" className="notebook-button notebook-choice" disabled={state === 'loading' || manageOnlyReady}
      onClick={canReload ? () => window.location.reload() : prepare}>
      {canReload ? 'Tải lại trang' : 'Chuẩn bị âm thanh'}
    </button>
    <p role="status">{manageOnlyReady
      ? 'Cả hai giọng đã sẵn sàng. Chọn lại hồ sơ học rồi mở bản xem thử để nghe.'
      : messages[state]}</p>
  </div>;
}
