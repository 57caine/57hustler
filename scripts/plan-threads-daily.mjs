import {readFileSync,appendFileSync} from 'node:fs';
import {selectDueSlot} from './lib/threads-daily-slots.mjs';
const cron=process.env.SCHEDULE_CRON;
const now=new Date();
const date=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(now);
const time=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
const read=p=>JSON.parse(readFileSync(new URL('../'+p,import.meta.url),'utf8')).posts;
const lens=read('data/organic-threads-posts-20261013.json').filter(p=>p.brand==='lens');
const travel=read('data/rakutabi-threads-hotel-posts.json');
const plan=selectDueSlot(date,time,process.env.EVENT_NAME??'schedule',cron,lens,travel);
if(!plan)process.exit(0);
if(plan.status!=='ready'){throw new Error('Missing approved draft '+plan.brand+' '+plan.day);}
console.log(JSON.stringify({date,...plan,actualJst:time}));
appendFileSync(process.env.GITHUB_OUTPUT,'brand='+plan.brand+'\nday='+plan.day+'\nslot='+plan.slot+'\npublish=true\n');
