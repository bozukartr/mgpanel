'use strict';
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const admin=require('firebase-admin');
const {identity}=require('../functions/pms-mews-sync-plan');
const {applyAction}=require('../functions/pms-mews-sync-write');
const pid='demo-pms-sync-write';
let app,db;
const fv=admin.firestore.FieldValue;
const cfg={provider:'mews',enabled:true,syncEnabled:true,enterpriseId:'e',serviceId:'s',baseUrl:'https://api.mews-demo.com/api/connector/v1',clientToken:'a',accessToken:'b',timeZone:'Europe/Istanbul',roomMap:{r:'101',r2:'102'}};
const scope={...cfg,tenantId:'hotel-a',leaseId:'lease-a'};
function row(customerId='c1',reservationId='res1'){
 return {tenantId:scope.tenantId,enterpriseId:'e',serviceId:'s',provider:'mews',customerId,reservationId,guestId:identity('hotel-a','e',customerId),stayId:identity('hotel-a','e',reservationId,customerId),resourceId:'r',room:'101',name:'Guest '+customerId,surname:customerId,birthDate:'1990-01-01',checkIn:'2026-12-01',checkOut:'2026-12-09',status:'in_house'};
}
const guest=r=>db.collection('guestDirectory').doc(r.guestId);
const stay=r=>db.collection('stays').doc(r.stayId);
const apply=(type,r,sc=scope)=>applyAction(db,fv,{type,row:r},sc);
before(()=>{
 if(!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Local Firestore emulator required');
 app=admin.initializeApp({projectId:pid},pid);db=app.firestore();
});
after(async()=>{if(app)await app.delete();});
beforeEach(async()=>{
 const url='http://'+process.env.FIRESTORE_EMULATOR_HOST+'/emulator/v1/projects/'+pid+'/databases/(default)/documents';
 const response=await fetch(url,{method:'DELETE'});assert.ok(response.ok);
 await Promise.all([
 db.collection('pmsConfig').doc('hotel-a').set(cfg),
 db.collection('crmRooms').doc('hotel-a').set({rooms:['101','102']}),
 db.collection('tenants').doc('hotel-a').set({name:'Test'}),
 db.collection('pmsSyncLocks').doc('hotel-a').set({owner:'lease-a',expiresAtMs:Date.now()+60000})
 ]);
});
test('concurrent check-ins create exactly one guest and stay',async()=>{
 const r=row();const results=await Promise.all([apply('CHECK_IN',r),apply('CHECK_IN',r)]);
 assert.deepEqual(results.sort(),['ALREADY_EXISTS','CHECKED_IN']);
 assert.equal((await guest(r).get()).data().activeStayId,r.stayId);
 assert.equal((await db.collection('stays').get()).size,1);
});
test('two occupants are independent when one checks out',async()=>{
 const a=row(),b=row('c2','res2');
 await apply('CHECK_IN',a);await apply('CHECK_IN',b);
 assert.equal(await apply('CHECK_OUT',a),'CHECKED_OUT');
 assert.equal((await guest(a).get()).data().activeStayId,undefined);
 assert.equal((await guest(b).get()).data().activeStayId,b.stayId);
 assert.equal((await stay(b).get()).data().status,'in_house');
});
test('room change and extension preserve notes and stay identity',async()=>{
 const r=row();await apply('CHECK_IN',r);await guest(r).update({notes:'Keep'});
 assert.equal(await apply('UPDATE_STAY',{...r,room:'102',resourceId:'r2',checkOut:'2026-12-15'}),'UPDATED');
 const g=(await guest(r).get()).data();assert.equal(g.notes,'Keep');assert.equal(g.activeStayId,r.stayId);assert.equal(g.room,'102');assert.equal((await stay(r).get()).data().checkOut,'2026-12-15');
});
test('lost and expired leases prevent writes',async()=>{
 const r=row();assert.equal(await apply('CHECK_IN',r,{...scope,leaseId:'old'}),'LEASE_LOST');
 await db.collection('pmsSyncLocks').doc('hotel-a').update({expiresAtMs:Date.now()-1});
 assert.equal(await apply('CHECK_IN',r),'LEASE_LOST');assert.equal((await guest(r).get()).exists,false);
});
test('disabled or changed configuration prevents writes',async()=>{
 const r=row();await db.collection('pmsConfig').doc('hotel-a').update({syncEnabled:false});
 assert.equal(await apply('CHECK_IN',r),'CONFIG_CHANGED');assert.equal((await guest(r).get()).exists,false);
});
test('manual guest match blocks duplicate without changing manual guest',async()=>{
 const r=row();const manual=db.collection('guestDirectory').doc('manual');
 await manual.set({tenantId:'hotel-a',name:r.name,room:'101',status:'in_house'});
 assert.equal(await apply('CHECK_IN',r),'MANUAL_MATCH_REVIEW');assert.equal((await guest(r).get()).exists,false);assert.equal((await manual.get()).data().name,r.name);
});
test('old checkout cannot close a different active stay',async()=>{
 const a=row();await apply('CHECK_IN',a);await apply('CHECK_OUT',a);
 const b=row('c1','res2');assert.equal(await apply('CHECK_IN',b),'CHECKED_IN');
 assert.equal(await apply('CHECK_OUT',a),'STALE_CHECKOUT');assert.equal((await guest(b).get()).data().activeStayId,b.stayId);
});
test('cross-tenant action is rejected before database writes',async()=>{
 await assert.rejects(apply('CHECK_IN',{...row(),tenantId:'hotel-b'}),/scope/);
 assert.equal((await db.collection('guestDirectory').get()).size,0);
});

test('suspension during synchronization prevents subsequent writes',async()=>{
 const a=row(),b=row('c2','res2');
 assert.equal(await apply('CHECK_IN',a),'CHECKED_IN');
 await db.collection('tenants').doc('hotel-a').update({suspended:true});
 assert.equal(await apply('CHECK_IN',b),'TENANT_DISABLED');
 assert.equal(await apply('CHECK_OUT',a),'TENANT_DISABLED');
 assert.equal((await guest(b).get()).exists,false);
 assert.equal((await stay(a).get()).data().status,'in_house');
});
test('archived or deleted tenant cannot receive managed records',async()=>{
 const r=row(),ref=db.collection('tenants').doc('hotel-a');
 await ref.update({archived:true});
 assert.equal(await apply('CHECK_IN',r),'TENANT_DISABLED');
 await ref.delete();
 assert.equal(await apply('CHECK_IN',r),'TENANT_DISABLED');
 assert.equal((await guest(r).get()).exists,false);
});

const {runTenant}=require('../functions/pms-mews-sync-runner');
const response=data=>new Response(JSON.stringify(data));
const remote=fetch=>({fetch,decrypt:x=>x,assertSafeUrl:async()=>{}});
async function prepareRunner(){
 const r=row();
 assert.equal(await apply('CHECK_IN',r),'CHECKED_IN');
 await db.collection('pmsSyncLocks').doc('hotel-a').delete();
 return r;
}
test('API outage preserves existing CRM records and releases lock',async()=>{
 const r=await prepareRunner();
 const oldGuest=(await guest(r).get()).data(),oldStay=(await stay(r).get()).data();
 const result=await runTenant(db,fv,'hotel-a',remote(async()=>new Response('unavailable',{status:503})));
 assert.equal(result.status,'FAILED');
 assert.deepEqual((await guest(r).get()).data(),oldGuest);
 assert.deepEqual((await stay(r).get()).data(),oldStay);
 assert.equal((await db.collection('pmsSyncLocks').doc('hotel-a').get()).exists,false);
 assert.equal((await db.collection('pmsSyncStatus').doc('hotel-a').get()).data().status,'FAILED');
});
test('failed departure confirmation prevents even otherwise valid check-ins',async()=>{
 const r=await prepareRunner();
 const deps=remote(async(url,opts)=>{
  const body=JSON.parse(opts.body);
  if(url.endsWith('/configuration/get'))return response({Enterprise:{Id:'e',TimeZoneIdentifier:'Europe/Istanbul'}});
  if(url.endsWith('/reservations/getAll/2023-06-06')){
   if(body.ReservationIds)return new Response('unavailable',{status:503});
   return response({Reservations:[{Id:'res2',ServiceId:'s',State:'Started',AccountType:'Customer',AccountId:'c2',AssignedResourceId:'r2',StartUtc:'2026-12-01T10:00:00Z',EndUtc:'2026-12-09T10:00:00Z'}]});
  }
  if(url.endsWith('/resources/getAll'))return response({Resources:[{Id:'r2',IsActive:true}]});
  if(url.endsWith('/companionships/getAll'))return response({Companionships:[]});
  if(url.endsWith('/customers/getAll'))return response({Customers:[{Id:'c2',FirstName:'New',LastName:'Guest',BirthDate:'1990-01-01'}]});
  throw Error('Unexpected endpoint');
 });
 assert.equal((await runTenant(db,fv,'hotel-a',deps)).status,'FAILED');
 assert.equal((await db.collection('guestDirectory').get()).size,1);
 assert.equal((await stay(r).get()).data().status,'in_house');
 assert.equal((await db.collection('pmsSyncLocks').doc('hotel-a').get()).exists,false);
});
test('another runner cannot acquire a live tenant lease',async()=>{
 let calls=0;
 const result=await runTenant(db,fv,'hotel-a',remote(async()=>{calls++;throw Error('unexpected');}));
 assert.equal(result.status,'BUSY');assert.equal(calls,0);
 assert.equal((await db.collection('pmsSyncLocks').doc('hotel-a').get()).data().owner,'lease-a');
});
test('disabled tenant records DISABLED rather than OK',async()=>{
 await db.collection('pmsSyncLocks').doc('hotel-a').delete();
 await db.collection('tenants').doc('hotel-a').update({suspended:true});
 const result=await runTenant(db,fv,'hotel-a',remote(async()=>{throw Error('unexpected');}));
 assert.equal(result.status,'DISABLED');
 assert.equal((await db.collection('pmsSyncStatus').doc('hotel-a').get()).data().status,'DISABLED');
});

test('same stay update preserves identity omitted by PMS',async()=>{
 const r=row();await apply('CHECK_IN',r);
 await guest(r).update({surname:'Verified',birthDate:'1993-03-03'});
 assert.equal(await apply('UPDATE_STAY',{...r,surname:'',birthDate:'',checkOut:'2026-12-15'}),'UPDATED');
 const g=(await guest(r).get()).data();
 assert.equal(g.surname,'Verified');assert.equal(g.birthDate,'1993-03-03');
});
test('nonempty PMS identity supersedes existing identity',async()=>{
 const r=row();await apply('CHECK_IN',r);
 assert.equal(await apply('UPDATE_STAY',{...r,surname:'Corrected',birthDate:'1992-02-02'}),'UPDATED');
 const g=(await guest(r).get()).data();
 assert.equal(g.surname,'Corrected');assert.equal(g.birthDate,'1992-02-02');
});
test('new stay does not inherit missing identity from previous stay',async()=>{
 const r=row();await apply('CHECK_IN',r);await apply('CHECK_OUT',r);
 const next={...row('c1','res2'),surname:'',birthDate:''};
 assert.equal(await apply('CHECK_IN',next),'CHECKED_IN');
 const g=(await guest(next).get()).data();
 assert.equal(g.surname,'');assert.equal(g.birthDate,'');assert.equal(g.activeStayId,next.stayId);
});

test('expired overall scheduler deadline preserves CRM records and releases tenant lease',async()=>{
 const r=await prepareRunner();
 const oldGuest=(await guest(r).get()).data(),oldStay=(await stay(r).get()).data();
 let calls=0;
 const result=await runTenant(db,fv,'hotel-a',{...remote(async()=>{calls++;throw Error('unexpected API call');}),deadlineMs:Date.now()-1});
 assert.equal(result.status,'FAILED');assert.equal(calls,0);
 assert.deepEqual((await guest(r).get()).data(),oldGuest);
 assert.deepEqual((await stay(r).get()).data(),oldStay);
 assert.equal((await db.collection('pmsSyncLocks').doc('hotel-a').get()).exists,false);
 assert.equal((await db.collection('pmsSyncStatus').doc('hotel-a').get()).data().status,'FAILED');
});

test('QR identity revision stays stable on routine updates and rotates for changed identity and new stay',async()=>{
 const r=row();assert.equal(await apply('CHECK_IN',r),'CHECKED_IN');
 const revision=async()=>(await guest(r).get()).data().qrIdentityRevision;
 const first=await revision();assert.ok(first);
 assert.equal(await apply('UPDATE_STAY',{...r,checkOut:'2026-12-15'}),'UPDATED');
 assert.equal(await revision(),first);
 assert.equal(await apply('UPDATE_STAY',{...r,birthDate:'1992-02-02'}),'UPDATED');
 const second=await revision();assert.ok(second);assert.notEqual(second,first);
 assert.equal(await apply('CHECK_OUT',r),'CHECKED_OUT');
 assert.equal(await apply('CHECK_IN',row('c1','res2')),'CHECKED_IN');
 assert.notEqual(await revision(),second);
});
