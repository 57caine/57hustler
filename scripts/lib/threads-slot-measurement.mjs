// Keep affiliate revenue unknown until an official per-post attribution is supplied.
export function slotForDay(brand,day){
 if(!Number.isSafeInteger(day))return null;
 const start=brand==='lens'?18:brand==='rakutabi'?24:null;
 if(start===null||day<start)return null;
 const offset=day-start;
 const date=brand==='lens'?new Date(Date.UTC(2026,11,16)+Math.floor((offset+1)/2)*86400000).toISOString().slice(0,10):new Date(Date.UTC(2026,10,30)+offset*2*86400000).toISOString().slice(0,10);
 const slot=brand==='lens'?(offset%2===0?'evening':'lunch'):'evening';
 const time=brand==='lens'?(slot==='lunch'?'12:15':'21:15'):(day>=32?'20:30':null);
 return {brand,day,date,slot,plannedJst:time};
}
export function measurementForPost(brand,day){
 const slot=slotForDay(brand,day);
 return {...(slot??{brand,day,slot:'legacy',date:null,plannedJst:null}),affiliateClicks:null,orders:null,confirmedCommissionJPY:null,revenueAttributionStatus:'unverified'};
}
