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
 const fs=require('node:fs');
 const path=require('node:path');
 const os=require('node:os');
 const {createHash,randomUUID}=require('node:crypto');
 const cacheDir=path.join(os.homedir(),'.hotizy-mews-demo-cache');
 const digest=x=>createHash('sha256').update(x).digest('hex');
 const scopeKey=digest(JSON.stringify([cfg.baseUrl,clientToken,accessToken]));
 const cooldownFile=path.join(cacheDir,scopeKey+'.cooldown.json');
 const ttl=30*60*1000;
 const schemas={
  'services/getAll':['Services',['Id','EnterpriseId','IsActive','Data','Names','Name']],
  'resourceCategories/getAll':['ResourceCategories',['Id','EnterpriseId','ServiceId','IsActive','Type']],
  'resourceCategoryAssignments/getAll':['ResourceCategoryAssignments',['ResourceId','CategoryId','IsActive']],
  'resources/getAll':['Resources',['Id','EnterpriseId','IsActive','Name']]
 };
 fs.mkdirSync(cacheDir,{recursive:true,mode:0o700});
 if(!fs.lstatSync(cacheDir).isDirectory()||fs.lstatSync(cacheDir).isSymbolicLink())throw Error('Invalid demo cache directory');
 fs.chmodSync(cacheDir,0o700);
 function read(file){
  try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError)return null;throw e;}
 }
 function save(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file);}
  finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
 }
 const deps={fetch:async (url,init)=>{
   const endpoint=new URL(url).pathname.replace('/api/connector/v1/','');
   const schema=stage==='room-discovery'||stage==='enterprise-and-services'?schemas[endpoint]:null;
   const file=schema?path.join(cacheDir,digest(JSON.stringify([scopeKey,url,init.body]))+'.json'):null;
   const cooldown=read(cooldownFile);
   if(Number.isFinite(cooldown?.until)&&cooldown.until>Date.now()){
    console.error(JSON.stringify({step:'rate-limit-cooldown',until:new Date(cooldown.until).toISOString(),automaticRetry:false}));
    return new Response(null,{status:429,headers:{'Retry-After':String(Math.ceil((cooldown.until-Date.now())/1000))}});
   }
   if(file){
    const old=read(file);
    if(old?.version===1&&Number.isFinite(old.savedAt)&&old.savedAt<=Date.now()&&Date.now()-old.savedAt<ttl&&Array.isArray(old.data?.[schema[0]])){
     console.log(JSON.stringify({step:'discovery-cache-hit',endpoint}));
     return new Response(JSON.stringify(old.data),{status:200,headers:{'Content-Type':'application/json'}});
    }
   }
   const response=await globalThis.fetch(url,init);
   if(response.status===429){
    const header=response.headers.get('Retry-After');
    const now=Date.now();
    const parsed=header&&/^\d+$/.test(header)?now+Number(header)*1000:Date.parse(header||'');
    const until=Math.max(now+1000,Number.isFinite(parsed)?parsed:now+300000);
    save(cooldownFile,{until});
    console.error(JSON.stringify({step:'rate-limit',retryAfter:header&&(/^\d+$/.test(header)||Number.isFinite(Date.parse(header)))?header:null,until:new Date(until).toISOString(),automaticRetry:false}));
   }
   if(file&&response.ok){
    // Limit cache population to the same response size as the transport.
    const reader=response.clone().body.getReader(),chunks=[];
    let size=0;
    try{
     for(;;){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>2*1024*1024)break;
      chunks.push(Buffer.from(value));
     }
    }finally{reader.cancel().catch(()=>{});}
    if(size<=2*1024*1024){
     let raw;try{raw=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch(_){}
     if(Array.isArray(raw?.[schema[0]])&&(raw.Cursor==null||typeof raw.Cursor==='string')){
      const rows=raw[schema[0]].map(row=>Object.fromEntries(schema[1].filter(k=>row&&Object.hasOwn(row,k)).map(k=>[k,k==='Data'?{Discriminator:row.Data?.Discriminator}:row[k]])));
      save(file,{version:1,savedAt:Date.now(),data:{[schema[0]]:rows,Cursor:raw.Cursor??null}});
      console.log(JSON.stringify({step:'discovery-cache-save',endpoint}));
     }
    }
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
