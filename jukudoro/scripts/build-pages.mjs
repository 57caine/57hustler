import {readFile,mkdir,writeFile,copyFile,readdir} from "node:fs/promises";
import {readData} from "./data-store.mjs";
import {fileURLToPath} from "node:url";
import path from "node:path";
const root=fileURLToPath(new URL("../",import.meta.url));
const dist=path.join(root,"dist"),out=path.join(root,"pages-build");
// 2026-12-12: 作品データは暗号化版（fanza.json.enc）から復号して埋め込む（DMM_API_ID が必要）
const data=await readData();
if(!Array.isArray(data?.works))throw new Error("Invalid source data");
const raw=JSON.stringify(data);
const template=await readFile(path.join(root,"scripts","pages-worker.mjs"),"utf8");
const marker='"__JD_DATA_PLACEHOLDER__"';
if(template.split(marker).length!==2)throw new Error("Worker template mismatch");
const worker=template.replace(marker,()=>JSON.stringify(raw));
// Fail if a previous output exists rather than mixing or overwriting assets.
await mkdir(out);
await copyFile(path.join(dist,"index.html"),path.join(out,"index.html"));
await writeFile(path.join(out,"_worker.js"),worker);
await writeFile(path.join(out,"_routes.json"),JSON.stringify({version:1,include:["/*"],exclude:[]}));
const expected=["_routes.json","_worker.js","index.html"];
const actual=(await readdir(out)).sort();
if(JSON.stringify(actual)!==JSON.stringify(expected))throw new Error("Unexpected public output");
console.log("Pages output verified: no standalone dataset");
