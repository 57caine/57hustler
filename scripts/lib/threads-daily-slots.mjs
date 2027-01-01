// Pure daily slot planner. No network, credentials or publishing.
export const slots=Object.freeze([
 {brand:'lens',slot:'lunch',cron:'15 3 * * *',time:'12:15',index:0},
 {brand:'rakutabi',slot:'lunch',cron:'30 3 * * *',time:'12:30',index:0},
 {brand:'rakutabi',slot:'evening',cron:'30 11 * * *',time:'20:30',index:1},
 {brand:'lens',slot:'evening',cron:'15 12 * * *',time:'21:15',index:1}
]);
export function planSlot(date,cron,posts){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)throw Error('Invalid date');
 const slot=slots.find(s=>s.cron===cron);
 if(!slot)return null;
 // The old PR never reached main. Reassign its unused Lens inventory to future slots.
 const offset=(Date.parse(date)-Date.parse('2026-12-16'))/86400000;
 if(offset<0)return null;
 // Preserve the existing every-other-evening cadence; missing licensed drafts stay missing.
 if(slot.brand==='rakutabi'&&(slot.index!==1||offset%2!==0))return null;
 if(slot.brand==='lens'&&offset===0&&slot.index===0)return null;
 const day=slot.brand==='lens'?17+offset*2+slot.index:32+offset/2;
 const post=posts.find(p=>p.day===day&&(slot.brand==='rakutabi'||p.brand==='lens'));
 if(!post)return {...slot,day,status:'missing-draft'};
 return {...slot,day,status:'ready'};
}


// Reuse existing triggers, but only for the current Lens slot inside its
// original audience window. The publisher still verifies full remote history.
const lensFallbackCrons=new Set([
 '30 3 * * *', '15 1,4,7,10 * * *', '15 6,8 * * 0',
 '15 12,13 * * 2,4'
]);
const minutes=time=>Number(time.slice(0,2))*60+Number(time.slice(3));
export function selectDueSlot(date,time,event,cron,lens,travel){
 if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))throw Error('Invalid JST time');
 if(event==='schedule'){
  const primary=slots.find(s=>s.cron===cron);
  if(primary){
   const plan=planSlot(date,cron,primary.brand==='lens'?lens:travel);
   if(plan){
    const delay=minutes(time)-minutes(plan.time);
    if(delay<0||delay>90)throw Error('Missed scheduled slot window '+plan.brand+' '+plan.day+'; no cross-day replay');
    return plan;
   }
  }
  if(!lensFallbackCrons.has(cron))return null;
 }else if(event!=='workflow_run')return null;
 for(const slot of slots.filter(s=>s.brand==='lens')){
  const delay=minutes(time)-minutes(slot.time);
  if(delay<0||delay>90)continue;
  const plan=planSlot(date,slot.cron,lens);
  if(plan)return plan;
 }
 return null;
}

// Automatic runs independently plan each due brand. A delayed trigger never
// replays yesterday, and a missing or failed brand cannot block another.
const recoveryCrons = new Set([...lensFallbackCrons,...slots.map(s=>s.cron), '45 3,4,11,12,13 * * *','0 4,12,13 * * *']);
export function selectDueSlots(date,time,event,cron,lens,travel){
 if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))throw Error('Invalid JST time');
 if(event!=='workflow_run' && (event!=='schedule'||!recoveryCrons.has(cron)))return [];
 return slots.flatMap(slot=>{
   const delay=minutes(time)-minutes(slot.time);
   if(delay<0||delay>90)return [];
   const plan=planSlot(date,slot.cron,slot.brand==='lens'?lens:travel);
   return plan?[plan]:[];
 });
}
