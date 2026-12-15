"use client";

import type { ItemView } from "../../../lib/lesson-v2/store";

export function RevealedSolution({ item, formatText = (text: string) => text }: { item: ItemView; formatText?: (text: string) => string }) {
  if (!item.revealed.solution) return null;
  return <p className="whitespace-pre-wrap font-hand text-[19px] leading-7 text-ok">
    <span className="block text-base">{item.revealed.solutionSeen ? "Đã xem lời giải" : "Lời giải"}</span>
    {formatText(item.revealed.solution)}
    {item.revealed.explanation && <span className="block">{formatText(item.revealed.explanation)}</span>}
  </p>;
}
