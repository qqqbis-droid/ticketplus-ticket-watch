import {runScheduledMonitor, dryRunStatus} from "./monitor.js";
import {verifyWebhookRequest,handleTelegramUpdate,registerButtonUI,getButtonUIStatus} from "./telegram_ui.js";
import {shouldRunResearch,runZoneResearch,getResearchStatus,RESEARCH_STATE_KEY} from "./inventory_research.js";
// Cloudflare-only Ticket Plus official sale-state reader; no login or purchases.
const EVENT = "af2bd66d8fe65d78963cbb5bdc85771c";
const BASE = "https://apis.ticketplus.com.tw/config/api/v1/getS3?path=event/" + EVENT + "/";
const SESSION_IDS = {
  "12/12": "c2dea0f7d2826e50da58b304bdfd47ef",
  "12/13": "85b4b97704223ce85e10b10e07575968",
  "12/15": "95f23e400e61052b487387acfb7b1a89",
  "12/18": "99c520edfa9ddb81ad598b3fad1687cc",
  "12/19": "d042e17d71c0dc8bb3e43f08ecbc50b6",
  "12/20": "5f56e43c4c02a92b92a701ad89f88784"
};
const reply = (obj) => Response.json(obj, {
  headers: {"cache-control": "no-store", "x-robots-tag": "noindex"}
});
function summarizeShape(value) {
  const arrays = [], possibleFields = [];
  function walk(v, path, depth) {
    if (depth > 4 || arrays.length >= 15 || possibleFields.length >= 30 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      arrays.push({path, length: v.length,
        sampleKeys: v.length && v[0] && typeof v[0] === "object" ? Object.keys(v[0]).slice(0,25) : []});
      if (v.length) walk(v[0], path + "[0]", depth + 1);
      return;
    }
    for (const [k,child] of Object.entries(v)) {
      if (/^(?:session|stock|remain|ticket|sale|sold|buy|status|time|date|start|end|display)/i.test(k)) {
        possibleFields.push({
          path: path + "." + k, 
          type: Array.isArray(child) ? "array" : typeof child,
          value: (["string","number","boolean"].includes(typeof child))
            ? String(child).slice(0,90) : undefined
        });
      }
      if (typeof child === "object" && child !== null) walk(child, path + "." + k, depth + 1);
      if (arrays.length >= 15 || possibleFields.length >= 30) break;
    }
  }
  walk(value, "$", 0);
  return {rootType: Array.isArray(value) ? "array" : typeof value,
    topLevelKeys: value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value).slice(0,25) : [],
    arrays, possibleFields};
}
export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/telegram-webhook") {
      if(!await verifyWebhookRequest(request,env)) return new Response("Not allowed",{status:403});
      const size=Number(request.headers.get("content-length")||0);
      if(size>64_000) return new Response("Too large",{status:413});
      try {
        const raw=await request.text();
        if(raw.length>64_000) return new Response("Too large",{status:413});
        const update=JSON.parse(raw);
        if(!update || typeof update!=="object") return new Response("Bad request",{status:400});
        ctx.waitUntil(handleTelegramUpdate(env,update).catch(e=>{
          console.warn("Telegram webhook process failed",e?.name||"Error");
        }));
        return new Response("OK",{status:200});
      } catch(e) {
        return new Response("Bad request",{status:400});
      }
    }
    if (path === "/") return new Response("Ready. /check tests event.json; /sessions-check tests sessions.json.", {
      headers: {"content-type":"text/plain; charset=utf-8", "cache-control":"no-store"}
    });
    if (request.method !== "GET" || (path !== "/check" && path !== "/sessions-check" && path !== "/sessions-summary" && path !== "/event-fields" && path !== "/status-probe" && path !== "/all-status" && path !== "/monitor-preview" && path !== "/stock-schema" && path !== "/inventory-sample" && path !== "/inventory-all-summary" && path !== "/bot-ui-status" && path !== "/research-status" && path !== "/research-evidence" && path !== "/active-session-diagnostic" && path !== "/active-zone-diagnostic" && path !== "/source-health")) {
      return new Response("Not found", {status:404});
    }
    if (path === "/source-health") {
      // Diagnose the public API shape without changing any existing state or
      // sending messages. Prefer prior research IDs to avoid relying on static
      // schema, which may now return error 999.
      const now=new Date();
      const taipeiDate=new Intl.DateTimeFormat("sv-SE",{
        timeZone:"Asia/Taipei",year:"numeric",month:"2-digit",day:"2-digit"
      }).format(now);
      const result={
        checkedAtTaipei:new Intl.DateTimeFormat("sv-SE",{
          timeZone:"Asia/Taipei",dateStyle:"short",timeStyle:"medium"
        }).format(now),
        staticSources:[],cachedResearchSnapshot:false,dynamicFromSavedIds:[],
        note:"Diagnostic only; no alerts, KV writes, purchases or queue interaction."
      };
      async function checkApi(url) {
        try {
          const res=await fetch(url,{method:"GET",redirect:"manual"});
          const contentType=String(res.headers.get("content-type")||"");
          const diag={httpStatus:res.status,contentType:contentType.slice(0,100)};
          if(!res.ok || !contentType.includes("json")) {
            return {...diag,observation:"NON_JSON_OR_HTTP_ERROR"};
          }
          const body=await res.json();
          const keys=body && typeof body==="object"?Object.keys(body):[];
          const reported=body?.result && typeof body.result==="object"
            ?Object.keys(body.result):[];
          return {...diag,apiErrorCode:body?.errCode==null?null:String(body.errCode).slice(0,24),
            rootKeys:keys.slice(0,10),resultKeys:reported.slice(0,10),
            hasProducts:Array.isArray(body?.products),
            hasTicketAreas:Array.isArray(body?.ticketAreas),
            productsCount:Array.isArray(body?.products)?body.products.length:null,
            areasCount:Array.isArray(body?.ticketAreas)?body.ticketAreas.length:null,
            hasResultProduct:Array.isArray(body?.result?.product),
            hasResultTicketArea:Array.isArray(body?.result?.ticketArea),
            sample:body};
        } catch(e){return {observation:"FETCH_OR_PARSE_ERROR",errorType:e?.name||"Error"};}
      }
      for(const name of ["products.json","ticketAreas.json"]) {
        const diagnostic=await checkApi(BASE+name);
        // Never expose the raw response, which may include arbitrary data.
        const {sample,...safe}=diagnostic;
        result.staticSources.push({file:name,...safe});
      }
      try {
        const saved=env?.TICKET_STATE
          ?await env.TICKET_STATE.get(RESEARCH_STATE_KEY,{type:"json"}):null;
        const snapshot=saved?.snapshot;
        result.cachedResearchSnapshot=Boolean(snapshot && typeof snapshot==="object"
          && snapshot.products && snapshot.areas);
        result.savedResearchCheckAt=saved?.lastCheckedAt||null;
        if(result.cachedResearchSnapshot) {
          const upcoming=Object.entries(SESSION_IDS)
            .filter(([short])=>"2026-"+short.replace("/","-")>=taipeiDate);
          for(const [short,hash] of upcoming) {
            const entry={date:"2026-"+short.replace("/","-")};
            for(const [key,records,queryKey,responseKey] of [
              ["product",snapshot.products,"productId","product"],
              ["ticketArea",snapshot.areas,"ticketAreaId","ticketArea"]
            ]) {
              const found=Object.entries(records).find(([id,data])=>
                data?.[0]===hash && typeof id==="string" && id.length<=40);
              if(!found){entry[key]={observation:"NO_CACHED_ID"};continue;}
              const [id]=found;
              const diagnostic=await checkApi("https://apis.ticketplus.com.tw/config/api/v1/get?"+
                new URLSearchParams({[queryKey]:id}));
              const matching=Array.isArray(diagnostic.sample?.result?.[responseKey])
                ?diagnostic.sample.result[responseKey].find(x=>x?.id===id):null;
              const {sample,...safe}=diagnostic;
              entry[key]={...safe,matched:Boolean(matching),
                status:typeof matching?.status==="string"?matching.status:null,
                count:typeof matching?.count==="number"?matching.count:null};
            }
            result.dynamicFromSavedIds.push(entry);
          }
        }
      } catch(e) {
        result.researchCacheError=e?.name||"Error";
      }
      return reply(result);
    }
    if (path === "/active-zone-diagnostic") {
      // Verify whether independent public product/area APIs are still working
      // for remaining sessions after the event/session API began returning 999.
      // One sample per upcoming show, two static GETs and at most six dynamic
      // GETs. No purchase, no Telegram, no credentials, no KV mutations.
      const date=new Intl.DateTimeFormat("sv-SE",{
        timeZone:"Asia/Taipei",year:"numeric",month:"2-digit",day:"2-digit"
      }).format(new Date());
      const sessions=Object.entries(SESSION_IDS).filter(([short])=>
        "2026-"+short.replace("/","-")>=date);
      const report={
        checkedAtTaipei:new Intl.DateTimeFormat("sv-SE",{
          timeZone:"Asia/Taipei",dateStyle:"short",timeStyle:"medium"
        }).format(new Date()),
        sampleMethod:"One visible product and one visible ticket area per remaining date.",
        sessionResults:[]
      };
      const shortError=e=>e?.name==="SyntaxError"?"INVALID_JSON":e?.message==="UPSTREAM_NON_200"?"UPSTREAM_NON_200":"REQUEST_FAILED";
      async function fetchJson(url) {
        const r=await fetch(url,{method:"GET",redirect:"manual"});
        if(!r.ok) throw Error("UPSTREAM_NON_200");
        return await r.json();
      }
      try {
        const [productSchema,areaSchema]=await Promise.all([
          fetchJson(BASE+"products.json"),fetchJson(BASE+"ticketAreas.json")
        ]);
        const products=Array.isArray(productSchema?.products)?productSchema.products:null;
        const areas=Array.isArray(areaSchema?.ticketAreas)?areaSchema.ticketAreas:null;
        if(!products||!areas) return reply({...report,observation:"STATIC_SCHEMA_NOT_AVAILABLE"});
        for(const [short,hex] of sessions) {
          const product=products.find(p=>p?.sessionId===hex && p.hidden!==true && typeof p.productId==="string");
          const area=areas.find(a=>a?.sessionId===hex && a.hidden!==true && typeof a.ticketAreaId==="string");
          const item={date:"2026-"+short.replace("/","-"),
            staticProductFound:Boolean(product),staticAreaFound:Boolean(area)};
          for(const [kind,id,param] of [["product",product?.productId,"productId"],["ticketArea",area?.ticketAreaId,"ticketAreaId"]]) {
            if(!id) {item[kind]={available:false};continue;}
            try {
              const body=await fetchJson("https://apis.ticketplus.com.tw/config/api/v1/get?"+
                new URLSearchParams({[param]:id}));
              const records=body?.result?.[kind];
              const record=Array.isArray(records)?records.find(x=>x?.id===id):null;
              item[kind]={apiErrorCode:body?.errCode==null?null:String(body.errCode).slice(0,20),
                matched:Boolean(record),status:typeof record?.status==="string"?record.status:null,
                count:typeof record?.count==="number"?record.count:null,
                limit:typeof record?.[kind==="product"?"productLimit":"ticketAreaLimit"]==="boolean"
                  ?record[kind==="product"?"productLimit":"ticketAreaLimit"]:null};
            }catch(e){item[kind]={observation:shortError(e)};}
          }
          report.sessionResults.push(item);
        }
        return reply({...report,observation:"COMPLETED",
          note:"Sampling does not prove full ticket inventory or UI labels; counts of 0 are not a buyable ticket."});
      } catch(e) {
        return reply({...report,observation:"UPSTREAM_SOURCE_UNAVAILABLE",
          errorType:shortError(e),note:"No stored state changed."});
      }
    }
    if (path === "/active-session-diagnostic") {
      // Read-only investigation of Ticket Plus application error 999.
      // Each upcoming event session is queried independently; no KV writes,
      // no Telegram messages, no retries, no authentication or queueing.
      const now=new Date();
      const taipeiToday=new Intl.DateTimeFormat("sv-SE",{
        timeZone:"Asia/Taipei",year:"numeric",month:"2-digit",day:"2-digit"
      }).format(now);
      const remaining=[
        ["2026-12-18","s000002291"],
        ["2026-12-19","s000002292"],
        ["2026-12-20","s000002293"]
      ].filter(([date])=>date>=taipeiToday);
      const checks=[];
      for(const [date,id] of remaining) {
        try {
          const url="https://apis.ticketplus.com.tw/config/api/v1/get?"+
            new URLSearchParams({eventId:"e000001534",sessionId:id});
          const r=await fetch(url,{method:"GET",redirect:"manual"});
          const body=r.ok ? await r.json() : null;
          const rows=Array.isArray(body?.result?.session)?body.result.session:[];
          const match=rows.find(x=>x?.id===id);
          checks.push({
            date,httpStatus:r.status,apiErrorCode:body?.errCode==null?null:String(body.errCode).slice(0,24),
            sessionMatched:Boolean(match),status:typeof match?.status==="string"?match.status:null
          });
        } catch (e) {
          checks.push({date,observation:"REQUEST_ERROR",errorType:e?.name||"Error"});
        }
      }
      return reply({checkedAtTaipei:new Intl.DateTimeFormat("sv-SE",{
          timeZone:"Asia/Taipei",dateStyle:"short",timeStyle:"medium"
        }).format(now),
        activeSessionsChecked:remaining.length,checks,
        note:"Read-only individual API probes. No Telegram messages, purchases, or stored state changes."});
    }
    if (path === "/research-status" || path === "/research-evidence") {
      try {return reply(await getResearchStatus(env,path === "/research-evidence"));}
      catch(e){return reply({enabled:env?.RESEARCH_ENABLED==="true",
        firstBaselineSaved:false,observation:"RESEARCH_STORAGE_UNAVAILABLE",
        note:"Read-only status. No official API requests or Telegram alerts were triggered."});}
    }
    if (path === "/inventory-all-summary") {
      // Explicit one-off diagnostic endpoint; NOT used by the Cron scheduler.
      // Reads public static schema and dynamic status in groups of <=60 IDs.
      // Never buys, saves states, or sends Telegram.
      let diagnosticStage="INITIAL";
      let completedRequests=0;
      try {
        const getJson=async(url)=>{
          const response=await fetch(url,{method:"GET",redirect:"manual"});
          completedRequests++;
          if(!response.ok) throw new Error("HTTP_"+response.status);
          return await response.json();
        };
        diagnosticStage="STATIC_FETCH";
        const [pStatic,aStatic]=await Promise.all([
          getJson(BASE+"products.json"),getJson(BASE+"ticketAreas.json")
        ]);
        if(!Array.isArray(pStatic?.products)||!Array.isArray(aStatic?.ticketAreas)) {
          return reply({observation:"STATIC_SCHEMA_INVALID"});
        }
        diagnosticStage="STATIC_PARSE";
        const recognized=new Set(Object.values(SESSION_IDS));
        const products=pStatic.products.filter(x=>
          x && recognized.has(x.sessionId) && x.hidden!==true && typeof x.productId==="string");
        const areas=aStatic.ticketAreas.filter(x=>
          x && recognized.has(x.sessionId) && x.hidden!==true && typeof x.ticketAreaId==="string");
        const batches=(items,size=60)=>Array.from({length:Math.ceil(items.length/size)},(_,i)=>
          items.slice(i*size,(i+1)*size));
        const uniqueProducts=[...new Set(products.map(p=>p.productId))];
        const uniqueAreas=[...new Set(areas.map(a=>a.ticketAreaId))];
        // Stay below Cloudflare free-tier external subrequest limits; fail closed.
        if(uniqueProducts.length>600 || uniqueAreas.length>600) {
          return reply({observation:"UNEXPECTED_ITEM_COUNT"});
        }
        async function getDynamic(key,ids,resultKey) {
          const packs=batches(ids);
          const results=[];
          const codes=[];
          for(let i=0;i<packs.length;i+=3) {
            diagnosticStage=(key==="productId"?"PRODUCT_BATCH_":"AREA_BATCH_")+Math.floor(i/3);
            const current=packs.slice(i,i+3);
            const replies=await Promise.all(current.map(pack=>
              getJson("https://apis.ticketplus.com.tw/config/api/v1/get?"+
                new URLSearchParams({[key]:pack.join(",")}))
            ));
            for(const value of replies) {
              codes.push(value?.errCode??null);
              if(!["0","00"].includes(String(value?.errCode)) ||
                !Array.isArray(value?.result?.[resultKey])) {
                throw new Error("DYNAMIC_API_ERROR");
              }
              results.push(...value.result[resultKey]);
            }
          }
          diagnosticStage=(key==="productId"?"PRODUCT_INDEX":"AREA_INDEX");
          const indexed=new Map();
          for(const record of results) {
            if(typeof record?.id!=="string" || indexed.has(record.id)) {
              throw new Error("DUPLICATE_OR_INVALID_DYNAMIC_ID");
            }
            indexed.set(record.id,record);
          }
          if(ids.some(id=>!indexed.has(id)) || indexed.size!==ids.length) {
            throw new Error("DYNAMIC_INCOMPLETE");
          }
          return {indexed,codes,totalRequests:packs.length};
        }
        diagnosticStage="PRODUCTS_BEGIN";
        const pDynamic=await getDynamic("productId",uniqueProducts,"product");
        diagnosticStage="AREAS_BEGIN";
        const aDynamic=await getDynamic("ticketAreaId",uniqueAreas,"ticketArea");
        const normalizeStatus=x=>typeof x?.status==="string" ? x.status : "missing";
        function summaryFor(list,field,mapping) {
          const statuses={};
          let countPositive=0,countZero=0,countNull=0;
          const unusual=[];
          for(const obj of list) {
            const v=mapping.get(obj[field]),status=normalizeStatus(v);
            statuses[status]=(statuses[status]||0)+1;
            if(typeof v?.count==="number") {
              if(v.count>0) countPositive++;
              else if(v.count===0) countZero++;
            }else countNull++;
            if(status!=="soldout" && unusual.length<5) {
              unusual.push({id:obj[field],status,count:typeof v.count==="number"?v.count:null});
            }
          }
          return {count:list.length,statuses,positiveCountEntries:countPositive,
            zeroCountEntries:countZero,missingCountEntries:countNull,
            nonSoldoutSamples:unusual};
        }
        diagnosticStage="BUILD_SUMMARY";
        const sessions=Object.entries(SESSION_IDS).map(([label,id])=>{
          const ps=products.filter(x=>x.sessionId===id);
          const as=areas.filter(x=>x.sessionId===id);
          return {label,products:summaryFor(ps,"productId",pDynamic.indexed),
            ticketAreas:summaryFor(as,"ticketAreaId",aDynamic.indexed)};
        });
        diagnosticStage="SEND_SUMMARY";
        return reply({
          source:"Ticket Plus official dynamic product/area status; full visible schema scan",
          checkedAtTaipei:new Date().toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}),
          productsChecked:uniqueProducts.length,areasChecked:uniqueAreas.length,
          officialRequests:2+pDynamic.totalRequests+aDynamic.totalRequests,
          sessions,
          note:"status and counts cannot on their own prove the UI says 暫無票券. No alerts, orders, or state changes."
        });
      }catch(e) {
        const reason=String(e?.message||"");
        const safeName=["TypeError","SyntaxError","RangeError","Error"].includes(e?.name)?e.name:"OTHER_ERROR";
        return reply({observation:"FULL_STOCK_DIAGNOSTIC_FAILED",
          failedStage:diagnosticStage,
          completedRequests,
          errorType:safeName,
          errorCode:/^(HTTP_\d+|DYNAMIC_API_ERROR|DUPLICATE_OR_INVALID_DYNAMIC_ID|DYNAMIC_INCOMPLETE)$/.test(reason)?
            reason:"UNEXPECTED_RESPONSE",
          note:"Diagnostic only. No ticket state, KV state, Telegram settings or cron triggers were changed."});
      }
    }
    if (path === "/inventory-sample") {
      // Read-only feasibility probe. Two sample products and up to two matched
      // ticket areas from each of six event sessions. No orders, KV, or Telegram.
      const getJson=async url=>{
        const response=await fetch(url,{method:"GET",redirect:"manual"});
        if(!response.ok) throw new Error("SOURCE_HTTP_"+response.status);
        const body=await response.json();
        return body;
      };
      try {
        const [staticProducts,staticAreas]=await Promise.all([
          getJson(BASE+"products.json"),getJson(BASE+"ticketAreas.json")
        ]);
        if(!Array.isArray(staticProducts?.products) || !Array.isArray(staticAreas?.ticketAreas)) {
          return reply({observation:"UNEXPECTED_STATIC_SCHEMA"});
        }
        const sessions=Object.entries(SESSION_IDS).map(([label,sessionId])=>{
          const products=staticProducts.products.filter(p=>p?.sessionId===sessionId && p.hidden!==true);
          const uniqueAreas=new Set();
          const sample=[];
          for(const p of products) {
            if(typeof p.productId!=="string") continue;
            const area=typeof p.ticketAreaId==="string"?p.ticketAreaId:null;
            if(area && uniqueAreas.has(area)) continue;
            sample.push(p);
            if(area) uniqueAreas.add(area);
            if(sample.length>=2) break;
          }
          return {label,sessionId,products:sample};
        });
        const ids=sessions.flatMap(s=>s.products.map(p=>p.productId));
        const areaIds=[...new Set(sessions.flatMap(s=>s.products.map(p=>p.ticketAreaId).filter(Boolean)))];
        if(ids.length!==12 || areaIds.length<6 || areaIds.length>12) {
          return reply({observation:"UNEXPECTED_SAMPLE_COUNT",products:ids.length,areas:areaIds.length});
        }
        const dynBase="https://apis.ticketplus.com.tw/config/api/v1/get?";
        const [liveProducts,liveAreas]=await Promise.all([
          getJson(dynBase+new URLSearchParams({productId:ids.join(",")})),
          getJson(dynBase+new URLSearchParams({ticketAreaId:areaIds.join(",")}))
        ]);
        const productItems=Array.isArray(liveProducts?.result?.product)?liveProducts.result.product:[];
        const areaItems=Array.isArray(liveAreas?.result?.ticketArea)?liveAreas.result.ticketArea:[];
        const products=new Map(productItems.map(x=>[x?.id,x]));
        const areas=new Map(areaItems.map(x=>[x?.id,x]));
        return reply({
          source:"Ticket Plus dynamic product and ticketArea sample",
          stockVerified:false,
          productApiCode:liveProducts?.errCode??null,
          areaApiCode:liveAreas?.errCode??null,
          requestedProducts:ids.length, returnedProducts:productItems.length,
          requestedAreas:areaIds.length, returnedAreas:areaItems.length,
          sessions:sessions.map(x=>({
            date:x.label,
            samples:x.products.map(p=>{
              const dp=products.get(p.productId)||{};
              const da=areas.get(p.ticketAreaId)||{};
              return {
                productId:p.productId,
                ticketAreaId:p.ticketAreaId||null,
                productStatus:dp.status??null,
                productCount:typeof dp.count==="number"?dp.count:null,
                productLimit:typeof dp.productLimit==="boolean"?dp.productLimit:null,
                areaStatus:da.status??null,
                areaCount:typeof da.count==="number"?da.count:null,
                areaLimit:typeof da.ticketAreaLimit==="boolean"?da.ticketAreaLimit:null
              };
            })
          })),
          note:"Sample-only data; cannot yet equate counts/states to gray temporary-unavailable or blue purchase button."
        });
      } catch(e) {
        return reply({observation:"DYNAMIC_SAMPLE_FAILED",
          errorType:e?.name||"Error",
          reason:String(e?.message||"").startsWith("SOURCE_HTTP_")?String(e.message).slice(0,32):"UNEXPECTED_RESPONSE"});
      }
    }
    if (path === "/stock-schema") {
      // Read-only feasibility probe for session vs. ticket area/product signals.
      // Nothing here triggers Telegram, KV writes, purchases, or a schedule.
      try {
        const result = {};
        for (const file of ["products", "ticketAreas"]) {
          const response = await fetch(BASE + file + ".json", {method:"GET",redirect:"manual"});
          result[file+"Http"]=response.status;
          if (!response.ok) return reply({...result,observation:"SOURCE_NOT_ACCESSIBLE"});
          const json=await response.json();
          const list=json && Array.isArray(json[file])?json[file]:null;
          result[file+"RootKeys"]=json && typeof json==="object"?Object.keys(json).slice(0,8):[];
          result[file+"Count"]=list?.length ?? null;
          result[file+"SampleKeys"]=list?.length?Object.keys(list[0]).slice(0,30):[];
          if (!list) return reply({...result,observation:"UNEXPECTED_SOURCE_SCHEMA"});
          result[file+"IdsHaveSession"]=list.some(item=>item && Object.values(SESSION_IDS).includes(item.sessionId));
          result[file+"CountsBySession"]=Object.fromEntries(
            Object.entries(SESSION_IDS).map(([label,sessionId])=>
              [label,list.filter(item=>item?.sessionId===sessionId).length]
            )
          );
          // Confirm field names before trying inventory-aware alerts.
          result[file+"StatusFields"]=list.length?
            Object.keys(list[0]).filter(key=>/status|count|limit|stock|sale|sold/i.test(key)):[];
          result[file+"SampleId"]=file==="products"?
            String(list[0]?.productId||"").slice(0,25):String(list[0]?.ticketAreaId||"").slice(0,25);
        }
        result.note="Schema discovery only; zero ticket availability conclusions. No notifications sent.";
        return reply(result);
      } catch(e) {
        return reply({observation:"SCHEMA_READ_FAILED",errorType:e?.name||"Error"});
      }
    }
    if (path === "/bot-ui-status") {
      try { return reply(await getButtonUIStatus(env)); }
      catch(e){ return reply({buttonSetupReady:false,reason:"STATUS_READ_FAILED"}); }
    }
    if (path === "/monitor-preview") {
      try { return reply(await dryRunStatus(env)); }
      catch(e) {
        const message=String(e?.message||"");
        const safeReason=message.startsWith("Official API inaccessible")
          ? "API_HTTP_OR_CONTENT_TYPE"
          : message==="Official API returned application error"
            ? "API_APPLICATION_ERROR"
            : message==="Incomplete official session list"
              ? "API_SESSION_COUNT"
              : message==="Missing or duplicate official session identifier"
                ? "API_SESSION_ID"
                : message==="Unexpected or missing official status"
                  ? "API_UNEXPECTED_STATUS"
                  : "UNEXPECTED_READ_ERROR";
        return reply({
          apiReadSuccess:false, observation:"UNKNOWN", failedStage:"official_status_read",
          errorCode:safeReason, errorType:e?.name||"Error",
          upstreamDiagnostic:e?.safeDiagnostic||null,
          note:"No schedule, KV writes or Telegram alerts were run. This reports only the official API error code and JSON field names."
        });
      }
    }
    if (path === "/all-status") {
      // The six public session URLs correspond to these non-secret backend IDs,
      // independently verified against the 12/12 result; one read-only query.
      const sessionMap = [
        ["12/12（六）18:30", "s000002288"],
        ["12/13（日）18:30", "s000002289"],
        ["12/15（二）19:30", "s000002290"],
        ["12/18（五）19:30", "s000002291"],
        ["12/19（六）18:30", "s000002292"],
        ["12/20（日）18:30", "s000002293"]
      ];
      const query = new URLSearchParams({
        eventId:"e000001534", sessionId:sessionMap.map(x=>x[1]).join(",")
      });
      const url = "https://apis.ticketplus.com.tw/config/api/v1/get?" + query.toString();
      try {
        const response = await fetch(url,{method:"GET",redirect:"manual"});
        const report={
          source:"Ticket Plus official status API",
          checkedAtTaipei:new Date().toLocaleString("sv-SE",{timeZone:"Asia/Taipei"}),
          httpStatus:response.status,
          success:response.ok,
          expectedSessions:6
        };
        if (!response.ok) {
          report.observation=response.status===403?"REQUEST_BLOCKED":"OTHER_RESPONSE";
          return reply(report);
        }
        const json=await response.json();
        const list=Array.isArray(json?.result?.session)?json.result.session:[];
        const byId=new Map(list.filter(x=>x && typeof x.id==="string").map(x=>[x.id,x]));
        report.apiErrorCode=json?.errCode??null;
        report.returnedSessions=list.length;
        report.sessions=sessionMap.map(([label,id])=>({
          label, backendId:id,
          status:typeof byId.get(id)?.status==="string" ? byId.get(id).status : "unknown",
          matched:byId.has(id)
        }));
        report.allSixMatched=report.sessions.every(x=>x.matched);
        report.note="Status is a sale-state signal, NOT verified live ticket inventory. No alerts or purchases.";
        return reply(report);
      } catch (error) {
        return reply({source:"Ticket Plus official status API",observation:"REQUEST_FAILED",
          errorType:error?.name || "UnknownError"});
      }
    }
    if (path === "/status-probe") {
      // Read-only, one session. The IDs are public event/session identifiers
      // used by the site; no login information or credentials.
      const apiUrl = "https://apis.ticketplus.com.tw/config/api/v1/get"
        + "?eventId=e000001534&sessionId=s000002288";
      try {
        const res = await fetch(apiUrl, {method:"GET", redirect:"manual"});
        const report = {source:"Ticket Plus status API", date:"2026-12-12",
          httpStatus:res.status, success:res.ok,
          contentType:res.headers.get("content-type")};
        if (!res.ok) {
          report.observation = res.status === 403 ? "REQUEST_BLOCKED" : "OTHER_RESPONSE";
          return reply(report);
        }
        const body = await res.text();
        if (body.length > 500_000) return reply({...report,observation:"TOO_LARGE_TO_INSPECT"});
        try {
          const data = JSON.parse(body);
          const list = data && data.result && data.result.session;
          report.jsonParsed = true;
          report.topLevelKeys = data && typeof data === "object" ? Object.keys(data).slice(0,12) : [];
          report.resultKeys = data?.result && typeof data.result === "object" ? Object.keys(data.result).slice(0,15) : [];
          report.sessionCount = Array.isArray(list) ? list.length : 0;
          report.sessions = Array.isArray(list) ? list.slice(0,3).map(x=>({
            keys:x && typeof x === "object" ? Object.keys(x).slice(0,30) : [],
            status:x?.status,
            id:x?.sessionId || x?.id || null,
            hasTicketCounts: x && typeof x === "object"
              ? Object.keys(x).some(k=>/remain|stock|available|quantity|quota/i.test(k)) : false
          })) : [];
          report.note = "Status alone is not proof of actual available tickets; verify against official UI.";
        } catch {
          report.jsonParsed = false;
        }
        return reply(report);
      } catch (e) {
        return reply({source:"Ticket Plus status API",observation:"REQUEST_FAILED",errorType:e?.name||"UnknownError"});
      }
    }
    const filename = (path === "/check" || path === "/event-fields") ? "event.json" : "sessions.json";
    try {
      const res = await fetch(BASE + filename, {method:"GET",redirect:"manual"});
      const result = {
        source: "Ticket Plus official event resource", file:filename,
        httpStatus:res.status, success:res.ok,
        contentType:res.headers.get("content-type"),
        observation:res.status===403?"REQUEST_BLOCKED":res.ok?"RESPONSE_RECEIVED":"OTHER_RESPONSE"
      };
      if (!res.ok) return reply(result);
      const data = await res.text();
      if (data.length > 500_000) return reply({...result, observation:"TOO_LARGE_TO_INSPECT"});
      try {
        const parsed = JSON.parse(data);
        result.jsonParsed = true;
        if (path === "/event-fields") {
          const fields = [];
          let visited = 0;
          const significant = /(?:status|sale|sold|stock|remain|ticket|buy|session|quota|limit|quantity|isopen|sell|open|stop|start|end|available|銷售|售票|票券|開賣)/i;
          function walk(value, pathName, depth) {
            if (++visited > 4000 || depth > 6 || fields.length >= 65 || value == null) return;
            if (Array.isArray(value)) {
              if (value.length) walk(value[0], pathName + "[0]", depth + 1);
              return;
            }
            if (typeof value !== "object") return;
            for (const [key,child] of Object.entries(value)) {
              const nextPath = pathName + "." + key;
              if (significant.test(key)) {
                fields.push({
                  path: nextPath, type:Array.isArray(child)?"array":typeof child,
                  sample: typeof child === "number" || typeof child === "boolean"
                    ? child : (typeof child === "string" ? child.slice(0,70) : undefined),
                  count:Array.isArray(child)?child.length:undefined
                });
              }
              if (child && typeof child === "object") walk(child,nextPath,depth+1);
              if (fields.length >= 65 || visited > 4000) break;
            }
          }
          walk(parsed,"$",0);
          result.fieldCount = fields.length;
          result.fields = fields;
          result.note = "Event metadata is not live stock. Ticket-related fields need independent positive availability validation.";
          return reply(result);
        }
        if (path === "/sessions-summary") {
          const list = parsed && Array.isArray(parsed.sessions) ? parsed.sessions : [];
          result.sessionCount = list.length;
          result.sessions = list.map((session) => ({
            sessionId: String(session.sessionId || "").slice(0,40),
            date: String(session.date || "").slice(0,45),
            time: String(session.time || "").slice(0,45),
            hidden: session.hidden,
            ticketArea: session.ticketArea,
            exposeStart: session.exposeStart,
            exposeEnd: session.exposeEnd,
            possibleStatusKeys: Object.keys(session).filter(k => /status|sold|remain|stock|available|buy|sale|expose|ticket/i.test(k)),
            validKnownId: Object.values(SESSION_IDS).includes(String(session.sessionId||""))
          }));
          result.allSixMatched = result.sessionCount === 6 && result.sessions.every(x=>x.validKnownId);
          return reply(result);
        }
        result.shape = summarizeShape(parsed);
        const serialized = JSON.stringify(parsed);
        result.sessionsMentioned = Object.fromEntries(Object.entries(SESSION_IDS).map(([label,id]) =>
          [label,serialized.includes(id)]));
      } catch {
        result.jsonParsed = false;
      }
      return reply(result);
    } catch (e) {
      return reply({observation:"REQUEST_FAILED", errorType:e?.name || "UnknownError"});
    }
  },
  async scheduled(controller, env, ctx) {
    // Preserve one-minute sale monitoring and one-tap Telegram setup.
    // Deeper zone evidence collection is independently gated to every 5 min.
    // A research API failure must never suppress the primary onsale alert.
    const jobs=[runScheduledMonitor(env),registerButtonUI(env)];
    if(shouldRunResearch(controller?.scheduledTime??Date.now())) {
      jobs.push(runZoneResearch(env));
    }
    ctx.waitUntil(Promise.allSettled(jobs));
  }
};
