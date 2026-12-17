const DATA = "__JD_DATA_PLACEHOLDER__";
const cookieName = "__Host-jd-age";
const safeHeaders = {"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"};
const response = (body,status,extra={}) => new Response(body,{status,headers:{...safeHeaders,...extra}});
function declared(request){
  return (request.headers.get("Cookie")||"").split(";").some(part=>part.trim()===cookieName+"=declared");
}
const metricEnabled=env=>env.JD_METRICS_ENABLED==='1'&&!!env.JD_METRICS;
const metricOptOut=request=>request.headers.get('Sec-GPC')==='1'||request.headers.get('DNT')==='1';
async function metric(request,env,url){
  if(request.method!=='POST')return response(null,405,{'Allow':'POST'});
  if(request.headers.get('Origin')!==url.origin||!declared(request))return response(null,403);
  if(url.search)return response(null,400);
  if(!metricEnabled(env)||metricOptOut(request))return response(null,204);
  if(request.headers.get('Content-Type')!=='application/json')return response(null,415);
  // Cap work even for chunked input; reject arbitrary fields instead of ignoring them.
  let raw='';
  try{
    const reader=request.body?.getReader();if(!reader)return response(null,400);
    const decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0;
    for(;;){const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;if(bytes>128){await reader.cancel();return response(null,413);}
      raw+=decoder.decode(value,{stream:true});
    }
    raw+=decoder.decode();
  }catch{return response(null,400);}
  let v;try{v=JSON.parse(raw)}catch{return response(null,400);}
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!=='event,source'||
     !['access','outbound_open'].includes(v.event)||!['x','other','unknown'].includes(v.source))return response(null,400);
  const day=new Date(Date.now()+9*60*60*1000).toISOString().slice(0,10);
  try{
    await env.JD_METRICS.prepare('INSERT INTO jd_daily(day,source,event,n) VALUES(?1,?2,?3,1) ON CONFLICT(day,source,event) DO UPDATE SET n=n+1')
      .bind(day,v.source,v.event).run();
    return response(null,204);
  }catch{return response(null,503);}
}
export default {
  async fetch(request,env){
    const url=new URL(request.url),method=request.method,path=url.pathname;
    if(path==="/api/metrics")return metric(request,env,url);
    if(path==="/api/age"){
      if(method!=="POST")return response(null,405,{"Allow":"POST"});
      if(request.headers.get("Origin")!==url.origin)return response(null,403);
      if(request.headers.get("Content-Type")!=="application/json")return response(null,415);
      let value;try{value=JSON.parse(await request.text())}catch{return response(null,400)}
      if(value?.adult!==true&&value?.adult!==false)return response(null,400);
      const cookie=cookieName+"="+(value.adult?"declared":"")+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+(value.adult?"3600":"0");
      return response(null,204,{"Set-Cookie":cookie,...(value.adult&&metricEnabled(env)&&!metricOptOut(request)?{"X-JD-Metrics":"1"}:{})});
    }
    if(path==="/data/fanza.json"){
      if(method!=="GET"&&method!=="HEAD")return response(null,405,{"Allow":"GET, HEAD"});
      if(!declared(request))return response(null,403);
      return response(method==="HEAD"?null:DATA,200,{"Content-Type":"application/json; charset=utf-8"});
    }
    if((path==="/"||path==="/index.html")&&(method==="GET"||method==="HEAD")){
      const result=await env.ASSETS.fetch(request);
      const headers=new Headers(result.headers);
      for(const [name,value] of Object.entries(safeHeaders))headers.set(name,value);
      return new Response(result.body,{status:result.status,headers});
    }
    return response(null,404);
  }
};
