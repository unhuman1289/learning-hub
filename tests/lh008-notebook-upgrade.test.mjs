import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { memoryDb } from './d1-adapter.mjs';

const upgrade=readFileSync(new URL('../drizzle/0048_confirm_existing_language_notebooks.sql',import.meta.url),'utf8');

test('only confirmed old language shapes gain intent, without overwriting existing progress, pause or competing intent',()=>{
  const {sqlite}=memoryDb({ through:'0047' });
  sqlite.exec(`
    INSERT INTO subjects(id,learner_id,title,template,status,framework,learning_purpose,target_language,progress_summary,revision,created_by,created_at,updated_at)
    VALUES ('de','A','Deutsch','skill','active',NULL,NULL,NULL,'existing',9,'A','t','t'),
      ('zh','A','汉语','skill','active','{"key":"zh-hsk"}',NULL,NULL,'existing',0,'A','t','t'),
      ('ech','Ếch','Tiếng Đức','skill','active',NULL,NULL,NULL,'existing',4,'Ếch','t','t'),
      ('similar','A','HSK','skill','active','{"key":"zh-hsk"}',NULL,NULL,'',0,'A','t','t'),
      ('different','B','汉语','skill','active',NULL,NULL,NULL,'',0,'B','t','t'),
      ('paused','C','Deutsch','skill','paused',NULL,NULL,NULL,'',0,'C','t','t'),
      ('confirmed','D','Deutsch','skill','active',NULL,'knowledge',NULL,'',0,'D','t','t');
  `);
  sqlite.exec(upgrade);
  sqlite.exec(upgrade);
  const rows=sqlite.prepare('SELECT id,learning_purpose,target_language,progress_summary,revision FROM subjects ORDER BY id').all();
  assert.deepEqual(rows.map(Object.values),[
    ['confirmed','knowledge',null,'',0],['de','language','de-DE','existing',10],['different',null,null,'',0],
    ['ech','language','de-DE','existing',5],['paused',null,null,'',0],['similar',null,null,'',0],['zh','language','zh-CN','existing',1],
  ]);
  sqlite.close();
});
