import {test} from 'node:test';
import assert from 'node:assert/strict';
import {studyElapsedSeconds,STUDY_IDLE_MS} from '../app/hub/study-clock-window.ts';

test('clock counts a partial final visible segment, not asleep/offline/backward gaps',()=>{
  assert.equal(studyElapsedSeconds(5000,7200,0,true),2.2);
  assert.equal(studyElapsedSeconds(5000,7200,0,false),0);
  assert.equal(studyElapsedSeconds(5000,15500,0,true),0);
  assert.equal(studyElapsedSeconds(5000,4000,0,true),0);
});

test('clock clips exactly at the inactivity boundary, never backfills with new activity',()=>{
  assert.equal(studyElapsedSeconds(STUDY_IDLE_MS-1250,STUDY_IDLE_MS+1000,0,true),1.25);
  assert.equal(studyElapsedSeconds(STUDY_IDLE_MS+1000,STUDY_IDLE_MS+2000,0,true),0);
  assert.equal(studyElapsedSeconds(STUDY_IDLE_MS+2000,STUDY_IDLE_MS+5000,STUDY_IDLE_MS+2000,true),3);
});
