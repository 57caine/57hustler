import test from 'node:test';
import assert from 'node:assert/strict';
import {selectDueSlot as due} from '../scripts/lib/threads-daily-slots.mjs';
const lens=[17,18,19,20,21,22].map(day=>({brand:'lens',day}));
const travel=[{day:32},{day:33}];
const d='2026-12-17', legacy='15 1,4,7,10 * * *', evening='15 12,13 * * 2,4';
const select=(time,event='schedule',cron=legacy,date=d,posts=lens)=>due(date,time,event,cron,posts,travel);
for(const [name,check] of [
 ['legacy lunchtime fallback',()=>assert.equal(select('13:15').day,19)],
 ['workflow completion fallback',()=>assert.equal(select('21:20','workflow_run','').day,20)],
 ['legacy evening fallback',()=>assert.equal(select('22:15','schedule',evening).day,20)],
 ['current date only',()=>assert.equal(select('21:20','workflow_run','','2026-12-18').day,22)],
 ['no prior-day replay at 06:00',()=>assert.equal(select('06:00','workflow_run',''),null)],
 ['delayed primary at 06:00 rejected',()=>assert.throws(()=>select('06:00','schedule','15 12 * * *'),/Missed/)],
 ['no early fallback',()=>assert.equal(select('12:14'),null)],
 ['90 minute boundary',()=>assert.equal(select('13:45').day,19)],
 ['91 minutes rejected',()=>assert.equal(select('13:46'),null)],
 ['manual never publishes',()=>assert.equal(select('12:30','workflow_dispatch',''),null)],
 ['unknown schedule never publishes',()=>assert.equal(select('12:30','schedule','unknown'),null)],
 ['travel lunch unused trigger reused',()=>assert.equal(select('12:30','schedule','30 3 * * *').day,19)],
 ['travel regular evening preserved',()=>assert.equal(select('20:30','schedule','30 11 * * *','2026-12-18').brand,'rakutabi')],
 ['travel non-scheduled day preserved',()=>assert.equal(select('20:30','schedule','30 11 * * *'),null)],
 ['missing draft remains missing',()=>assert.equal(select('13:15','schedule',legacy,d,[]).status,'missing-draft')],
 ['first lunch still omitted',()=>assert.equal(select('13:15','schedule',legacy,'2026-12-16'),null)],
 ['primary and fallback target same ID for downstream dedup',()=>assert.deepEqual(select('21:20','schedule','15 12 * * *'),select('21:20','workflow_run',''))],
 ['malformed time rejected',()=>assert.throws(()=>select('25:00'),/Invalid JST time/)]
])test(name,check);

import {selectDueSlots,planSlot} from '../scripts/lib/threads-daily-slots.mjs';
const l=[{brand:'lens',day:52},{brand:'lens',day:51}],r=[{day:40}];
test('January licensed travel ledger enables next scheduled evening',()=>assert.equal(planSlot('2027-01-01','30 11 * * *',r).status,'ready'));
test('January missing licensed draft remains missing',()=>assert.equal(planSlot('2027-01-01','30 11 * * *',[]).status,'missing-draft'));
test('overlap plans both independent brands',()=>assert.deepEqual(selectDueSlots('2027-01-01','21:30','schedule','45 3,4,11,12,13 * * *',[{brand:'lens',day:50}],r).map(p=>p.brand),['rakutabi','lens']));
test('no past-day nor early replay',()=>assert.deepEqual(selectDueSlots('2027-01-02','00:30','schedule','45 3,4,11,12,13 * * *',l,r),[]));
