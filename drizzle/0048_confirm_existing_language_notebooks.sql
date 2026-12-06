-- These legacy notebook shapes were verified on the live app as language sổ.
-- Do not infer language for similarly named subjects, or touch existing intent or work.
UPDATE subjects
SET learning_purpose = 'language',
    target_language = CASE title WHEN 'Deutsch' THEN 'de-DE' WHEN 'Tiếng Đức' THEN 'de-DE' WHEN '汉语' THEN 'zh-CN' END,
    revision = revision + 1
WHERE setup_protocol = 1 AND learning_purpose IS NULL AND target_language IS NULL
  AND legacy_track IS NULL AND system_kind IS NULL AND sensitivity = 'normal' AND status = 'active'
  AND ((title IN ('Deutsch', 'Tiếng Đức') AND framework IS NULL)
    OR (title = '汉语' AND json_extract(framework, '$.key') = 'zh-hsk'));
