// Through the lesson/item/attempt number index, at most one latest attempt is read per item.
export const latestAttemptSql = (item: string, lesson: string, learner: string) =>
  `SELECT id FROM attempts WHERE lesson_id=${lesson} AND item_id=${item} AND learner_id=${learner}
    ORDER BY attempt_no DESC LIMIT 1`;
