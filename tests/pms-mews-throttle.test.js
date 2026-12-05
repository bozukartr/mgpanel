'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const admin=require('firebase-admin');
const {createHash}=require('node:crypto');
const {createThrottleStore}=require('../functions/pms-mews-throttle');
const {createMewsClient}=require('../functions/pms-mews');
const projectId='demo-mews-throttle';
let a,b,db,first,second;
before(async()=>{
 if(!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Local Firestore emulator required');
 a=admin.initializeApp({projectId},projectId+'-a');
 b=admin.initializeApp({projectId},projectId+'-b');
 db=a.firestore();
 first=createThrottleStore(db);
 second=createThrottleStore(b.firestore());
 const response=await fetch('http://'+process.env.FIRESTORE_EMULATOR_HOST+'/emulator/v1/projects/'+projectId+'/databases/(default)/documents',{method:'DELETE'});
 assert.ok(response.ok);
});
after(async()=>{await Promise.all([a?.delete(),b?.delete()]);});
test('independent server clients preserve the longest cooldown under concurrent writes',async()=>{
 const key='a'.repeat(64),now=Date.now();
 assert.equal(await first.until(key),0);
 await Promise.all([first.block(key,now+60000),second.block(key,now+120000),first.block(key,now+30000)]);
 assert.equal(await second.until(key),now+120000);
 await second.block(key,now+1000);
 assert.equal(await first.until(key),now+120000);
 const data=(await db.collection('pmsMewsThrottle').doc(key).get()).data();
 assert.deepEqual(Object.keys(data).sort(),['expiresAt','untilMs']);
 assert.equal(data.expiresAt.toMillis(),data.untilMs);
});
test('shared cooldown isolates distinct hashes and rejects invalid keys',async()=>{
 assert.equal(await second.until('b'.repeat(64)),0);
 await assert.rejects(first.until('raw-secret'),/Invalid throttle key/);
 await assert.rejects(first.block('b'.repeat(64),Infinity),/Invalid cooldown/);
});
const cfg={baseUrl:'https://api.mews-demo.com/api/connector/v1',clientToken:'fixture-client',accessToken:'fixture-access'};
const key=token=>createHash('sha256').update(JSON.stringify([cfg.baseUrl,token])).digest('hex');
const make=(store,fetch,accessToken=cfg.accessToken)=>createMewsClient({...cfg,accessToken},{decrypt:x=>x,assertSafeUrl:async()=>{},throttleStore:store,fetch});
test('429 persists hashed cooldown through real Firestore adapter',async()=>{
 const c=make(first,async()=>new Response(null,{status:429,headers:{'Retry-After':'60'}}));
 const start=Date.now();
 await assert.rejects(c.request('configuration/get'),/HTTP 429/);
 assert.ok(await second.until(key(cfg.accessToken))>=start+60000);
});
test('preexisting remote cooldown blocks transport without local cache',async()=>{
 const token='remote-only-token';
 await first.block(key(token),Date.now()+60000);
 let calls=0;
 const c=make(second,async()=>{calls++;return new Response('{}');},token);
 await assert.rejects(c.request('configuration/get'),/HTTP 429/);
 assert.equal(calls,0);
 assert.deepEqual(await make(second,async()=>new Response('{}'),'unrelated-token').request('configuration/get'),{});
});
test('unavailable shared store fails closed before contacting Mews',async()=>{
 let calls=0;
 const c=make({until:async()=>{throw Error('db down');}},async()=>{calls++;return new Response('{}');},'unavailable-store');
 await assert.rejects(c.request('configuration/get'),/cooldown store unavailable/);
 assert.equal(calls,0);
});
