#!/usr/bin/env node
'use strict';
// Read-only real Mews demo smoke test. No Firebase dependencies or writes.
const {discover}=require('../functions/pms-mews-discovery');
const {loadStays}=require('../functions/pms-mews-lookup');
const {planSync}=require('../functions/pms-mews-sync-plan');
const {assertSafeOutboundUrl}=require('../functions/pms-ssrf-guard');
const dns=require('node:dns').promises;
let stage='credentials';
async function main(){
 const clientToken=process.env.MEWS_CLIENT_TOKEN,accessToken=process.env.MEWS_ACCESS_TOKEN;
 if(!clientToken||!accessToken)throw Error('MEWS_CLIENT_TOKEN and MEWS_ACCESS_TOKEN are required');
 const cfg={baseUrl:'https://api.mews-demo.com/api/connector/v1',clientToken,accessToken};
 const deps={fetch:async (url,init)=>{
   const response=await globalThis.fetch(url,init);
   if(response.status===429){
    const header=response.headers.get('Retry-After');
    console.error(JSON.stringify({step:'rate-limit',retryAfter:header&&(/^\d+$/.test(header)||Number.isFinite(Date.parse(header)))?header:null,automaticRetry:false}));
   }
   return response;
 },decrypt:x=>x,assertSafeUrl:(url,label)=>assertSafeOutboundUrl(url,label,async host=>(await dns.lookup(host,{all:true})).map(x=>x.address))};
 stage='enterprise-and-services';
 const selected=process.env.MEWS_SERVICE_ID;
 let found,serviceId;
 if(selected){
  stage='room-discovery';
  serviceId=selected;
  found=await discover({...cfg,serviceId},deps);
 }else{
  const first=await discover(cfg,deps);
  if(!first.services.length)throw Error('No active bookable service');
  if(first.services.length!==1){
   console.log(JSON.stringify({serviceChoices:first.services}));
   throw Error('Select MEWS_SERVICE_ID explicitly');
  }
  serviceId=first.services[0].id;
  stage='room-discovery';
  found=await discover({...cfg,enterpriseId:first.enterprise.id,serviceId},deps);
 }
 console.log(JSON.stringify({step:'discovery',services:found.services.length,timezone:found.enterprise.timeZone}));
 const scoped={...cfg,enterpriseId:found.enterprise.id,timeZone:found.enterprise.timeZone,serviceId};
 if(!found.rooms.length)throw Error('No active accommodation resources');
 // Synthetic room identifiers avoid accidental name collisions. Not a real CRM mapping.
 const roomMap=Object.fromEntries(found.rooms.map((r,i)=>[r.id,'demo-room-'+(i+1)]));
 stage='reservation-loading';
 const snapshot=await loadStays({...scoped,roomMap},deps);
 stage='sync-planning';
 const plan=planSync({tenantId:'demo-smoke-only',enterpriseId:scoped.enterpriseId,serviceId,stays:snapshot.stays});
 const counts={};for(const x of [...snapshot.issues,...plan.issues])counts[x.code]=(counts[x.code]||0)+1;
 console.log(JSON.stringify({step:'preview',rooms:found.rooms.length,stays:snapshot.stays.length,guests:snapshot.stays.reduce((n,s)=>n+s.guests.length,0),multiGuestStays:snapshot.stays.filter(s=>s.guests.length>1).length,plannedCheckIns:plan.actions.filter(a=>a.type==='CHECK_IN').length,issues:counts}));
 if(!snapshot.stays.length||!plan.actions.length)throw Error('No usable active reservation; smoke coverage incomplete');
 if(process.env.MEWS_EMULATOR_IMPORT==='1'){
  stage='isolated-emulator-import';
  await require('./mews-demo-emulator-import').verifyDemoImport({cfg:{...scoped,roomMap},tenantId:'demo-smoke-only',snapshot,plan});
  console.log('PASS: real demo data imported into isolated local emulator; no production writes');
 }else console.log('PASS: demo discovery, mapping and read-only plan; no database writes');
}
main().catch(err=>{
 const message=String(err?.message||'');
 const allowed=/^(Mews HTTP \d+|Mews request timed out|Mews request failed|Mews response too large|Invalid Mews collection|Invalid Mews cursor|Mews pagination limit exceeded|Mews enterprise mismatch|Mews hotel or timezone mismatch|Invalid Mews service|No active bookable service|Select MEWS_SERVICE_ID explicitly|No active accommodation resources|No usable active reservation; smoke coverage incomplete)$/;
 console.error(JSON.stringify({stage,error:allowed.test(message)?message:'Unexpected error (details suppressed)'}));
 process.exitCode=1;
});
