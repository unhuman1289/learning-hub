import {test} from 'node:test';
import assert from 'node:assert/strict';
import {berlinDay,cutoffFor,canAdvance,nextBerlinCutoff} from '../lib/daily-policy.ts';
test('Berlin date and midnight cutoff follow winter, summer and DST changes',()=>{
 assert.equal(berlinDay(new Date('2026-10-07T22:30:00Z')),'2026-10-08');
 assert.equal(cutoffFor('2026-01-15'),'2026-01-14T23:00:00.000Z');
 assert.equal(cutoffFor('2026-07-15'),'2026-07-14T22:00:00.000Z');
 assert.equal(cutoffFor('2026-03-29'),'2026-03-28T23:00:00.000Z');
 assert.equal(cutoffFor('2026-10-25'),'2026-10-24T22:00:00.000Z');
 assert.equal(nextBerlinCutoff('2026-10-25'),'2026-10-25T23:00:00.000Z');
 assert.equal(nextBerlinCutoff('2027-03-28'),'2027-03-28T22:00:00.000Z');
 assert.equal(canAdvance({assignedDate:'2026-10-06',completedAt:null},'2026-10-07'),false);
 assert.equal(canAdvance({assignedDate:'2026-10-06',completedAt:'2026-10-07T01:01:00.000Z'},'2026-10-07'),false);
});
