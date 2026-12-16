import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {buildOrganicMessage,isOrganicDuplicate} from '../scripts/lib/organic-threads-message.mjs';
const posts=JSON.parse(readFileSync('data/organic-threads-posts-20261013.json','utf8')).posts;
test('safe and unique organic drafts',()=>{
 assert.equal(posts.length,128);
 assert.equal(new Set(posts.map(p=>p.text)).size,posts.length);
 assert.equal(new Set(posts.map(p=>p.brand+':'+p.day)).size,posts.length);
 for(const p of posts){
  assert.ok(['rakutabi','lens'].includes(p.brand));
  assert.ok(Number.isInteger(p.day) && p.day>=1 && p.day<=(p.brand==='rakutabi'?18:110));
  assert.ok(p.text.length>0 && p.text.length<=500);
  assert.ok(!p.text.includes('http'));
  assert.ok(!p.text.includes('【PR】'));
 }
});
test('all drafts dry-run without credentials',()=>{
 for(const p of posts){
  const r=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand',p.brand,'--day',String(p.day)],{encoding:'utf8',env:{}});
  if(p.brand==='rakutabi'){
   if(![16,17,18].includes(p.day)){assert.equal(r.status,0,r.stderr);const skipped=JSON.parse(r.stdout);assert.equal(skipped.status,'skipped-no-licensed-photos');assert.equal(skipped.published,false);continue;}
   assert.equal(r.status,0,r.stderr);
   const out=JSON.parse(r.stdout);
   assert.equal(out.photos.length,3);
   assert.ok(out.photos.every(photo=>photo.url.includes('wikimedia.org')));
   assert.match(out.reply,/hb\.afl\.rakuten\.co\.jp/);
   continue;
  }
  assert.equal(r.status,0,r.stderr);
  const out=JSON.parse(r.stdout);
  assert.equal(out.mode,'dry-run');
  if(p.url){assert.equal(out.message,p.text+'\n\n【広告】\n'+p.url);assert.ok(out.message.includes(p.text));assert.ok(out.message.endsWith(p.url));assert.ok(out.message.length<=500);}else{assert.equal(out.message,p.text);}
 }
});
test('publish is disabled without explicit switch',()=>{
 const r=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','rakutabi','--day','1','--publish'],{encoding:'utf8',env:{}});
 assert.equal(r.status,0,r.stderr);
 const skipped=JSON.parse(r.stdout);
 assert.equal(skipped.status,'skipped-no-licensed-photos');
 assert.equal(skipped.published,false);
});
test('scheduled extension has valid unique drafts and preserves alternate-day cadence',()=>{
 const workflow=readFileSync('.github/workflows/brand-threads-organic-pilot.yml','utf8');
 const rows=[...workflow.matchAll(/(2026-\d{2}-\d{2})\) BRAND=(lens|rakutabi); DAY=(\d+) ;;/g)]
  .map(([,date,brand,day])=>({date,brand,day:Number(day)}));
 assert.equal(new Set(rows.map(x=>x.date)).size,rows.length);
 assert.equal(new Set(rows.map(x=>x.brand+':'+x.day)).size,rows.length);
 for(const row of rows) assert.ok(row.brand==='rakutabi'&&row.day>=19&&row.day<=39 || posts.some(p=>p.brand===row.brand&&p.day===row.day),JSON.stringify(row));
 const extension=rows.filter(x=>x.date>='2026-10-28');
 assert.equal(extension.length,60);
 assert.equal([...extension].sort((a,b)=>a.date.localeCompare(b.date)).at(-1).date,'2026-12-31');
 for(const brand of ['lens','rakutabi']){
  const days=extension.filter(x=>x.brand===brand).map(x=>Date.parse(x.date));
  for(let i=1;i<days.length;i++) { const gap=days[i]-days[i-1]; assert.equal(gap,brand==='lens'&&days[i]===Date.parse('2026-11-29')?12*86400000:2*86400000); }
 }
 assert.match(workflow,/cron: '15 1,4,7,10 \* \* \*'/);
 assert.match(workflow,/\*\) echo "No scheduled content for \$TODAY"; exit 0/);
});
test('Lens article links retain disclosure and attribution',()=>{
 const linked=posts.filter(p=>p.url&&p.brand==='lens');
 assert.deepEqual(linked.filter(p=>p.day<=45).map(p=>p.brand+':'+p.day),['lens:7','lens:8','lens:9','lens:10','lens:11','lens:17','lens:18','lens:20','lens:21','lens:24','lens:26','lens:28','lens:30','lens:32','lens:34','lens:35','lens:37','lens:39','lens:41','lens:43','lens:45']);
 for(const p of linked){
  const message=buildOrganicMessage(p,p.brand);
  assert.equal(message,p.text+'\n\n【広告】\n'+p.url);
  const url=new URL(p.url);
  assert.equal(url.origin,p.day===17?'https://jarvis-affiliate.vercel.app':'https://www.lens-navi.jp');
  assert.equal(url.searchParams.get('utm_content'),'lens_day_'+p.day);
  if(p.day<=17) assert.equal(p.previousTexts.length,p.day===17?2:1);
  else { assert.equal(isOrganicDuplicate({text:'【PR】\n'+p.text+'\n\n'+p.url},p,message),true); assert.throws(()=>buildOrganicMessage({...p,url:p.url+'&extra=1'},'lens')); }
 }
 assert.ok(posts.filter(p=>p.brand==='rakutabi'&&p.day!==9).every(p=>!p.url));
});
test('unsafe destinations and broken attribution fail before publishing',()=>{
 const p=posts.find(p=>p.brand==='lens'&&p.day===7);
 for(const url of [p.url.replace('www.lens-navi.jp','www.lens-navi.jp.evil.test'),p.url.replace('https:','http:'),p.url+'&access_token=unexpected',p.url.replace('lens_day_7','lens_day_8'),p.url.replace('/column/','/api/')]){
  assert.throws(()=>buildOrganicMessage({...p,url},'lens'));
 }
 assert.throws(()=>buildOrganicMessage(p,'rakutabi'));
 assert.throws(()=>buildOrganicMessage({...p,text:'あ'.repeat(500)},'lens'),/500/);
});
test('changed copy and earlier unlinked copy cannot republish the same Lens campaign',()=>{
 const p=posts.find(p=>p.brand==='lens'&&p.day===7);
 const message=buildOrganicMessage(p,'lens');
 for(const text of [message,p.text,p.previousTexts[0],'前の文章\n\n'+p.url]){
  assert.equal(isOrganicDuplicate({text},p,message),true);
 }
 assert.equal(isOrganicDuplicate({text:'別の投稿'},p,message),false);
 assert.equal(isOrganicDuplicate({},p,message),false);
});

test('Ito pilot is disclosed, scoped, attributed and deduplicates the earlier draft',()=>{
 const p=posts.find(p=>p.brand==='rakutabi'&&p.day===9);
 const message=buildOrganicMessage(p,'rakutabi');
 assert.equal(message,p.text+'\n\n【広告】\n'+p.url);
 assert.ok(message.endsWith(p.url));
 assert.ok(message.length<=500);
 assert.equal(new URL(p.url).pathname,'/area/ito');
 assert.equal(p.previousTexts.length,1);
 for(const text of [message,p.text,p.previousTexts[0],'旧文面\n'+p.url])
  assert.equal(isOrganicDuplicate({text},p,message),true);
 for(const url of [p.url.replace('/area/ito','/area/atami'),p.url.replace('rakutabi-nine.vercel.app','rakutabi-nine.vercel.app.evil.test'),p.url.replace('https:','http:'),p.url.replace('rakutabi_day_9','rakutabi_day_10'),p.url+'&access_token=bad',p.url.replace('rakutabi_ito_202610','other'),p.url+'&utm_source=threads']){
  assert.throws(()=>buildOrganicMessage({...p,url},'rakutabi'));
 }
 assert.throws(()=>buildOrganicMessage({...p,day:10},'rakutabi'));
 assert.throws(()=>buildOrganicMessage(p,'lens'));
 assert.throws(()=>buildOrganicMessage(p,'mitama'));
});

test('same-day fallback respects start hours, expiry and manual opt-in', t=>{
 const dir=mkdtempSync(join(tmpdir(),'posting-fallback-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const output=join(dir,'out');
 const w=readFileSync('.github/workflows/brand-threads-organic-pilot.yml','utf8');
 assert.match(w,/workflow_run.event == 'schedule'/);assert.match(w,/head_branch == 'main'/);assert.match(w,/conclusion == 'success'/);
 assert.match(w,/cancel-in-progress: false/);
 const plan=w.split('        run: |\n')[1].split('\n      - name:')[0]
 .replace('TODAY="$(TZ=Asia/Tokyo date +%F)"','TODAY="$TEST_DATE"')
 .replace('JST_HOUR="$(TZ=Asia/Tokyo date +%H)"','JST_HOUR="$TEST_HOUR"');
 for(const [date,hour,event,publish] of [
 ['2026-11-10','20','schedule',false],['2026-11-10','21','schedule',true],
 ['2026-11-10','23','workflow_run',true],['2026-11-10','08','workflow_run',false],
 ['2026-11-08','14','schedule',false],['2026-11-08','16','schedule',true],
 ['2026-11-11','09','workflow_run',false],['2026-11-11','10','workflow_run',true],
 ['2026-11-19','22','workflow_run',false],
 ['2026-11-20','10','schedule',true],
 ['2026-11-22','15','schedule',true],
 ['2026-11-30','22','workflow_run',false],
 ['2026-12-02','22','workflow_run',false],
 ['2026-12-30','10','workflow_run',false],
 ['2026-12-31','22','workflow_run',false],['2027-01-01','22','workflow_run',false],['2027-11-10','22','schedule',false],
 ['2026-11-10','22','workflow_dispatch',false]]){
 writeFileSync(output,'');
 const r=spawnSync('bash',['-c',plan],{encoding:'utf8',env:{PATH:process.env.PATH,TEST_DATE:date,TEST_HOUR:hour,EVENT_NAME:event,SCHEDULE_CRON:'15 1,4,7,10 * * *',MANUAL_PUBLISH:'false',GITHUB_OUTPUT:output}});
 assert.equal(r.status,0,r.stderr);
 assert.equal(readFileSync(output,'utf8').includes('publish=true'),publish,date+' '+hour+' '+event);
 }
 for(const day of [12,13,14]){
 const p=posts.find(p=>p.brand==='rakutabi'&&p.day===day);
 assert.ok(isOrganicDuplicate({text:p.previousTexts[0]},p,buildOrganicMessage(p,p.brand)));
 }
});

test('24lens direct launch is restricted to exact day 17 article and attribution', () => {
 const p=posts.find(x=>x.brand==='lens'&&x.day===17);
 const msg=buildOrganicMessage(p,'lens');
 assert.equal(msg,p.text+'\n\n【広告】\n'+p.url);
 assert.match(msg,/jarvis-affiliate\.vercel\.app\/lp\/24lens-order-check\//);
 assert.ok(msg.length<=500);
 for(const url of [
   p.url.replace('jarvis-affiliate.vercel.app','jarvis-affiliate.vercel.app.evil.test'),
   p.url.replace('/lp/24lens-order-check/','/lp/another/'),
   p.url.replace('utm_campaign=24lens_pilot','utm_campaign=wrong'),
   p.url+'&access_token=bad',
   p.url.replace('https:','http:')
 ]) assert.throws(()=>buildOrganicMessage({...p,url},'lens'));
 assert.throws(()=>buildOrganicMessage({...p,day:16},'lens'));
});

test('every November and December Rakutabi slot has licensed media; publish still requires authorization',()=>{
 for(let day=19;day<=39;day++){
  const dry=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','rakutabi','--day',String(day)],{encoding:'utf8',env:{PATH:process.env.PATH}});
  assert.equal(dry.status,0,dry.stderr);
  const out=JSON.parse(dry.stdout);
  assert.equal(out.mode,'dry-run');
  assert.ok(out.photos.length>=1&&out.photos.length<=6);
  assert.match(out.reply,/hb\.afl\.rakuten\.co\.jp/);
  const blocked=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','rakutabi','--day',String(day),'--publish'],{encoding:'utf8',env:{PATH:process.env.PATH}});
  assert.notEqual(blocked.status,0);
  assert.match(blocked.stderr,/Publish not authorized/);
 }
 const r=spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','rakutabi','--day','40'],{encoding:'utf8',env:{PATH:process.env.PATH}});
 assert.notEqual(r.status,0);
});

test('December calendar covers 15 alternating days through year-end with no blank-day publishing', () => {
 const workflow=readFileSync('.github/workflows/brand-threads-organic-pilot.yml','utf8');
 const days=[...workflow.matchAll(/2026-12-(\d{2})\) BRAND=rakutabi; DAY=(\d+) ;;/g)].map(([,date,n])=>({date:Number(date),n:Number(n)}));
 assert.equal(days.length,15);
 assert.deepEqual(days.map(x=>x.date),[2,4,6,8,10,12,14,16,18,20,22,24,26,28,30]);
 assert.deepEqual(days.map(x=>x.n),Array.from({length:15},(_,i)=>25+i));
 assert.doesNotMatch(workflow,/2026-12-31\) BRAND=rakutabi/);
});

test('new daily planner gives four distinct brand/slot identities and never invents missing drafts',async()=>{
 const {planSlot,slots}=await import('../scripts/lib/threads-daily-slots.mjs');
 const travel=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8')).posts;
 assert.equal(slots.length,4);
 const plans=slots.map(s=>planSlot('2026-12-16',s.cron,s.brand==='lens'?posts:travel)).filter(Boolean);
 assert.deepEqual(plans.map(p=>[p.brand,p.slot,p.day,p.status]),[['rakutabi','evening',32,'ready'],['lens','evening',18,'ready']]);
 assert.equal(planSlot('2026-12-17',slots[0].cron,posts).day,19);
 assert.equal(planSlot('2026-12-17',slots[3].cron,posts).day,20);
 assert.equal(planSlot('2026-12-30',slots[0].cron,posts).day,45);
 assert.equal(planSlot('2026-12-30',slots[3].cron,posts).day,46);
 assert.equal(planSlot('2026-12-15',slots[3].cron,posts),null);
 assert.equal(planSlot('2026-12-17',slots[2].cron,travel),null);
 assert.equal(planSlot('2026-11-28',slots[0].cron,posts),null);
 assert.equal(planSlot('2026-11-29','15 1,4,7,10 * * *',posts),null);
 assert.equal(planSlot('2027-01-01',slots[0].cron,posts).status,'ready');
 for(let i=0;i<33;i++){const d=new Date(Date.UTC(2026,11,30+i)).toISOString().slice(0,10);for(const slot of [slots[0],slots[3]]) assert.equal(planSlot(d,slot.cron,posts).status,'ready');}
 assert.equal(planSlot('2027-02-01',slots[0].cron,posts).status,'missing-draft');
 assert.throws(()=>planSlot('2026-11-31',slots[0].cron,posts));
 const w=readFileSync('.github/workflows/brand-threads-organic-pilot.yml','utf8');
 for(const s of slots)assert.ok(w.includes("cron: '"+s.cron+"'"));
 assert.match(w,/node scripts\/plan-threads-daily.mjs/);
 assert.match(w,/github.ref == 'refs\/heads\/main'/);
});
