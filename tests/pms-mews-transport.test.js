'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createMewsClient}=require('../functions/pms-mews');
const cfg={baseUrl:'https://api.mews-demo.com/api/connector/v1',clientToken:'client-test',accessToken:'access-test'};
const json=x=>new Response(JSON.stringify(x),{headers:{'Content-Type':'application/json'}});
const client=(fetch,extra={})=>createMewsClient(cfg,{decrypt:x=>x,assertSafeUrl:async()=>{},fetch,...extra});
test('pagination completes with cursor before returning records',async()=>{
 const calls=[];
 const c=client(async(url,opts)=>{calls.push(JSON.parse(opts.body));return json(calls.length===1?{Reservations:[{Id:'1'}],Cursor:'next'}:{Reservations:[{Id:'2'}]});});
 assert.deepEqual(await c.all('reservations/getAll/2023-06-06','Reservations'),[{Id:'1'},{Id:'2'}]);
 assert.deepEqual(calls[1].Limitation,{Count:100,Cursor:'next'});
});
test('failed second page never returns first page as a complete snapshot',async()=>{
 let n=0;const c=client(async()=>++n===1?json({Reservations:[{Id:'1'}],Cursor:'next'}):new Response('private upstream body',{status:503}));
 await assert.rejects(c.all('reservations/getAll/2023-06-06','Reservations'),{message:'Mews HTTP 503'});
});
test('repeated cursor and pagination limit fail closed',async()=>{
 const c=client(async()=>json({Reservations:[],Cursor:'same'}));
 await assert.rejects(c.all('reservations/getAll/2023-06-06','Reservations'),/Invalid Mews cursor/);
 await assert.rejects(c.all('reservations/getAll/2023-06-06','Reservations',{},1),/pagination limit exceeded/);
});
test('malformed response is rejected without disclosing upstream data',async()=>{
 await assert.rejects(client(async()=>new Response('private garbage')).request('configuration/get'),{message:'Mews request failed'});
 await assert.rejects(client(async()=>json({Reservations:null})).all('reservations/getAll/2023-06-06','Reservations'),/Invalid Mews collection/);
});
test('timeout aborts in-flight request',async()=>{
 const c=client(async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('aborted','AbortError')),{once:true})),{timeoutMs:10});
 await assert.rejects(c.request('configuration/get'),{message:'Mews request timed out'});
});
test('oversized response rejected',async()=>{
 const c=client(async()=>new Response('x'.repeat(2*1024*1024+1)));
 await assert.rejects(c.request('configuration/get'),{message:'Mews response too large'});
});
test('unsupported hosts and write endpoints are rejected',async()=>{
 assert.throws(()=>createMewsClient({...cfg,baseUrl:'https://example.org'},{}),/Unsupported Mews base URL/);
 let calls=0;const c=client(async()=>{calls++;return json({});});
 await assert.rejects(c.request('reservations/add'),/Unsupported Mews endpoint/);
 assert.equal(calls,0);
});
test('credentials cannot be overridden by payload and redirects are not followed',async()=>{
 const c=client(async(url,opts)=>{
  const body=JSON.parse(opts.body);
  assert.equal(body.ClientToken,'client-test');assert.equal(body.AccessToken,'access-test');
  assert.equal(opts.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://example.org'}});
 });
 await assert.rejects(c.request('configuration/get',{ClientToken:'wrong',AccessToken:'wrong'}),{message:'Mews HTTP 302'});
});

test('429 cooldown applies across clients sharing a token, but not other tokens',async()=>{
 let calls=0;
 const make=token=>createMewsClient({...cfg,accessToken:token},{decrypt:x=>x,assertSafeUrl:async()=>{},fetch:async()=>{calls++;return calls===1?new Response(null,{status:429,headers:{'Retry-After':'60'}}):json({ok:true});}});
 await assert.rejects(make('rate-limit-shared').request('configuration/get'),/HTTP 429/);
 await assert.rejects(make('rate-limit-shared').request('services/getAll'),/HTTP 429/);
 assert.equal(calls,1);
 assert.deepEqual(await make('rate-limit-independent').request('configuration/get'),{ok:true});
 assert.equal(calls,2);
});
test('Retry-After seconds, HTTP date and missing header use expected cooldown',async t=>{
 t.mock.method(Date,'now',()=>clock);
 let clock=Date.parse('2026-12-05T00:00:00Z');
 const start=clock;
 for(const [label,header,delay] of [['seconds','5',5000],['date',new Date(start+12000).toUTCString(),12000],['missing',null,30000]]){
  clock=start;
  let calls=0;
  const c=createMewsClient({...cfg,accessToken:'rate-limit-'+label},{decrypt:x=>x,assertSafeUrl:async()=>{},fetch:async()=>++calls===1?new Response(null,{status:429,headers:header===null?{}:{'Retry-After':header}}):json({ok:true})});
  await assert.rejects(c.request('configuration/get'),/HTTP 429/);
  clock=start+delay-1;
  await assert.rejects(c.request('configuration/get'),/HTTP 429/);
  assert.equal(calls,1);
  clock=start+delay;
  assert.deepEqual(await c.request('configuration/get'),{ok:true});
  assert.equal(calls,2);
 }
});

test('expired operation deadline prevents any network request',async()=>{
 let calls=0;
 const c=client(async()=>{calls++;return json({});},{deadlineMs:Date.now()-1});
 await assert.rejects(c.request('configuration/get'),/operation deadline exceeded/);
 assert.equal(calls,0);
});
test('deadline exhausted during URL validation prevents HTTP request',async t=>{
 let now=Date.now(),calls=0;
 t.mock.method(Date,'now',()=>now);
 const c=client(async()=>{calls++;return json({});},{deadlineMs:now+100,assertSafeUrl:async()=>{now+=100;}});
 await assert.rejects(c.request('configuration/get'),/operation deadline exceeded/);
 assert.equal(calls,0);
});
test('operation deadline discards incomplete pagination snapshot',async t=>{
 let now=Date.now(),calls=0;
 t.mock.method(Date,'now',()=>now);
 const c=client(async()=>{calls++;now+=100;return json({Reservations:[{Id:'1'}],Cursor:'next'});},{deadlineMs:now+100});
 await assert.rejects(c.all('reservations/getAll/2023-06-06','Reservations'),/operation deadline exceeded/);
 assert.equal(calls,1);
});
