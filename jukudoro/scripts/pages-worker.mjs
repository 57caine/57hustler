const DATA = "__JD_DATA_PLACEHOLDER__";
const cookieName = "__Host-jd-age";
const safeHeaders = {"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"};
const response = (body,status,extra={}) => new Response(body,{status,headers:{...safeHeaders,...extra}});
function declared(request){
  return (request.headers.get("Cookie")||"").split(";").some(part=>part.trim()===cookieName+"=declared");
}
export default {
  async fetch(request,env){
    const url=new URL(request.url),method=request.method,path=url.pathname;
    if(path==="/api/age"){
      if(method!=="POST")return response(null,405,{"Allow":"POST"});
      if(request.headers.get("Origin")!==url.origin)return response(null,403);
      if(request.headers.get("Content-Type")!=="application/json")return response(null,415);
      let value;try{value=JSON.parse(await request.text())}catch{return response(null,400)}
      if(value?.adult!==true&&value?.adult!==false)return response(null,400);
      const cookie=cookieName+"="+(value.adult?"declared":"")+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="+(value.adult?"3600":"0");
      return response(null,204,{"Set-Cookie":cookie});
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
