import {readFileSync,appendFileSync} from 'node:fs';
import {selectDueSlots} from './lib/threads-daily-slots.mjs';
const cron=process.env.SCHEDULE_CRON;
const now=new Date();
const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(now);
const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
const read=p=>JSON.parse(readFileSync(new URL('../'+p,import.meta.url),'utf8')).posts;
const lens=read('data/organic-threads-posts-20261013.json').filter(p=>p.brand==='lens');
const travel=read('data/rakutabi-threads-hotel-posts.json');
const plans=selectDueSlots(date,time,process.env.EVENT_NAME??'schedule',cron,lens,travel);
for(const p of plans){console.log(JSON.stringify({date,...p,actualJst:time}));if(p.status!=='ready')console.warn('::warning::Missing approved draft '+p.brand+' '+p.day);}
const ready=plans.filter(p=>p.status==='ready');
appendFileSync(process.env.GITHUB_OUTPUT,'matrix='+JSON.stringify({include:ready.map(({brand,day,slot})=>({brand,day,slot}))})+'\nready='+(ready.length>0)+'\n');
