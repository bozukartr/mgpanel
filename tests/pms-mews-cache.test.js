'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {cachedStays}=require('../functions/pms-mews-lookup');
const cfg={baseUrl:'https://api.mews-demo.com/api/connector/v1',enterpriseId:'e',serviceId:'s',timeZone:'Europe/Istanbul',clientToken:'a',accessToken:'b',roomMap:{r:'101'}};
test('concurrent searches share one load',async()=>{
 let calls=0,release;
 const loader=()=>{calls++;return new Promise(r=>release=r);};
 const deps={mewsTenantId:'cache-concurrent'};
 const a=cachedStays(cfg,deps,{},loader),b=cachedStays(cfg,deps,{},loader);
 await Promise.resolve();assert.equal(calls,1);release({stays:[],issues:[]});
 assert.deepEqual(await a,await b);
});
test('tenant and configuration changes isolate cache',async()=>{
 let calls=0;const loader=async()=>++calls;
 const deps={mewsTenantId:'cache-scope'};
 assert.equal(await cachedStays(cfg,deps,{},loader),1);
 assert.equal(await cachedStays(cfg,deps,{},loader),1);
 assert.equal(await cachedStays(cfg,{mewsTenantId:'cache-other'}, {},loader),2);
 assert.equal(await cachedStays({...cfg,roomMap:{r:'102'}},deps,{},loader),3);
 assert.equal(await cachedStays({...cfg,accessToken:'new'},deps,{},loader),4);
});
test('failed loads are retried',async()=>{
 let calls=0;const loader=async()=>{if(++calls===1)throw Error('offline');return calls;};
 const deps={mewsTenantId:'cache-failed'};
 await assert.rejects(cachedStays(cfg,deps,{},loader),/offline/);
 assert.equal(await cachedStays(cfg,deps,{},loader),2);
});
test('diagnostics and unscoped calls bypass cache',async()=>{
 let calls=0;const loader=async()=>++calls;const deps={mewsTenantId:'cache-test'};
 await cachedStays(cfg,deps,{},loader);
 assert.equal(await cachedStays(cfg,deps,{diagnose:true},loader),2);
 assert.equal(await cachedStays(cfg,{}, {},loader),3);
 assert.equal(await cachedStays(cfg,deps,{},loader),1);
});
test('cache expires after thirty seconds',async()=>{
 const original=Date.now;let time=original(),calls=0;
 Date.now=()=>time;
 try{
  const deps={mewsTenantId:'cache-ttl'},loader=async()=>++calls;
  assert.equal(await cachedStays(cfg,deps,{},loader),1);
  time+=29999;assert.equal(await cachedStays(cfg,deps,{},loader),1);
  time+=1;assert.equal(await cachedStays(cfg,deps,{},loader),2);
 }finally{Date.now=original;}
});
