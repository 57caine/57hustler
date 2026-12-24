import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const run=(day,...args)=>spawnSync(process.execPath,['scripts/post-organic-threads.mjs','--brand','rakutabi','--day',String(day),...args],{encoding:'utf8',env:{...process.env,ENABLE_ORGANIC_THREADS_PUBLISH:'false'}});
test('day16 has three independently licensed photos and booking reply content',()=>{
 const r=run(16);
 assert.equal(r.status,0,r.stderr);
 const v=JSON.parse(r.stdout);
 assert.equal(v.mode,'dry-run');
 assert.equal(v.hotelNo,2013);
 assert.equal(v.photos.length,3);
 assert.deepEqual(v.photos.map(p=>p.rights.owner),['Volfgang','Kounosu','Morio']);
 assert.ok(v.photos.every(p=>p.rights.license && p.rights.proofUrl && p.rights.scope.includes('Threads')));
 assert.ok(v.photoCredits.some(text=>text.includes('Kounosu')));
 assert.ok(v.photoCredits.every(text=>text.length<=500));
 assert.match(v.reply,/ホテルニューグランド/);
 assert.match(v.reply,/【PR】楽天トラベル\nhttps:\/\//);
 assert.match(v.caption,/^予約案内にはアフィリエイト広告を利用しています。\n\n/);
 assert.match(v.reply,/hb\.afl\.rakuten\.co\.jp/);
 assert.ok(v.photos.every(p=>p.url.includes('upload.wikimedia.org')));
 assert.equal(v.nearbySources.length,2);
});
test('publishing remains disabled without authorized credentials',()=>{
 const r=run(16,'--publish');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/Publish not authorized/);
});

test('photo counts: zero skips, one is IMAGE, two through six are CAROUSEL, seven rejected',async()=>{
 const {selectPhotoMedia}=await import('../scripts/lib/rakutabi-photo-policy.mjs');
 assert.equal(selectPhotoMedia([]),'SKIP');
 assert.equal(selectPhotoMedia([1]),'IMAGE');
 for(const n of [2,3,4,5,6]) assert.equal(selectPhotoMedia(Array(n).fill(1)),'CAROUSEL');
 assert.throws(()=>selectPhotoMedia(Array(7).fill(1)),/Maximum 6/);
 assert.throws(()=>selectPhotoMedia(null),/array/);
});

test('six photos fit in multiple copyright replies when required',async()=>{
 const {photoCreditMessages}=await import('../scripts/lib/rakutabi-photo-policy.mjs');
 const photos=Array.from({length:6},(_,i)=>({
  rights:{owner:'Photographer '+i,license:'CC BY-SA 4.0',proofUrl:'https://commons.wikimedia.org/wiki/File:Hotel_photo_'+i+'.jpg',licenseUrl:'https://creativecommons.org/licenses/by-sa/4.0/'}
 }));
 const replies=photoCreditMessages(photos);
 assert.ok(replies.length>=2);
 assert.ok(replies.every(reply=>reply.length<=500));
 for(let i=0;i<6;i++)assert.ok(replies.some(reply=>reply.includes('Photographer '+i)));
});

test('API diagnostics preserve cause and codes while removing credentials and URLs',async()=>{
 const {threadsApiError}=await import('../scripts/lib/threads-api-error.mjs');
 const token='fixture-token+with/slash';
 const message=threadsApiError('carousel-container',400,{
  code:100,error_subcode:2207008,is_transient:false,
  message:'Media is not ready\n'+token+' '+encodeURIComponent(token)+' '+new URLSearchParams({t:token}).toString().slice(2)+' https://example.invalid/?access_token=other-secret Bearer other-secret access_token=other-secret client_secret=other-secret',
  extra:'raw-response-must-not-be-logged'
 },token);
 assert.match(message,/HTTP 400, code 100, subcode 2207008, transient false/);
 assert.match(message,/Media is not ready/);
 for(const secret of [token,encodeURIComponent(token),'other-secret','example.invalid','raw-response-must-not-be-logged'])assert.ok(!message.includes(secret),message);
 assert.doesNotMatch(message,/[\r\n]/);
});

test('missing, malformed and oversized error details remain bounded',async()=>{
 const {threadsApiError}=await import('../scripts/lib/threads-api-error.mjs');
 assert.match(threadsApiError('history',502,null,'fixture'),/code unknown.*unavailable/);
 const error=threadsApiError('history',400,{code:'secret',error_subcode:{secret:true},message:'x'.repeat(2000)},'fixture');
 assert.doesNotMatch(error,/secret/);
 assert.ok(error.length<650);
});

test('mock carousel rejection reports sanitized cause, exits and never publishes or retries',()=>{
 const mock=`
 const calls=[];
 process.on('exit',()=>console.log('MOCK_CALLS='+JSON.stringify(calls)));
 globalThis.fetch=async (input,options={})=>{
  const url=new URL(input);const form=options.body;
  calls.push({path:url.pathname,method:options.method});
  let body;
  if(url.pathname==='/v1.0/me')body={id:'fixture-account',username:'rakutabi_navi'};
  else if(options.method==='GET')body={data:[]};
  else if(form.get('is_carousel_item')==='true')body={id:'child-'+calls.length};
  else if(form.get('media_type')==='CAROUSEL')return {ok:false,status:400,json:async()=>({error:{code:100,error_subcode:2207008,message:'Media is not ready; access_token=fixture-secret-token'}})};
  else throw new Error('Unexpected request');
  return {ok:true,status:200,json:async()=>body};
 };
 `;
 const r=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(mock),'scripts/post-organic-threads.mjs','--brand','rakutabi','--day','16','--publish'],{
  encoding:'utf8',env:{...process.env,ENABLE_ORGANIC_THREADS_PUBLISH:'true',RAKUTABI_THREADS_ACCESS_TOKEN:'fixture-secret-token',RAKUTABI_THREADS_USER_ID:'fixture-account'}
 });
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/carousel-container failed.*subcode 2207008.*Media is not ready/);
 assert.ok(!r.stderr.includes('fixture-secret-token'));
 const calls=JSON.parse(r.stdout.match(/MOCK_CALLS=(.*)/)[1]);
 assert.equal(calls.length,6,'one identity, one history, three children, one carousel; no retry');
 assert.ok(calls.every(c=>!c.path.includes('threads_publish')));
 assert.doesNotMatch(r.stdout,/parent-published|complete-with-photo-credits/);
});

test('day18 Tokyo Station Hotel has three licensed station-area photographs and direct booking reply',()=>{
 const r=run(18);
 assert.equal(r.status,0,r.stderr);
 const v=JSON.parse(r.stdout);
 assert.equal(v.mode,'dry-run');
 assert.equal(v.hotelNo,137869);
 assert.equal(v.mediaType,'CAROUSEL');
 assert.equal(v.photos.length,3);
 assert.deepEqual(v.photos.map(p=>p.rights.owner),['Kakidai','MaedaAkihiko','RuinDig / Yuki Uchida']);
 assert.ok(v.photos.every(p=>p.rights.scope.includes('Threads') && p.rights.proofUrl.startsWith('https://commons.wikimedia.org/wiki/File:')));
 assert.ok(v.photos.every(p=>p.url.startsWith('https://upload.wikimedia.org/wikipedia/commons/')));
 assert.ok(v.photoCredits.every(p=>p.length<=500));
 assert.doesNotMatch(v.caption,/客室写真ではありません|📷|撮影|写真出典/);
 assert.match(v.reply,/東京ステーションホテル/);
 assert.match(v.reply,/HOTEL%2F137869%2F137869.html/);
 assert.equal(v.nearbySources.length,2);
});
test('day18 does not publish when authorization flag is absent',()=>{
 const r=run(18,'--publish');
 assert.notEqual(r.status,0);
 assert.match(r.stderr,/Publish not authorized/);
});

test('day17 Fujiya Hotel has licensed 3-photo carousel and affiliate hotel reply',()=>{
 const r=run(17);
 assert.equal(r.status,0,r.stderr);
 const v=JSON.parse(r.stdout);
 assert.equal(v.mode,'dry-run');
 assert.equal(v.hotelNo,1727);
 assert.equal(v.photos.length,3);
 assert.equal(v.mediaType,'CAROUSEL');
 assert.ok(v.photos.every(p=>p.rights.proofUrl && p.rights.licenseUrl && p.rights.scope.includes('Threads')));
 assert.doesNotMatch(v.caption,/現在の客室や宿泊プランを示す画像ではありません|📷|撮影/);
 assert.match(v.reply,/HOTEL%2F1727%2F1727.html/);
 assert.ok(v.photoCredits.every(c=>c.length<=500));
});

test('public hotel captions do not expose internal identifiers or verbose photo rights boilerplate',()=>{
 for(const day of [16,17,18]){
  const r=run(day);
  assert.equal(r.status,0,r.stderr);
  const v=JSON.parse(r.stdout);
  assert.doesNotMatch(v.caption,/【宿番号\\s*\\d+・企画\\d+】/);
  assert.doesNotMatch(v.caption,/写真3枚の撮影者・出典と利用条件は予約案内の返信に記載/);
  assert.ok(v.photoCredits.length>=1);
  assert.ok(v.photoCredits.some(x=>x.includes('写真出典・ライセンス')));
 }
});

test('all fifteen December hotel posts have distinct destinations, rights-backed media and valid booking replies', () => {
 const ids=new Set();
 const photos=new Set();
 for(let day=25;day<=39;day++){
  const r=run(day);
  assert.equal(r.status,0,'day '+day+' '+r.stderr);
  const v=JSON.parse(r.stdout);
  assert.equal(v.mode,'dry-run');
  assert.ok(Number.isInteger(v.hotelNo));
  assert.ok(!ids.has(v.hotelNo),'duplicate hotel '+v.hotelNo);
  ids.add(v.hotelNo);
  assert.ok(v.photos.length>=1&&v.photos.length<=6);
  assert.equal(v.mediaType,v.photos.length===1?'IMAGE':'CAROUSEL');
  assert.match(v.caption,/^予約案内にはアフィリエイト広告を利用しています。\n\n/);
  assert.doesNotMatch(v.caption,/^【PR】/);
  assert.match(v.reply,/【PR】楽天トラベル\nhttps:\/\//);
  assert.doesNotMatch(v.caption,/【宿番号|企画\d+|撮影者・出典と利用条件は予約案内/);
  assert.match(v.reply,/hb\.afl\.rakuten\.co\.jp/);
  assert.match(decodeURIComponent(v.reply),new RegExp('HOTEL/'+v.hotelNo+'/'+v.hotelNo+'\\.html'));
  assert.ok(v.nearbySources.length>=2);
  assert.ok(v.photos.every(p=>p.rights.scope.includes('Threads')&&p.rights.proofUrl.startsWith('https://commons.wikimedia.org/wiki/File:')&&p.rights.licenseUrl.startsWith('https://creativecommons.org/')));
  assert.ok(v.photos.every(p=>p.url.startsWith('https://upload.wikimedia.org/wikipedia/commons/')&&/\.(jpg|jpeg|JPG|JPEG)$/i.test(p.url)));
  assert.ok(v.photos.every(p=>p.rights.owner&&p.rights.changes));
  assert.ok(v.photoCredits.length>=1&&v.photoCredits.every(s=>s.length<=500));
  for(const p of v.photos){assert.ok(!photos.has(p.url));photos.add(p.url);}
 }
 assert.equal(ids.size,15);
});
test('Dec 2, 16 and 30 scheduled posts remain fail-closed without authorized posting credentials',()=>{
 for(const day of [25,32,39]){
  const r=run(day,'--publish');
  assert.notEqual(r.status,0);
  assert.match(r.stderr,/Publish not authorized/);
 }
});

test('five redesigned December slots feature boutique / apartment-style stays, never business chains',async()=>{
 const doc=JSON.parse((await import('node:fs')).readFileSync('data/rakutabi-threads-hotel-posts.json','utf8'));
 const wanted=[27,29,32,35,39];
 for(const day of wanted){
  const post=doc.posts.find(p=>p.day===day);
  assert.equal(post.experimentGroup,'design_stay');
  assert.doesNotMatch(post.hotelName,/スーパーホテル|アパホテル|ドーミーイン/);
  assert.ok(post.caption.length<460);
  assert.ok(post.photos.length>=1&&post.photos.length<=6);
  assert.ok(post.nearbySources.some(s=>s.url.includes('travel.rakuten.co.jp')));
  const r=run(day);
  assert.equal(r.status,0,r.stderr);
  const v=JSON.parse(r.stdout);
  assert.equal(v.photos.length,post.photos.length);
  assert.match(decodeURIComponent(v.reply),new RegExp('HOTEL/'+post.hotelNo+'/'+post.hotelNo+'\\.html'));
 }
 assert.equal(doc.posts.filter(p=>p.day>=25&&p.day<=39).length,15);
});
test('all December posts meet the owner room-first editorial criteria; no generic business chains or prestige-first labels',async()=>{
 const {readFileSync}=await import('node:fs');
 const posts=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8')).posts.filter(p=>p.day>=25&&p.day<=39);
 assert.equal(posts.length,15);
 assert.equal(posts.filter(p=>p.experimentGroup==='design_stay').length,15);
 const ids=new Set(posts.map(p=>p.hotelNo));assert.equal(ids.size,15);
 const revised=[25,26,28,30,31,33,34,36,37,38];
 for(const day of revised){
  const p=posts.find(p=>p.day===day);
  assert.ok(p.designFocus==='room_first'||p.designFocus==='interior_common_space');
  assert.doesNotMatch(p.hotelName,/スーパーホテル|アパホテル|ドーミーイン|ホテルニューオータニ|The Okura Tokyo|日光金谷ホテル/);
  assert.ok(p.photos.length>=1&&p.photos.length<=6);
  const res=run(day);assert.equal(res.status,0,res.stderr);
  const v=JSON.parse(res.stdout);
  assert.equal(v.hotelNo,p.hotelNo);
  assert.equal(v.photos.length,p.photos.length);
  assert.match(decodeURIComponent(v.reply),new RegExp('HOTEL/'+p.hotelNo+'/'+p.hotelNo+'\\.html'));
 }
});

test('all December captions discuss the stay without photo metadata or management notes',async()=>{
 const {readFileSync}=await import('node:fs');
 const posts=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8')).posts.filter(p=>p.day>=25&&p.day<=39);
 assert.equal(posts.length,15);
 for(const p of posts){
   assert.doesNotMatch(p.caption,/📷|写真は|撮影|客室.*ではありません|著作者|ライセンス|【宿番号|企画\\d+/);
   assert.ok(p.caption.length>=65&&p.caption.length<460);
   const out=run(p.day);
   assert.equal(out.status,0,out.stderr);
   const pub=JSON.parse(out.stdout);
   assert.doesNotMatch(pub.caption,/📷|撮影|著作者|ライセンス|【宿番号/);
   assert.ok(pub.photoCredits.length>=1,'credits remain in separate replies');
   assert.ok(pub.reply.includes('https://hb.afl.rakuten.co.jp/'));
 }
});

test('November Fujiya and Tokyo Station captions end with stay description, no photo boilerplate',async()=>{
 const {readFileSync}=await import('node:fs');
 const posts=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8')).posts;
 for(const day of [17,18]){
   const p=posts.find(x=>x.day===day);
   assert.ok(p);
   assert.doesNotMatch(p.caption,/📷|撮影|写真出典|写真3枚は|料金.*空室|客室写真ではありません/);
   const r=run(day);
   assert.equal(r.status,0,r.stderr);
   const v=JSON.parse(r.stdout);
   assert.doesNotMatch(v.caption,/📷|撮影|写真出典|写真3枚は/);
   assert.ok(v.photoCredits.length>=1);
   assert.match(v.reply,/hb\.afl\.rakuten\.co\.jp/);
 }
});

test('all six late-November scheduled Rakutabi days contain warm hotel posts and licensed bedroom photography',async()=>{
 const {readFileSync}=await import('node:fs');
 const doc=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8'));
 const days=[19,20,21,22,23,24];
 const dates=days.map(day=>({day,date:20+(day-19)*2}));
 const wf=readFileSync('.github/workflows/brand-threads-organic-pilot.yml','utf8');
 for(const {day,date} of dates){
  assert.match(wf,new RegExp('2026-11-'+date+'\\) BRAND=rakutabi; DAY='+day));
  const p=doc.posts.find(x=>x.day===day);
  assert.ok(p,'missing day '+day);
  assert.ok(p.photos.length>=1&&p.photos.length<=6);
  assert.equal(p.experimentGroup,'design_stay');
  assert.doesNotMatch(p.caption,/📷|撮影|写真出典|ライセンス|【宿番号/);
  const r=run(day);assert.equal(r.status,0,r.stderr);
  const v=JSON.parse(r.stdout);
  assert.equal(v.hotelNo,p.hotelNo);
  assert.equal(v.photos.length,p.photos.length);
  assert.match(decodeURIComponent(v.reply),new RegExp('HOTEL/'+p.hotelNo+'/'+p.hotelNo+'\\.html'));
  assert.ok(v.photoCredits.length>=1);
 }
 const ids=doc.posts.filter(p=>p.day>=19&&p.day<=39).map(p=>p.hotelNo);
 assert.equal(new Set(ids).size,21);
});
test('December posts use conversational copy rather than formal travel brochure endings',async()=>{
 const {readFileSync}=await import('node:fs');
 const posts=JSON.parse(readFileSync('data/rakutabi-threads-hotel-posts.json','utf8')).posts.filter(p=>p.day>=25&&p.day<=39);
 assert.equal(posts.length,15);
 for(const p of posts){
  assert.doesNotMatch(p.caption,/いかがでしょうか|ご確認ください|ご利用ください|お過ごしください|ご案内します|📷|撮影/);
  assert.match(p.caption,/ね。|そう。|かも。|なら。|日に。|旅に。|素敵。|たい。|ます。|一泊に。/);
  const r=run(p.day);assert.equal(r.status,0,r.stderr);
 }
});
