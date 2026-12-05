'use strict';
const {test,before,after,beforeEach}=require('node:test');
const assert=require('node:assert/strict');
const admin=require('firebase-admin');
const {identity}=require('../functions/pms-mews-sync-plan');
const {completeIdentity}=require('../functions/pms-mews-identity');
const pid='demo-mews-identity';
let app,db;
const fv=admin.firestore.FieldValue;
const meta={tenantId:'hotel-a',provider:'mews',enterpriseId:'ent',serviceId:'svc',customerId:'c1',reservationId:'r1',status:'in_house'};
const guestId=identity('hotel-a','ent','c1'),stayId=identity('hotel-a','ent','r1','c1');
const input={guestId,stayId,surname:'Verified',birthDate:'1990-01-01',confirmed:true};
const run=(uid='admin-a',data=input)=>completeIdentity(db,fv,uid,data);
const guest=()=>db.collection('guestDirectory').doc(guestId);
const audit=()=>db.collection('pmsIdentityAudit').get();
before(()=>{
 if(!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Local Firestore emulator required');
 app=admin.initializeApp({projectId:pid},pid);db=app.firestore();
});
after(async()=>{if(app)await app.delete();});
beforeEach(async()=>{
 const r=await fetch('http://'+process.env.FIRESTORE_EMULATOR_HOST+'/emulator/v1/projects/'+pid+'/databases/(default)/documents',{method:'DELETE'});
 assert.ok(r.ok);
 await Promise.all([
 db.collection('tenants').doc('hotel-a').set({name:'A'}),
 db.collection('tenants').doc('hotel-b').set({name:'B'}),
 db.collection('systemUsers').doc('admin-a').set({tenantId:'hotel-a',role:'admin'}),
 db.collection('systemUsers').doc('admin-b').set({tenantId:'hotel-b',role:'admin'}),
 db.collection('systemUsers').doc('staff-a').set({tenantId:'hotel-a',role:'staff'}),
 guest().set({...meta,activeStayId:stayId,surname:'',birthDate:''}),
 db.collection('stays').doc(stayId).set({...meta,guestId})
 ]);
});
test('admin completes only missing fields and creates minimal audit',async()=>{
 assert.deepEqual(await run(),{ok:true,changed:['surname','birthDate']});
 const g=(await guest().get()).data();assert.equal(g.surname,input.surname);assert.equal(g.birthDate,input.birthDate);
 const a=await audit();assert.equal(a.size,1);
 const record=a.docs[0].data();assert.equal(record.actorUid,'admin-a');assert.equal(record.guestId,guestId);assert.equal(record.stayId,stayId);
 assert.deepEqual(record.fields,['surname','birthDate']);assert.equal(record.surname,undefined);assert.equal(record.birthDate,undefined);
 assert.deepEqual(await run(),{ok:true,changed:[]});assert.equal((await audit()).size,1);
});
test('staff, another hotel admin, unknown and disabled users denied',async()=>{
 for(const uid of ['staff-a','admin-b','unknown'])await assert.rejects(run(uid),{code:'permission-denied'});
 await db.collection('systemUsers').doc('admin-a').update({disabled:true});
 await assert.rejects(run(),{code:'permission-denied'});
 assert.equal((await audit()).size,0);assert.equal((await guest().get()).data().surname,'');
});
test('invalid date, unconfirmed input and invalid surname rejected',async()=>{
 for(const patch of [{birthDate:'1990-02-30'},{birthDate:'2999-01-01'},{confirmed:false},{surname:'123'},{surname:'A\nB'}]){
 await assert.rejects(run('admin-a',{...input,...patch}),{code:'invalid-argument'});
 }
 assert.equal((await audit()).size,0);
});
test('checkout, stale stay and suspended hotel prevent completion',async()=>{
 await guest().update({status:'checked_out'});
 await assert.rejects(run(),{code:'failed-precondition'});
 await guest().update({status:'in_house',activeStayId:identity('hotel-a','ent','old','c1')});
 await assert.rejects(run(),{code:'failed-precondition'});
 await guest().update({activeStayId:stayId});
 await db.collection('tenants').doc('hotel-a').update({suspended:true});
 await assert.rejects(run(),{code:'failed-precondition'});
 assert.equal((await audit()).size,0);
});
test('existing nonempty identity cannot be overwritten even by admin',async()=>{
 await guest().update({surname:'Existing'});
 await assert.rejects(run(),{code:'failed-precondition'});
 const g=(await guest().get()).data();assert.equal(g.surname,'Existing');assert.equal(g.birthDate,'');
 assert.equal((await audit()).size,0);
});
test('concurrent conflicting completions permit exactly one atomic write',async()=>{
 const results=await Promise.allSettled([run(),run('admin-a',{...input,surname:'Other'})]);
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='failed-precondition').length,1);
 assert.equal((await audit()).size,1);
 assert.ok(['Verified','Other'].includes((await guest().get()).data().surname));
});

// Run the actual QR callable against the same emulator used by identity completion.
// Only the Firebase callable wrapper and rate-limit I/O are substituted.
test('completed Mews identity authenticates through real QR callable and persists scoped session',async()=>{
 const fs=require('node:fs'),path=require('node:path');
 const src=fs.readFileSync(path.join(__dirname,'../functions/index.js'),'utf8');
 const segment=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);assert.ok(i>=0&&j>i);return src.slice(i,j);};
 const exported={};
 const build=new Function('exports','onCall','REGION','db','admin','FieldValue','Timestamp','FieldPath','checkGuestLookupRateLimit','clearGuestLookupTarget',
 segment('function _normTr(s) {','function _istanbulToday()')+
 'function _istanbulToday(){return new Date().toISOString().slice(0,10);}\n'+
 segment('function guestBirthDate(value) {','exports.verifyGuestIdentity =')+
 segment('exports.verifyGuestIdentity =','function inHouse(guest) {')+
 segment('function inHouse(guest) {','function matchesCurrentStay('));
 build(exported,(_,handler)=>handler,'us-central1',db,admin,admin.firestore.FieldValue,admin.firestore.Timestamp,admin.firestore.FieldPath,async()=>true,async()=>{});
 const ask=(birthDate=input.birthDate,surname=input.surname)=>exported.verifyGuestIdentity({auth:{uid:'qr-user',token:{tenantId:'hotel-a'}},data:{birthDate,surname}});
 const checkout=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
 await guest().update({name:'Example Verified',room:'101',checkOut:checkout});
 const sessionRef=db.collection('verifiedGuestSessions').doc('qr-user');
 assert.equal((await ask()).reason,'no_match');
 assert.equal((await sessionRef.get()).exists,false);
 await run();
 assert.equal((await ask('1990-01-02')).reason,'no_match');
 assert.equal((await ask(input.birthDate,'Wrong')).reason,'no_match');
 const result=await ask();
 assert.equal(result.ok,true);assert.equal(result.stayId,stayId);assert.equal(result.guestId,guestId);assert.equal(result.room,'101');
 const session=(await sessionRef.get()).data();
 assert.equal(session.tenantId,'hotel-a');assert.equal(session.stayId,stayId);assert.equal(session.guestId,guestId);
 assert.equal(session.verifiedBy,'birthDate');assert.ok(session.expiresAt.toMillis()>Date.now());
 await guest().update({status:'checked_out'});
 assert.equal((await ask()).reason,'no_match');
});
