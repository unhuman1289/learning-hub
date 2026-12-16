import type { VersionedDiscoveryReceipt } from '../../lib/knowledge/versioned-discovery';
import type { WeeklyPublicDiscoveryReceipt } from '../../lib/knowledge/public-rotation-lookup';

/** Admin-only receipt of the Sunday internal Knowledge maintenance. */
export type WeeklyRun = {
  week:string; status:string; attempts:number; finishedAt:string|null; error:string|null;
  receipt:null | {
    measures:{scannedNotebooks:number;scannedProfiles:number;matchedNotebooks:number;editionsChangedThisWeek:number;
      editionsRecordedThisWeek?:number;savedLessonsCitingEditions:number};
    outcomes:Record<string,number>;
    topics:{customDistinct:number};
    publicSourcesPaused:boolean;
    discovery?:WeeklyPublicDiscoveryReceipt;
    versionedDiscovery?:VersionedDiscoveryReceipt;
    rotation?: {checked:number;noActiveSource:number;belowThreshold:number;passedThreshold:number;needsReview:number;
      reviewedCandidates:number;rotated:number;writesEnabled:boolean};
    families?:{family:string;state:string;selectedEdition:string|null;previousEdition:string|null;refreshDue:boolean;
      wantedNotebooks:number;reason?:string;citations:{id:string;savedLessons:number}[]}[];
    remaining:string[];
  };
};

const runLabels:Record<string,string>={running:'Đang chạy',partial:'Còn dở, lượt sau chạy tiếp',verified:'Đã đọc lại và xác nhận',failed:'Lỗi, lượt sau thử lại'};
const outcomeLabels:Record<string,string>={
  'matched':'Khớp chủ đề có ấn bản đã duyệt đang dùng',
  'strict-own-sources':'Chỉ dùng nguồn của sổ (không thêm nguồn ngoài)',
  'public-sources-off':'Hồ sơ đã tắt nguồn công khai',
  'public-sources-paused':'Nguồn công khai đang tạm dừng',
  'unresolved-no-topic':'Chưa có chủ đề',
  'unresolved-custom-topic':'Chủ đề tự đặt, chưa có nguồn đã duyệt',
  'unresolved-no-curated-source':'Chủ đề chưa có nguồn đã duyệt',
};
const familyLabels:Record<string,string>={
  adopted:'Đổi sang ấn bản mới tuần này',recorded:'Ghi nhận ấn bản đang dùng',unchanged:'Không đổi',
  'not-needed':'Chưa có sổ cần',paused:'Tạm dừng, không đổi',
  'refresh-due':'Quá hạn làm mới, chờ bản duyệt mới',invalid:'Không hợp lệ, không dùng bản mới',failed:'Chưa ghi được, lượt sau thử lại',
};
const remainingLabels:Record<string,string>={
  'new-source-discovery-off':'Tìm nguồn mới: tắt. Lịch chỉ đưa vào ấn bản đã duyệt có sẵn trong danh mục, không tải trang hay gọi mô hình.',
  'discovery-metadata-only':'Tìm nguồn chỉ tạo đề xuất liên kết công khai; không tự đưa vào bài.',
  'source-refresh-needs-reviewed-revision':'Làm mới nguồn: cần đọc lại nguồn và thêm bản duyệt mới vào danh mục trong một bản phát hành.',
  'fixed-topic-needs-curated-source':'Có chủ đề cố định chưa có nguồn đã duyệt.',
  'notebook-topic-unresolved':'Sổ chưa có chủ đề hoặc chủ đề tự đặt vẫn chưa giải quyết; lịch không đoán chủ đề từ nội dung sổ.',
};

export function WeeklyMaintenance({run}:{run:WeeklyRun|null|undefined}) {
  return <details>
    <summary className="min-h-11 cursor-pointer content-center text-accent-paper">Bảo trì hằng tuần</summary>
    {!run ? <p>Chưa có lượt bảo trì Chủ nhật nào.</p> : <div className="space-y-2">
      <p>Tuần {run.week} · {runLabels[run.status] ?? run.status} · {run.attempts} lượt{run.error ? ' · Lỗi gần nhất đã được ghi.' : ''}</p>
      {run.receipt && <>
        <ul>
          <li>Đã quét: {run.receipt.measures.scannedNotebooks} sổ của {run.receipt.measures.scannedProfiles} hồ sơ</li>
          <li>Khớp chủ đề có ấn bản đang dùng: {run.receipt.measures.matchedNotebooks} sổ</li>
          <li>Ấn bản đổi tuần này: {run.receipt.measures.editionsChangedThisWeek}</li>
          <li>Bài đã lưu trích đúng ấn bản đang dùng: {run.receipt.measures.savedLessonsCitingEditions}</li>
        </ul>
        {run.receipt.rotation && <p>Đổi nguồn riêng từng sổ: {run.receipt.rotation.passedThreshold}/{run.receipt.rotation.checked} sổ đủ
          bằng chứng; {run.receipt.rotation.rotated} nguồn đã đổi.
          {!run.receipt.rotation.writesEnabled && " Đang kiểm tra, chưa tự ghi nguồn."}</p>}
        {run.receipt.discovery && !run.receipt.versionedDiscovery && <div>
          <p>Tra nguồn: {run.receipt.discovery.coveredNotebooks} sổ đủ bằng chứng có bộ tra đã duyệt;
            {' '}{run.receipt.discovery.noApprovedConnector} sổ đủ bằng chứng chưa có bộ tra tương ứng.
            {run.receipt.discovery.status==='disabled' && ' Tra mạng đang tắt.'}
            {run.receipt.discovery.status==='awaiting-entitlement' && ' Chưa có quyền tra công khai còn hiệu lực.'}
          </p>
          {run.receipt.discovery.proposal && <p><a href={run.receipt.discovery.proposal.url}
            target="_blank" rel="noreferrer">Xem liên kết nguồn công khai</a>
            {' '}· {run.receipt.discovery.verifiedProposalNotebooks} sổ đủ điều kiện ở lần kiểm tra này. Đây là nhật ký đề xuất, chưa thêm nguồn vào sổ.</p>}
        </div>}
        {run.receipt.versionedDiscovery && <div>
          <p>Tra phiên bản: {run.receipt.versionedDiscovery.readyNotebooks} sổ qua ngưỡng bằng chứng;
            {' '}{run.receipt.versionedDiscovery.noApprovedConnector} sổ chưa có bộ tra phù hợp.
            {run.receipt.versionedDiscovery.status==='disabled' && ' Đang tắt hoặc nguồn công khai đã tạm dừng.'}</p>
          <ul>{run.receipt.versionedDiscovery.feeds.map(feed=><li key={feed.adapterId}>
            {feed.topic}: {feed.forecastNotebooks} sổ có thể tra; {feed.verifiedProposalNotebooks} sổ có đề xuất đã ghi.
            {feed.status==='awaiting-entitlement' && ' Chưa có quyền tra còn hiệu lực.'}
            {feed.proposals.length>0 && <ul>{feed.proposals.map(proposal=><li key={proposal.url}>
              <a href={proposal.url} target="_blank" rel="noreferrer">{proposal.publisher} {proposal.version}</a>
              {' '}· Chờ rà đúng ấn bản và quyền dùng; chưa thêm vào sổ.
            </li>)}</ul>}
          </li>)}</ul>
        </div>}
        <p>Bốn số trên đo các việc khác nhau: khớp chủ đề hoặc đổi ấn bản không có nghĩa là bài đã dùng nguồn.</p>
        <ul>{Object.entries(run.receipt.outcomes).filter(([,n])=>n>0).map(([key,n])=><li key={key}>{outcomeLabels[key] ?? key} · {n} sổ</li>)}</ul>
        <ul>{run.receipt.families?.map(entry=><li key={entry.family}>
          {entry.selectedEdition ?? entry.family} · {familyLabels[entry.state] ?? entry.state}{entry.refreshDue ? ' · đến hạn làm mới' : ''} · {entry.wantedNotebooks} sổ cần
          · {entry.citations.find(row=>row.id===entry.selectedEdition)?.savedLessons ?? 0} bài đã lưu
        </li>)}</ul>
        <ul>{run.receipt.remaining.map(code=><li key={code}>{remainingLabels[code] ?? code}</li>)}</ul>
      </>}
    </div>}
  </details>;
}
