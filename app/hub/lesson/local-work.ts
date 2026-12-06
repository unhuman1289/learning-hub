import { sha256Hex } from "../../../lib/hash.ts";
import type { DraftAnswers } from "../../../lib/lesson-v2/actions";

export type PendingSubmission = {
  clientSubmissionId: string;
  draftRevision: number;
  stage: string | null;
  itemIds: string[] | null;
  answers?: DraftAnswers;
};

function isAnswers(value: unknown): value is DraftAnswers {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.values(value).every(entry => entry && typeof entry.answer === "string" &&
      (entry.attachmentIds === undefined || (Array.isArray(entry.attachmentIds) &&
        entry.attachmentIds.every((id: unknown) => typeof id === "string"))));
}

export function parseLocalDraft(value?: string): { revision: number; answers: DraftAnswers } | undefined {
  try {
    const draft = value && JSON.parse(value);
    if (draft && Number.isInteger(draft.revision) && isAnswers(draft.answers)) return draft;
  } catch { /* Leave unrecognised records in storage. */ }
}

export function parseLocalSubmission(value?: string): PendingSubmission | undefined {
  try {
    const input = value && JSON.parse(value);
    if (input && typeof input.clientSubmissionId === "string" && Number.isInteger(input.draftRevision) &&
      (input.answers === undefined || isAnswers(input.answers))) return input;
  } catch { /* Leave unrecognised records in storage. */ }
}

export function sameAnswers(first: DraftAnswers, second: DraftAnswers) {
  const keys = Object.keys(first);
  return keys.length === Object.keys(second).length && keys.every(key =>
    first[key].answer === second[key]?.answer &&
    JSON.stringify(first[key].attachmentIds ?? []) === JSON.stringify(second[key]?.attachmentIds ?? []));
}

export function pendingRequestHash(input: PendingSubmission) {
  // Match parseSubmission/parseDraft, which omit empty attachment lists and normalise absent scope.
  const answers = input.answers && Object.fromEntries(Object.entries(input.answers).map(([id, value]) => [
    id, value.attachmentIds?.length ? { answer: value.answer, attachmentIds: value.attachmentIds } : { answer: value.answer },
  ]));
  return sha256Hex(JSON.stringify({
    clientSubmissionId: input.clientSubmissionId, draftRevision: input.draftRevision,
    stage: input.stage ?? null, itemIds: input.itemIds ?? null, ...(answers ? { answers } : {}),
  }));
}
