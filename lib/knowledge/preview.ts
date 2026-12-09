import type { EvidenceDb } from '../evidence/submit.ts';

type TopicCount = {
  topic: 'de-cefr' | 'en-cefr' | 'zh-hsk';
  notebooks: number;
  open_gaps: number;
  high_gaps: number;
};

export async function knowledgePreview(db: EvidenceDb) {
  const { results } = await db.prepare(`
    WITH allowed(topic_key) AS (VALUES ('de-cefr'), ('en-cefr'), ('zh-hsk')),
    eligible AS (
      SELECT s.id, a.topic_key
      FROM subjects s JOIN allowed a ON a.topic_key = s.topic_key
      WHERE s.sensitivity = 'normal' AND s.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM guardians g WHERE g.learner_id = s.learner_id)
        AND NOT EXISTS (SELECT 1 FROM learner_settings ls WHERE ls.user_id = s.learner_id AND ls.role = 'child')
    )
    SELECT s.topic_key AS topic,
           count(DISTINCT s.id) AS notebooks,
           count(g.id) AS open_gaps,
           count(CASE WHEN g.priority = 'high' THEN 1 END) AS high_gaps
    FROM eligible s
    LEFT JOIN knowledge_gaps g ON g.subject_id = s.id AND g.status IN ('open', 'in_progress')
    GROUP BY s.topic_key
    ORDER BY high_gaps DESC, open_gaps DESC, topic
    LIMIT 3
  `).all<TopicCount>();
  return { topics: results };
}
