/**
 * Threads image-parent + booking-link reply.
 * Only use independently licensed hotel photography; Rakuten Travel API photos
 * may NOT be posted on SNS (Rakuten Travel affiliate image rules).
 * Dry-run unless --publish and ENABLE_ORGANIC_THREADS_PUBLISH=true.
 */
import { readFile } from 'node:fs/promises';
import { threadsApiError } from './lib/threads-api-error.mjs';
import { selectPhotoMedia, photoCreditMessages } from './lib/rakutabi-photo-policy.mjs';
import { validateHotelBookingLink } from './lib/rakutabi-rakuten-measurement.mjs';
const args=process.argv.slice(2);
const flag=(key)=>{const i=args.indexOf('--'+key);return i<0?null:args[i+1];};
const day=Number(flag('day'));
const publish=args.includes('--publish');
if(!Number.isInteger(day)||day<1||day>365)throw new Error('Invalid day');
const doc=JSON.parse(await readFile(new URL('../data/rakutabi-threads-hotel-posts.json',import.meta.url),'utf8'));
const post=doc.posts.find(x=>x.day===day);
if(!post){
 console.warn('::warning::No licensed hotel photos for day '+day+'; Threads post skipped without text fallback');
 console.log(JSON.stringify({status:'skipped-no-licensed-photos',day,photos:0,published:false,reason:'No verified hotel-image campaign; text-only fallback prohibited'}));
 process.exit(0);
}
if(!Number.isInteger(post.hotelNo)||post.hotelNo<1||!post.hotelName||!post.caption||!post.bookingUrl||!Array.isArray(post.nearbySources)||post.nearbySources.length<1)throw new Error('Missing hotel identity, booking link or independent nearby source');
const mediaType=selectPhotoMedia(post.photos);
if(mediaType==='SKIP'){
 console.log(JSON.stringify({status:'skipped-no-photos',day,hotelNo:post.hotelNo,reason:'No verified photo; do not publish text-only'}));
 process.exit(0);
}
const photos=post.photos.map((p,index)=>{
 const rights=p.photoRights;
 if(!p.url||!p.alt||!rights||!['independent-licensed','hotel-permission','photographer-permission'].includes(rights.source))throw new Error('Missing rights for photo '+(index+1));
 if(!rights.proofUrl||!rights.licenseUrl||!rights.scope?.includes('Threads')||!rights.owner||!rights.license)throw new Error('Document photo license and attribution');
 const url=new URL(p.url);
 if(url.protocol!=='https:'||/rakuten\\.co\\.jp|rakuten\\.ne\\.jp/.test(url.hostname))throw new Error('Cannot post Rakuten images');
 return {...p,url:url.href,rights};
});
if(new Set(photos.map(x=>x.url)).size!==photos.length)throw new Error('Duplicate carousel images prohibited');
validateHotelBookingLink(post.bookingUrl,post.hotelNo);
if(post.caption.length>460||post.caption.includes('http://')||post.caption.includes('https://'))throw new Error('Parent caption too long or contains link');
if(post.nearbySources.some(s=>!s.claim||!s.url||new URL(s.url).protocol!=='https:'))throw new Error('Nearby claims need primary source URLs');
const marker='【宿番号 '+post.hotelNo+'・企画'+day+'】';
// Keep the historical marker for deduplicating already published old-format posts,
// but never show internal campaign identifiers in new public captions.
const legacyCaption='【PR】 '+post.caption;
const legacyAdCaption=post.caption+'\n\n【広告】';
// Only a documented, per-post review may omit parent disclosure.
// Unknown or mandatory cases retain a prominent, plain-language disclosure.
const decision=post.parentDisclosureDecision;
const optional=decision?.status==='optional'
 && decision?.rakutenBasicOnly===true
 && decision?.noAdvertiserInvolvement===true
 && decision?.noOtherCompensation===true
 && decision?.platformDisclosureNotRequired===true
 && typeof decision?.reviewedBy==='string' && !!decision.reviewedBy.trim()
 && /^\d{4}-\d{2}-\d{2}$/.test(decision?.reviewedAt??'')
 && typeof decision?.evidenceRef==='string' && !!decision.evidenceRef.trim()
 && decision?.hotelNo===post.hotelNo
 && decision?.day===day;
const disclosedCaption='予約案内にはアフィリエイト広告を利用しています。\n\n'+post.caption;
const caption=optional?post.caption:disclosedCaption;
const reply='「'+post.hotelName+'」が気になった方はこちらから宿泊プランを見られます👇\n【PR】楽天トラベル\n'+post.bookingUrl;
const knownCaptions=new Set([caption,post.caption,legacyCaption,legacyAdCaption,disclosedCaption].map(x=>x.trim()));
const photoCredits=photoCreditMessages(photos);
if(caption.length>500||reply.length>500)throw new Error('Threads 500 character limit exceeded');
console.log(JSON.stringify({mode:publish?'publish':'dry-run',hotelNo:post.hotelNo,hotelName:post.hotelName,mediaType,photos:photos.map(p=>({url:p.url,alt:p.alt,rights:p.rights})),nearbySources:post.nearbySources,caption,reply,photoCredits},null,2));
if(!publish)process.exit(0);
if(process.env.ENABLE_ORGANIC_THREADS_PUBLISH!=='true')throw new Error('Publish not authorized');
const token=process.env.RAKUTABI_THREADS_ACCESS_TOKEN;
if(!token)throw new Error('RAKUTABI_THREADS_ACCESS_TOKEN absent');
const API='https://graph.threads.net/v1.0';
async function call(path,form,stage) {
 let response,json;
 try{
  response=await fetch(API+path,{method:form?'POST':'GET',...(form?{body:new URLSearchParams({...form,access_token:token})}:{}) ,signal:AbortSignal.timeout(20000)});
  json=await response.json();
 }catch{throw new Error(stage+' result ambiguous: inspect public account history BEFORE retry');}
 if(!response.ok||json.error)throw new Error(threadsApiError(stage,response.status,json.error,token));
 return json;
}
const me=await call('/me?'+new URLSearchParams({fields:'id,username',access_token:token}),null,'identity');
if(me.username?.toLowerCase()!=='rakutabi_navi'||(process.env.RAKUTABI_THREADS_USER_ID&&String(me.id)!==process.env.RAKUTABI_THREADS_USER_ID))throw new Error('Wrong posting account');
const id=String(me.id);
let after;let complete=false;
const history=[];
for(let page=0;page<10;page++){
 const q=new URLSearchParams({fields:'id,text,reply_to_id',limit:'100',access_token:token});
 if(after)q.set('after',after);
 const h=await call('/'+id+'/threads?'+q,null,'history');
 if(!Array.isArray(h.data))throw new Error('History unavailable');
 history.push(...h.data);
 if(!h.paging?.next){complete=true;break;}
 after=h.paging?.cursors?.after;
 if(!after)break;
}
if(!complete)throw new Error('Cannot exhaust history; abort to prevent duplicate');
let parent=history.find(p=>typeof p.text==='string' && (p.text.includes(marker) || knownCaptions.has(p.text.trim())));
if(parent){
 const linked=history.find(p=>String(p.reply_to_id??'')===String(parent.id)&&typeof p.text==='string'&&p.text.includes(post.bookingUrl));
 if(linked){console.log(JSON.stringify({status:'already-published',parentId:parent.id,replyId:linked.id}));process.exit(0);}
 // API may not expose enough history or replies for safe recovery.
 throw new Error('Existing parent '+parent.id+' found without verified reply. Stop and inspect thread manually (no duplicate parent).');
}
let ctr;
if(mediaType==='IMAGE'){
 // A single photo is a normal IMAGE parent, not a one-item carousel.
 ctr=await call('/'+id+'/threads',{media_type:'IMAGE',image_url:photos[0].url,alt_text:photos[0].alt,text:caption,topic_tag:'国内旅行'},'image-container');
}else{
 const childIds=[];
 for(const [index,photo] of photos.entries()){
  const child=await call('/'+id+'/threads',{media_type:'IMAGE',image_url:photo.url,alt_text:photo.alt,is_carousel_item:'true'},'carousel-item-'+(index+1));
  if(!child.id)throw new Error('Missing carousel child '+(index+1));
  childIds.push(String(child.id));
 }
 ctr=await call('/'+id+'/threads',{media_type:'CAROUSEL',children:childIds.join(','),text:caption,topic_tag:'国内旅行'},'carousel-container');
}
if(!ctr.id)throw new Error('No image container ID');
await new Promise(r=>setTimeout(r,8000));
const sent=await call('/'+id+'/threads_publish',{creation_id:String(ctr.id)},'parent-publish');
if(!sent.id)throw new Error('No published parent ID');
console.log(JSON.stringify({stage:'parent-published',parentId:sent.id,hotelNo:post.hotelNo}));
const replyCtr=await call('/'+id+'/threads',{media_type:'TEXT',text:reply,reply_to_id:String(sent.id)},'reply-container');
if(!replyCtr.id)throw new Error('Reply container failed; parent '+sent.id+' must be reconciled');
await new Promise(r=>setTimeout(r,5000));
const replySent=await call('/'+id+'/threads_publish',{creation_id:String(replyCtr.id)},'reply-publish');
if(!replySent.id)throw new Error('Reply publish ID unavailable; inspect account history first');
console.log(JSON.stringify({status:'published-photo-parent-and-booking-reply',parentId:sent.id,replyId:replySent.id,photos:photos.length,hotelNo:post.hotelNo}));
// Keep the booking CTA first; add one or more short licensing replies if needed.
const creditReplyIds=[];
for(const [index,creditText] of photoCredits.entries()){
 const creditCtr=await call('/'+id+'/threads',{media_type:'TEXT',text:creditText,reply_to_id:String(sent.id)},'credit-container-'+(index+1));
 if(!creditCtr.id)throw new Error('Photo credit reply missing container; inspect the published parent');
 await new Promise(r=>setTimeout(r,5000));
 const creditSent=await call('/'+id+'/threads_publish',{creation_id:String(creditCtr.id)},'credit-publish-'+(index+1));
 if(!creditSent.id)throw new Error('Photo credit publish uncertain; inspect post history');
 creditReplyIds.push(creditSent.id);
}
console.log(JSON.stringify({status:'complete-with-photo-credits',parentId:sent.id,bookingReplyId:replySent.id,creditReplyIds}));
