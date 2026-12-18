import test from "node:test";
import assert from "node:assert/strict";
import {SESSIONS,readOfficialStatus,decide} from "../monitor.js";

function reply(ids,{code="00",values={},rows}={}) {
  return {
    ok:true,status:200,headers:{get:()=>"application/json"},
    json:async()=>({
      errCode:code,
      result:{session:rows??ids.map(id=>({id,status:values[id]||"soldout"}))}
    })
  };
}
function fake(fn) {
  const calls=[];
  const fetcher=async url=>{
    const u=new URL(url),ids=(u.searchParams.get("sessionId")||"").split(",");
    calls.push(ids);
    return fn(ids);
  };
  return {calls,fetcher};
}
const date=new Date("2026-12-18T03:31:00.000Z");
test("after Dec 15, API 999 on six sessions recovers Dec 18-20 batch",async()=>{
  const {calls,fetcher}=fake(ids=>ids.length===6
    ?reply(ids,{code:"999",rows:[]})
    :reply(ids,{values:{s000002292:"onsale",s000002291:"soldout",s000002293:"pending"}}));
  const result=await readOfficialStatus(fetcher,date);
  assert.equal(calls.length,2);
  assert.equal(calls[0].length,6);
  assert.deepEqual(calls[1],["s000002291","s000002292","s000002293"]);
  assert.equal(result.s000002288,"ended");
  assert.equal(result.s000002289,"ended");
  assert.equal(result.s000002290,"ended");
  assert.equal(result.s000002291,"soldout");
  assert.equal(result.s000002292,"onsale");
  assert.equal(result.s000002293,"pending");
  const {pending}=decide({},result);
  assert.deepEqual(pending.map(x=>x.session.id),["s000002292"]);
});
test("when active batch also gives 999, single success is usable without inventing unavailable statuses",async()=>{
  const {calls,fetcher}=fake(ids=>ids.length>1?reply(ids,{code:"999",rows:[]})
    :ids[0]==="s000002292"?reply(ids,{values:{s000002292:"onsale"}})
    :reply(ids,{code:"999",rows:[]}));
  const result=await readOfficialStatus(fetcher,date);
  assert.equal(calls.length,5);
  assert.equal(result.s000002291,"unknown");
  assert.equal(result.s000002292,"onsale");
  assert.equal(result.s000002293,"unknown");
  assert.equal(decide({},result).pending.length,1);
});
test("when no remaining dates are readable, 999 never becomes soldout",async()=>{
  const {fetcher}=fake(ids=>reply(ids,{code:"999",rows:[]}));
  await assert.rejects(readOfficialStatus(fetcher,date),err=>
    err?.safeDiagnostic?.upstreamErrorCode==="999");
});
test("previous onsale delivery is retained during temporary unknown and does not re-notify",()=>{
  const old={s000002292:{status:"onsale",notified:true}};
  const cur=Object.fromEntries(SESSIONS.map(s=>[s.id,"unknown"]));
  const first=decide(old,cur);
  assert.equal(first.pending.length,0);
  assert.deepEqual(first.next.s000002292,old.s000002292);
  const next={...cur,s000002292:"onsale"};
  assert.equal(decide(first.next,next).pending.length,0);
});
test("over and lock are not interpreted as onsale",async()=>{
  const values={s000002288:"over",s000002292:"lock",s000002293:"onsale"};
  const {fetcher}=fake(ids=>reply(ids,{values}));
  const result=await readOfficialStatus(fetcher,date);
  assert.equal(result.s000002288,"over");
  assert.equal(result.s000002292,"lock");
  assert.deepEqual(decide({},result).pending.map(x=>x.session.id),["s000002293"]);
});
test("non-999 API errors still fail closed and never trigger a false positive",async()=>{
  const {calls,fetcher}=fake(ids=>reply(ids,{code:"4010",rows:[]}));
  await assert.rejects(readOfficialStatus(fetcher,date),err=>
    err?.safeDiagnostic?.upstreamErrorCode==="4010");
  assert.equal(calls.length,1);
});
test("December 20 same-day shows remain eligible",async()=>{
  const now=new Date("2026-12-20T03:00:00Z");
  const {calls,fetcher}=fake(ids=>ids.length>1?reply(ids,{code:"999",rows:[]})
    :reply(ids,{values:{s000002293:"onsale"}}));
  const current=await readOfficialStatus(fetcher,now);
  assert.equal(current.s000002293,"onsale");
  assert.equal(current.s000002292,"ended");
  assert.deepEqual(calls[1],["s000002293"]);
});
