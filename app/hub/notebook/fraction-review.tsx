"use client";

import {useState} from "react";
import {gradeLocalFractionReview,type LocalFractionExercise} from "../../../lib/lesson-v2/local-fraction-review-question";
import {fieldClass,labelClass} from "../paper-dialog";
import {paperAction,PaperSummary} from "../paper-bits";

export function FractionReview({exercise}:{exercise:LocalFractionExercise}) {
  const [answer,setAnswer]=useState({left:"",right:"",relation:""});
  const [result,setResult]=useState<"correct"|"retry">();
  const [a,b]=exercise.left,[c,d]=exercise.right;
  const valid=/^\d{1,4}$/.test(answer.left) && /^\d{1,4}$/.test(answer.right) && !!answer.relation;
  return <details>
    <PaperSummary>Ôn lỗi phân số</PaperSummary>
    <form className="mt-3 grid gap-2" onSubmit={event=>{
      event.preventDefault();
      if (!valid) return;
      const grade=gradeLocalFractionReview(exercise,Number(answer.left),Number(answer.right),answer.relation);
      if (grade) setResult(grade.correct?"correct":"retry");
    }}>
      <p>So sánh {a}/{b} và {c}/{d} bằng tích chéo.</p>
      <p className="text-sm text-muted">Câu này chấm ngay trên máy, không gửi bài làm và không tính vào điểm.</p>
      <label className={labelClass}>{a} × {d}
        <input className={fieldClass} inputMode="numeric" maxLength={4} value={answer.left}
          onChange={event=>{setAnswer({...answer,left:event.target.value});setResult(undefined);}} />
      </label>
      <label className={labelClass}>{c} × {b}
        <input className={fieldClass} inputMode="numeric" maxLength={4} value={answer.right}
          onChange={event=>{setAnswer({...answer,right:event.target.value});setResult(undefined);}} />
      </label>
      <label className={labelClass}>Dấu giữa hai phân số
        <select className={fieldClass} value={answer.relation}
          onChange={event=>{setAnswer({...answer,relation:event.target.value});setResult(undefined);}}>
          <option value="">Chọn dấu</option>
          <option value="<">Nhỏ hơn (&lt;)</option>
          <option value="=">Bằng (=)</option>
          <option value=">">Lớn hơn (&gt;)</option>
        </select>
      </label>
      <button className={paperAction} disabled={!valid}>Kiểm tra</button>
      {result && <p role="status">{result==="correct"?"Đúng rồi! Hai tích chéo và dấu đều đúng.":"Chưa đúng. Kiểm tra từng tích chéo rồi chọn lại dấu nhé."}</p>}
    </form>
  </details>;
}
