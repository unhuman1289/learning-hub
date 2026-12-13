import type { DeskProgress } from "../../lib/desk-progress";
import type { StudyDay } from "../../lib/study-sql";

const weekdays = ["T2", "T3", "T4", "T5", "T6", "T7", "CN"];
const dateLabel = (day: string) => `${day.slice(8)}/${day.slice(5, 7)}`;
const unavailable = "Chưa tải được số liệu.";

export function DeskCharts({ study, progress, loading, readOnly }: {
  study?: StudyDay; progress?: DeskProgress; loading: boolean; readOnly: boolean;
}) {
  const { week, rhythm, review } = progress ?? {};
  const waiting = loading ? "Đang tải…" : unavailable;
  const seconds = study ? Object.values(study.seconds).reduce<number>((sum, seconds) => sum + (seconds ?? 0), 0) : 0;
  const minutes = Math.floor(seconds / 60);
  const goal = study?.targetMinutes;
  const reviewMessage = review && {
    empty: "Chưa có lượt làm bài phù hợp trong 7 ngày qua.",
    waiting: "Đang chờ chấm. Chưa đủ dữ liệu về lỗi lặp lại.",
    insufficient: "Chưa đủ dữ liệu có nhãn lỗi lặp lại.",
    limited: "Có quá nhiều lượt làm bài để tổng hợp 7 ngày qua.",
    ready: "",
  }[review.evidence];

  return <section className="lh-desk-charts" aria-labelledby="desk-progress-heading">
    <h2 id="desk-progress-heading">Tiến độ học</h2>
    <section className="lh-desk-tile lh-desk-progress" aria-label="Thời gian học hôm nay và bài đã hoàn thành tuần này">
      {goal ? <div className="lh-desk-today">
        <svg viewBox="0 0 52 52" width="48" height="48" aria-hidden="true">
          <circle className="lh-ring-track" cx="26" cy="26" r="20" />
          {seconds > 0 && <circle className="lh-ring-value" cx="26" cy="26" r="20" pathLength="100"
            strokeDasharray={`${Math.min(100, seconds * 100 / (goal * 60))} 100`} transform="rotate(-90 26 26)" />}
        </svg>
        <div><strong>{minutes}<small> / {goal} phút</small></strong><span>Đã học hôm nay</span></div>
      </div> : <p>{waiting}</p>}
      <div className="lh-desk-assigned">
        {week?.assigned ? <>
          <strong>{week.completed}/{week.assigned} bài</strong>
          <span>Đã xong trong số bài giao tuần này</span>
          <div className="lh-desk-bar" aria-hidden="true"><i style={{ width: `${week.completed * 100 / week.assigned}%` }} /></div>
        </> : <p>{week ? "Tuần này chưa có bài được giao." : loading ? "Đang tải bài giao…" : "Chưa có số liệu bài giao tuần này."}</p>}
        {!!week?.waiting && <span className="lh-desk-waiting">{week.waiting} bài giao tuần này đang chờ chấm</span>}
      </div>
    </section>
    <div className="lh-desk-insights">
      <section className="lh-desk-tile" aria-labelledby="desk-rhythm-heading">
        <div className="lh-desk-tile-head">
          <h3 id="desk-rhythm-heading">Nhịp học tuần này</h3>
          {rhythm && <span>{dateLabel(rhythm.days[0].date)}–{dateLabel(rhythm.days[6].date)}</span>}
        </div>
        {rhythm && progress ? <>
          <p className="lh-desk-streak">{rhythm.streak
            ? <><strong>{rhythm.streak}{rhythm.streakCapped ? "+" : ""} ngày</strong> liên tiếp</>
            : "Chưa có chuỗi ngày học"}</p>
          <ul className="lh-desk-week" aria-label="Ngày có ít nhất 2 phút học, theo giờ Berlin">
            {rhythm.days.map(({ date, studied }, index) => {
              const today = date === progress.day;
              const future = date > progress.day;
              const state = future ? "chưa đến" : studied ? "đã học" : "chưa đủ 2 phút học";
              return <li key={date} data-today={today || undefined} aria-current={today ? "date" : undefined}>
                <span>{weekdays[index]}</span>
                <b data-tone={future ? "future" : studied ? "done" : "off"} aria-hidden="true">{studied ? "✓" : "·"}</b>
                <span className="sr-only"> {dateLabel(date)}, {state}</span>
              </li>;
            })}
          </ul>
          <p className="lh-desk-review-caption">Tính từ 2 phút học mỗi ngày, theo giờ Berlin.</p>
        </> : <p>{waiting}</p>}
      </section>
      <section className="lh-desk-tile" aria-labelledby="desk-review-heading">
        <div className="lh-desk-tile-head"><h3 id="desk-review-heading">Cần ôn thêm</h3><span>7 ngày qua</span></div>
        {readOnly ? <p>Hiển thị trong hồ sơ của người học.</p> : <>
          <p className="lh-desk-review-caption">Mẫu lỗi đã xác nhận, tính theo lần làm đầu</p>
          {review?.issues.length ? <ol className="lh-desk-review">
            {review.issues.map(({ id, label, notebook, skill, count }) => <li key={id}>
              <span>{label} <small>· {notebook} · {skill}</small></span><strong>{count} <small>lần</small></strong>
              <div className="lh-desk-bar" aria-hidden="true"><i style={{ width: `${count * 100 / review.issues[0].count}%` }} /></div>
            </li>)}
          </ol> : <p>{reviewMessage || waiting}</p>}
          {review?.waiting && review.evidence === "ready" && <p className="lh-desk-waiting">Còn bài đang chờ chấm.</p>}
        </>}
      </section>
    </div>
  </section>;
}
