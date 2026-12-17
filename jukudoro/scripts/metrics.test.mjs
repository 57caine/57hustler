import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import vm from 'node:vm';
import worker from './pages-worker.mjs';
const sql=await readFile(new URL('./metrics-schema.sql',import.meta.url),'utf8');
const html=await readFile(new URL('../dist/index.html',import.meta.url),'utf8');
const origin='https://site.example';
const cookie='__Host-jd-age=declared';
const req=(path,method='POST',payload=undefined,headers={})=>new Request(origin+path,{
 method,headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json',...headers},
 ...(payload===undefined?{}:{body:typeof payload==='string'?payload:JSON.stringify(payload)})
});
function dbEnv(){
 const db=new DatabaseSync(':memory:');db.exec(sql);
 return {db,env:{JD_METRICS_ENABLED:'1',JD_METRICS:{prepare:q=>({bind:(...a)=>({run:()=>db.prepare(q).run(...a)})})},ASSETS:{fetch:()=>new Response('test page',{status:200})}}};
}
const rows=db=>db.prepare('SELECT day,source,event,n FROM jd_daily ORDER BY source,event').all();
const access={event:'access',source:'x'};
const open={event:'outbound_open',source:'x'};
const cases=[
 ['age gate passes + opt-in flag',async()=>{let {env}=dbEnv();let r=await worker.fetch(req('/api/age','POST',{adult:true}),env);assert.equal(r.status,204);assert.match(r.headers.get('Set-Cookie'),/HttpOnly; SameSite=Strict/);assert.equal(r.headers.get('X-JD-Metrics'),'1')}],
 ['negative age never enables metrics',async()=>{let {env}=dbEnv();let r=await worker.fetch(req('/api/age','POST',{adult:false}),env);assert.equal(r.status,204);assert.equal(r.headers.get('X-JD-Metrics'),null);assert.match(r.headers.get('Set-Cookie'),/Max-Age=0/)}],
 ['existing age origin protection',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/age','POST',{adult:true},{Origin:'https://foreign.example'}),env)).status,403)}],
 ['existing data age gate',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/data/fanza.json','GET',undefined,{Cookie:''}),env)).status,403);assert.equal((await worker.fetch(req('/data/fanza.json','HEAD'),env)).status,200)}],
 ['existing asset delivery',async()=>{let {env}=dbEnv();let r=await worker.fetch(req('/','GET'),env);assert.equal(r.status,200);assert.equal(await r.text(),'test page');assert.equal(r.headers.get('Referrer-Policy'),'no-referrer')}],
 ['disabled binding no writes or client flag',async()=>{let {env,db}=dbEnv();env.JD_METRICS_ENABLED='0';assert.equal((await worker.fetch(req('/api/metrics','POST',access),env)).status,204);assert.equal((await worker.fetch(req('/api/age','POST',{adult:true}),env)).headers.get('X-JD-Metrics'),null);assert.equal(rows(db).length,0)}],
 ['missing binding stays off',async()=>{let {env}=dbEnv();delete env.JD_METRICS;assert.equal((await worker.fetch(req('/api/age','POST',{adult:true}),env)).headers.get('X-JD-Metrics'),null)}],
 ['GPC opt-out',async()=>{let {env,db}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',access,{'Sec-GPC':'1'}),env)).status,204);assert.equal(rows(db).length,0);assert.equal((await worker.fetch(req('/api/age','POST',{adult:true},{'Sec-GPC':'1'}),env)).headers.get('X-JD-Metrics'),null)}],
 ['DNT opt-out',async()=>{let {env,db}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',access,{DNT:'1'}),env)).status,204);assert.equal(rows(db).length,0)}],
 ['no cookie rejected',async()=>{let {env,db}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',access,{Cookie:''}),env)).status,403);assert.equal(rows(db).length,0)}],
 ['cross-origin rejected',async()=>{let {env,db}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',access,{Origin:'https://foreign.example'}),env)).status,403);assert.equal(rows(db).length,0)}],
 ['public GET is rejected',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','GET'),env)).status,405)}],
 ['query strings rejected',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics?x=1','POST',access),env)).status,400)}],
 ['content type rejected',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',access,{'Content-Type':'text/plain'}),env)).status,415)}],
 ['malformed and oversized payload rejected',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST','{'),env)).status,400);assert.equal((await worker.fetch(req('/api/metrics','POST','a'.repeat(129)),env)).status,413)}],
 ['forbidden personal fields rejected',async()=>{let {env,db}=dbEnv();for(const key of ['work_id','url','search','user_id','ip'])assert.equal((await worker.fetch(req('/api/metrics','POST',{...access,[key]:'test'}),env)).status,400);assert.equal(rows(db).length,0)}],
 ['internal intent not counted',async()=>{let {env,db}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',{event:'outbound_click',source:'x'}),env)).status,400);assert.equal(rows(db).length,0)}],
 ['source is fixed enum',async()=>{let {env}=dbEnv();assert.equal((await worker.fetch(req('/api/metrics','POST',{event:'access',source:'t.co/private'}),env)).status,400)}],
 ['daily counters aggregate and segregate events',async()=>{let {env,db}=dbEnv();for(const v of [access,access,open,{event:'access',source:'other'},{event:'access',source:'unknown'}])assert.equal((await worker.fetch(req('/api/metrics','POST',v),env)).status,204);const r=rows(db);assert.equal(r.length,4);assert.equal(r.find(x=>x.source==='x'&&x.event==='access').n,2);assert.equal(r.find(x=>x.source==='x'&&x.event==='outbound_open').n,1);assert.equal(r[0].day,new Date(Date.now()+9*3600000).toISOString().slice(0,10))}],
 ['no count returned to public caller',async()=>{let {env}=dbEnv();const r=await worker.fetch(req('/api/metrics','POST',access),env);assert.equal(await r.text(),'');assert.equal(r.headers.get('Cache-Control'),'private, no-store')}],
 ['storage failures fail closed, age independent',async()=>{let {env}=dbEnv();env.JD_METRICS.prepare=()=>{throw Error('quota')};assert.equal((await worker.fetch(req('/api/metrics','POST',access),env)).status,503);assert.equal((await worker.fetch(req('/api/age','POST',{adult:true}),env)).status,204)}]
];
for(const [name,fn] of cases)test(name,fn);
const helpers=html.slice(html.indexOf('let jdMetricsEnabled='),html.indexOf('function track(name,params)'));
function client({navigator={},age=true,enabled=true,source='x'}={}){
  const sent=[];const ctx=vm.createContext({navigator,window:{},ageAccepted:age,URL,URLSearchParams,fetch:(url,options)=>{sent.push({url,options});return Promise.resolve({})}});
  vm.runInContext(helpers+`jdMetricsEnabled=${JSON.stringify(enabled)};jdMetricsSource=${JSON.stringify(source)}`,ctx);return {ctx,sent,call:code=>vm.runInContext(code,ctx)};
}
test('client classifies X with UTM and official referrers only',()=>{const {call}=client();for(const [s,r,expected] of [['?utm_source=X','','x'],['','https://t.co/a','x'],['','https://twitter.com/a','x'],['','https://x.com.evil.example/a','other'],['','','unknown'],['?utm_source=blog','','other']])assert.equal(call(`jdSource(${JSON.stringify(s)},${JSON.stringify(r)})`),expected)});
test('client emits only fixed enum fields, same-origin, no referrer',()=>{const {call,sent}=client();call("jdCount('access');jdCount('outbound_click');jdCount('outbound_open')");assert.equal(sent.length,2);assert.deepEqual(JSON.parse(sent[1].options.body),open);assert.equal(sent[1].url,'/api/metrics');assert.equal(sent[1].options.referrerPolicy,'no-referrer')});
test('client honours age, disabled, GPC and DNT',()=>{for(const options of [{age:false},{enabled:false},{navigator:{globalPrivacyControl:true}},{navigator:{doNotTrack:'1'}}]){const {call,sent}=client(options);call("jdCount('access')");assert.equal(sent.length,0)}});
test('integration: accepted age only, confirmed final click only',()=>{assert.match(html,/jdMetricsEnabled=result\.headers\.get\('X-JD-Metrics'\)==='1';\s*jdMetricsSource=jdSource\(location.search,document.referrer\);\s*jdCount\('access'\)/);assert.equal((html.match(/jdCount\('outbound_open'\)/g)||[]).length,1);assert.match(html,/e\.isTrusted&&op\.relList\.contains\('sponsored'\)&&op\.protocol==='https:'&&op\.origin!==location\.origin\)jdCount\('outbound_open'\)/)});
