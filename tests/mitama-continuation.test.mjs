import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mitamaDayForDate, mitamaDayAt } from '../scripts/lib/mitama-schedule.mjs';
import { buildOrganicMessage } from '../scripts/lib/organic-threads-message.mjs';
const posts = JSON.parse(readFileSync('data/mitama-threads-posts.json')).posts;
const drafts = posts.filter(p => p.day >= 39 && p.day <= 45);
test('finite November dates retain old mapping and map seven new drafts', () => {
  for (let day = 1; day <= 28; day++) {
    const n = mitamaDayForDate(`2026-11-${String(day).padStart(2, '0')}`);
    assert.equal(n, day + 17);
    assert.equal(posts.filter(p => p.day === n).length, 1);
  }
  for (const date of ['2026-10-31','2026-11-00','2026-12-13','2027-11-01','2026-11-1','2026-11-99']) {
    assert.throws(() => mitamaDayForDate(date));
  }
});
test('JST day boundaries stop at expiry and do not use the prior UTC day', () => {
  assert.throws(() => mitamaDayAt(new Date('2026-10-31T14:59:59Z')));
  assert.equal(mitamaDayAt(new Date('2026-10-31T15:00:00Z')), 18);
  assert.equal(mitamaDayAt(new Date('2026-11-07T15:00:00Z')), 25);
  assert.equal(mitamaDayAt(new Date('2026-11-28T14:59:59Z')), 45);
  assert.throws(()=>mitamaDayAt(new Date('2026-11-28T15:00:00Z')));
  assert.throws(()=>mitamaDayForDate('2026-12-15'));
  assert.equal(mitamaDayForDate('2026-12-16'),46);
  assert.equal(mitamaDayForDate('2026-12-29'),59);
  assert.equal(mitamaDayForDate('2026-12-30'),60);
  for(let i=0;i<33;i++){const d=new Date(Date.UTC(2026,11,30+i)).toISOString().slice(0,10);assert.equal(mitamaDayForDate(d),60+i);}
  assert.throws(()=>mitamaDayForDate('2027-02-01'));
});
test('seven reviewed drafts match, fit, remain unique and dry-run without credentials', () => {
  assert.equal(posts.length, 92);
  assert.equal(new Set(posts.map(p => p.text)).size, 92);
  for (const draft of drafts) {
    const p = posts.find(p => p.day === draft.day);
    assert.equal(p.text, draft.text);
    const message = buildOrganicMessage(p, 'mitama');
    assert.ok(message.length <= 500 && message.includes('?'));
    assert.match(message, /japan|japanese/i);
    const r = spawnSync(process.execPath, ['scripts/post-organic-threads.mjs','--brand','mitama','--day',String(p.day)], { encoding:'utf8',env:{} });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).message, message);
  }
});
test('workflow keeps retry hours, identity credentials, opt-in and serial execution', () => {
  const w = readFileSync('.github/workflows/mitama-threads-post.yml', 'utf8');
  assert.match(w, /cron: '15 0,3,6,9 \* \* \*'/);
  assert.match(w, /node scripts\/lib\/mitama-schedule.mjs >> "\$GITHUB_OUTPUT"/);
  assert.match(w, /cancel-in-progress: false/);
  assert.match(w, /MITAMA_THREADS_USER_ID/);
  assert.match(w, /default: false/);
  for (let d=39;d<=45;d++) assert.ok(w.includes(`- '${d}'`));
});
function publish(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'mitama-next-'));
  const mock = join(dir, 'fetch.mjs');
  writeFileSync(mock, `
    globalThis.fetch=async(url,options={})=>{
      const reply=data=>({ok:true,status:200,json:async()=>data});
      if(String(url).includes('/me?')) return reply({id:'123',username:${JSON.stringify(scenario === 'wrong' ? 'wrong.account' : 'mitama.wisdom')}});
      if(!options.method) return reply(${JSON.stringify(scenario === 'duplicate' ? {data:[{id:'999',text:posts.find(p=>p.day===39).text}]} : {data:[],paging:{next:'https://invalid.test',cursors:{after:'same'}}})});
      console.log('UNEXPECTED_WRITE');throw new Error('No real writes allowed');
    };`);
  try { return spawnSync(process.execPath, ['--import',mock,'scripts/post-organic-threads.mjs','--brand','mitama','--day','39','--publish'], {
    encoding:'utf8',env:{ENABLE_ORGANIC_THREADS_PUBLISH:'true',MITAMA_THREADS_USER_ID:'123',MITAMA_THREADS_ACCESS_TOKEN:'test-only'},
  }); } finally { rmSync(dir,{recursive:true,force:true}); }
}
test('existing duplicate, wrong account and incomplete history never publish', () => {
  for (const s of ['duplicate','wrong','incomplete']) {
    const r = publish(s);
    assert.equal(r.stdout.includes('UNEXPECTED_WRITE'), false);
    if(s==='duplicate') {assert.equal(r.status,0);assert.match(r.stdout,/skipped-already-published/);assert.match(r.stdout,/"postId":"999"/);}
    else assert.notEqual(r.status,0);
  }
});
test('upper bound and unauthorized publication fail closed', () => {
  for (const args of [ ['--brand','mitama','--day','93'], ['--brand','lens','--day','111'], ['--brand','rakutabi','--day','40'], ['--brand','mitama','--day','39','--publish'] ]) {
    const r=spawnSync(process.execPath,['scripts/post-organic-threads.mjs',...args],{encoding:'utf8',env:{}});
    assert.notEqual(r.status,0);
  }
});

test('all 31 existing posts including duplicate aliases remain unchanged', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(posts.slice(0,31))).digest('hex'), '7d6d89881f194fb73c4893659f82caf475cda9469feecb6caa541eb0bd970395');
  assert.equal(drafts.length, 7);
  assert.equal(mitamaDayAt(new Date('2026-11-14T15:00:00Z')),32);
});

test('all 38 prior posts and their duplicate aliases remain unchanged', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(posts.slice(0,38))).digest('hex'), '4902461442d3e5d62b28b8c09550b0d83994a80f2c698f0f28c38e3293b82c37');
  assert.equal(mitamaDayAt(new Date('2026-11-21T15:00:00Z')),39);
});

test('January MITAMA inventory is unique, editorially valid and dry-runnable without credentials',()=>{for(const p of posts.filter(p=>p.day>=60)){assert.ok(p.status.startsWith('reviewed_scheduled_'));assert.ok(p.text.length<=500&&p.text.includes('?'));const r=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','mitama','--day',String(p.day)],{encoding:'utf8',env:{}});assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).message,p.text);}});
