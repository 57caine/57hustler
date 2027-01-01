/** Manual organic Threads launcher; dry-run by default. Never reads legacy credentials. */
import { readFile } from 'node:fs/promises';
import { buildOrganicMessage, isOrganicDuplicate } from './lib/organic-threads-message.mjs';
const args = process.argv.slice(2);
function arg(name) { const i=args.indexOf('--'+name); return i<0?undefined:args[i+1]; }
const brand=arg('brand'), day=Number(arg('day')), publish=args.includes('--publish');
const CONFIG={
  rakutabi:{handle:'rakutabi_navi',token:'RAKUTABI_THREADS_ACCESS_TOKEN',userId:'RAKUTABI_THREADS_USER_ID'},
  lens:{handle:'lens_navi_jp',token:'LENS_THREADS_ACCESS_TOKEN',userId:'LENS_THREADS_USER_ID'},
  mitama:{handle:'mitama.wisdom',token:'MITAMA_THREADS_ACCESS_TOKEN',userId:'MITAMA_THREADS_USER_ID'}
};
if(!Object.hasOwn(CONFIG,brand)||!Number.isInteger(day)||day<1) throw new Error('Invalid brand/day');
const cfg=CONFIG[brand];
if (brand === 'rakutabi') {
  // Dedicated hotel-image + reply publisher. Never fall back to TEXT-only format.
  if(day>39){
    const ledger=JSON.parse(await readFile(new URL('../data/rakutabi-threads-hotel-posts.json',import.meta.url),'utf8'));
    if(!ledger.posts.some(p=>p.day===day))throw new Error('No approved future hotel draft');
  }
  await import('./post-rakutabi-hotel-threads.mjs');
  process.exit(0);
}
const data=JSON.parse(await readFile(new URL(brand==='mitama'?'../data/mitama-threads-posts.json':'../data/organic-threads-posts-20261013.json',import.meta.url),'utf8'));
const post=data.posts.find(p=>p.brand===brand&&p.day===day);
// MITAMA editorial guard: keep future posts grounded in concrete Japanese culture.
// The existing day 1-9 archive is intentionally grandfathered in.
function auditMitamaPost(p) {
 const t=p.text;
 const culturalAnchor=/(japan|japanese|itadakimasu|gochisousama|otsukaresama|yoroshiku|tadaima|okaeri|omotenashi|mottainai|縁)/i.test(t);
 const crossCulturalQuestion=t.includes('?')||t.includes('？');
 return {day:p.day,valid:typeof t==='string'&&t.length>0&&t.length<=500&&culturalAnchor&&crossCulturalQuestion, culturalAnchor,crossCulturalQuestion,length:t.length};
}
if(brand==='mitama'&&args.includes('--audit')) {
 const report=data.posts.filter(p=>p.brand==='mitama'&&p.day>=10).map(auditMitamaPost);
 console.log(JSON.stringify({mode:'audit',brand,report}));
 if(report.some(p=>!p.valid)) process.exit(1);
 process.exit(0);
}
if(!post||typeof post.text!=='string'||!post.text.trim()||post.text.length>500) throw new Error('Invalid post');
if(brand==='mitama'&&day>=10&&!auditMitamaPost(post).valid) throw new Error('MITAMA editorial audit failed: Japanese cultural anchor and reader question required');
if(brand==='mitama'&&day>45&&publish&&!post.status?.startsWith('reviewed_scheduled_'))throw Error('MITAMA review required');
const message=buildOrganicMessage(post,brand);
console.log(JSON.stringify({mode:publish?'publish':'dry-run',brand,expectedHandle:cfg.handle,day,message}));
if(!publish) process.exit(0);
if(process.env.ENABLE_ORGANIC_THREADS_PUBLISH!=='true') throw new Error('Publishing not authorized');
const token=process.env[cfg.token], configuredId=process.env[cfg.userId];
if(!token) throw new Error('Missing brand token');
const API='https://graph.threads.net/v1.0';
async function call(url,options={},stage='request'){
 let response,json;
 try {response=await fetch(url,{...options,signal:AbortSignal.timeout(15000)});json=await response.json();}
 catch {throw new Error('Threads request outcome unknown; inspect history before retrying');}
 if(!response.ok||json.error) { const code=Number.isInteger(json?.error?.code)?json.error.code:null; const subcode=Number.isInteger(json?.error?.error_subcode)?json.error.error_subcode:null; throw new Error('Threads API error '+JSON.stringify({stage,status:response.status,code,subcode})); }
 return json;
}
const me=await call(API+'/me?fields=id,username&access_token='+encodeURIComponent(token));
if(!/^[0-9]+$/.test(String(me.id??''))||me.username?.toLowerCase()!==cfg.handle||(configuredId&&String(configuredId)!==String(me.id))) throw new Error('Account mismatch');
const id=String(me.id);
let after,complete=false;
const seen=new Set();
for(let page=0;page<10;page++){
 const q=new URLSearchParams({fields:'id,text,permalink',limit:'100',access_token:token});
 if(after) q.set('after',after);
 const history=await call(API+'/'+encodeURIComponent(id)+'/threads?'+q);
 if(!Array.isArray(history.data)) throw new Error('Cannot verify history');
 const duplicate=history.data.find(item=>isOrganicDuplicate(item,post,message));
 if(duplicate){
   if(!/^[0-9]+$/.test(String(duplicate.id??''))) throw new Error('Duplicate found without valid post ID');
   console.log(JSON.stringify({status:'skipped-already-published',brand,day,postId:duplicate.id,permalink:duplicate.permalink??null}));process.exit(0);
 }
 if(!history.paging?.next){complete=true;break;}
 after=history.paging?.cursors?.after;
 if(typeof after!=='string'||!after||seen.has(after)) break;
 seen.add(after);
}
if(!complete) throw new Error('Incomplete posting history; abort');
const containerParams={media_type:'TEXT',text:message,access_token:token};
// Set the actual Threads topic (not a plain-text hashtag) for each brand.
const TOPICS={mitama:'Japan',lens:'コンタクト',rakutabi:'国内旅行'};
containerParams.topic_tag=TOPICS[brand];
const container=await call(API+'/'+encodeURIComponent(id)+'/threads',{method:'POST',body:new URLSearchParams(containerParams)});
if(!container.id) throw new Error('Container creation failed');
// Give Threads time to prepare the new media container before publishing.
// Never retry threads_publish automatically: an ambiguous failure may have published.
await new Promise(resolve => setTimeout(resolve, 5000));
const result=await call(API+'/'+encodeURIComponent(id)+'/threads_publish',{method:'POST',body:new URLSearchParams({creation_id:container.id,access_token:token})},'publish');
if(!result.id) throw new Error('No published ID returned');
console.log(JSON.stringify({status:'published',brand,day,postId:result.id}));
// Read-only evidence lookup; never repeat publish if evidence retrieval fails.
const evidence=await call(API+'/'+encodeURIComponent(result.id)+'?'+new URLSearchParams({fields:'id,permalink',access_token:token}),{},'permalink');
if(String(evidence.id)!==String(result.id)||typeof evidence.permalink!=='string'||!/^https:\/\/(?:www\.)?threads\.(?:net|com)\//.test(evidence.permalink)) throw new Error('Published ID confirmed; permalink unavailable');
console.log(JSON.stringify({status:'verified-publication',brand,day,postId:result.id,permalink:evidence.permalink}));
