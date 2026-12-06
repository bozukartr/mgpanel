'use strict';
// Apply actual demo-derived plan only to a fresh local emulator project.
// Never connect to production or emit guest details.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {applyAction}=require('../functions/pms-mews-sync-write');
const {planSync}=require('../functions/pms-mews-sync-plan');
async function verifyDemoImport({cfg,tenantId,snapshot,plan}){
 if(process.env.MEWS_EMULATOR_IMPORT!=='1'||!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST||''))throw Error('Local emulator import guard');
 if(cfg.baseUrl!=='https://api.mews-demo.com/api/connector/v1'||tenantId!=='demo-smoke-only')throw Error('Demo scope guard');
 const admin=require('firebase-admin');
 // Emulator instances can share state across project IDs. Isolate by tenant too.
 const keep=process.env.MEWS_KEEP_LOCAL_DEMO==='1';
 if(keep&&(process.env.FIRESTORE_EMULATOR_HOST!=='127.0.0.1:8080'||process.env.FIREBASE_AUTH_EMULATOR_HOST!=='127.0.0.1:9099'))throw Error('Local demo guard');
 tenantId=keep?'mews-demo-local':'demo-smoke-'+randomUUID().slice(0,12);
 plan=planSync({tenantId,enterpriseId:cfg.enterpriseId,serviceId:cfg.serviceId,stays:snapshot.stays});
 const projectId=keep?'demo-hotizy-local':'demo-mews-import-'+randomUUID().slice(0,8);
 const app=admin.initializeApp({projectId},projectId),db=app.firestore();
 const {FieldValue:fv}=require('firebase-admin/firestore');
 const leaseId=randomUUID(),scope={...cfg,tenantId,leaseId,provider:'mews',enabled:true,syncEnabled:true};
 let owned=false,success=false;
 try{
  if(keep){
   const existing=await Promise.all(['tenants','crmRooms','pmsConfig','pmsSyncLocks'].map(n=>db.collection(n).doc(tenantId).get()));
   const data=await Promise.all(['guestDirectory','stays','systemUsers'].map(n=>db.collection(n).where('tenantId','==',tenantId).limit(1).get()));
   assert.ok(existing.every(d=>!d.exists)&&data.every(d=>d.empty),'Local demo tenant already exists');
  }
  owned=true;
  await Promise.all([
   db.collection('tenants').doc(tenantId).set({name:keep?'MEWS DEMO HOTEL':'Isolated demo',pmsEnabled:keep,active:true}),
   db.collection('crmRooms').doc(tenantId).set({rooms:Object.values(cfg.roomMap)}),
   db.collection('pmsConfig').doc(tenantId).set({...scope,clientToken:'emulator-only-client',accessToken:'emulator-only-access'}),
   db.collection('pmsSyncLocks').doc(tenantId).set({owner:leaseId,expiresAtMs:Date.now()+180000})
  ]);
  scope.clientToken='emulator-only-client';scope.accessToken='emulator-only-access';
  const actions=plan.actions;
  assert.ok(actions.length>0&&actions.every(a=>a.type==='CHECK_IN'));
  for(const a of actions)assert.equal(await applyAction(db,fv,a,scope),'CHECKED_IN');
  const [guests,stays]=await Promise.all([db.collection('guestDirectory').where('tenantId','==',tenantId).get(),db.collection('stays').where('tenantId','==',tenantId).get()]);
  assert.equal(guests.size,actions.length);assert.equal(stays.size,actions.length);
  const guestMap=new Map(guests.docs.map(d=>[d.id,d.data()]));
  const existing=stays.docs.map(d=>{
   const s=d.data(),g=guestMap.get(s.guestId);
   assert.equal(g.activeStayId,d.id);assert.equal(g.room,s.room);assert.equal(g.status,'in_house');assert.equal(s.tenantId,tenantId);
   return {...s,stayId:d.id,name:s.guestName,surname:g.surname,birthDate:g.birthDate};
  });
  const again=planSync({tenantId,enterpriseId:cfg.enterpriseId,serviceId:cfg.serviceId,stays:snapshot.stays,existing});
  assert.equal(again.actions.length,0);
  const sample=actions[0];
  assert.equal(await applyAction(db,fv,sample,scope),'ALREADY_EXISTS');
  assert.equal((await db.collection('guestDirectory').where('tenantId','==',tenantId).get()).size,guests.size);
  assert.equal((await db.collection('stays').where('tenantId','==',tenantId).get()).size,stays.size);
  console.log(JSON.stringify({step:'isolated-import',guests:guests.size,stays:stays.size,repeatActions:again.actions.length,duplicateCheck:'PASS'}));
  if(keep){
   await db.collection('pmsConfig').doc(tenantId).update({enabled:false,syncEnabled:false});
   await db.collection('pmsSyncLocks').doc(tenantId).delete();
   console.log(JSON.stringify({step:'persistent-demo',tenantId,identityFieldsComplete:guests.docs.filter(d=>Boolean(d.data().surname&&d.data().birthDate)).length,syncEnabled:false}));
  }
  success=true;
 }finally{
  try{
   if(owned&&!(keep&&success)){
   for(const name of ['guestDirectory','stays']){
    const docs=await db.collection(name).where('tenantId','==',tenantId).get();
    for(const doc of docs.docs)await doc.ref.delete();
   }
   for(const name of ['tenants','crmRooms','pmsConfig','pmsSyncLocks'])await db.collection(name).doc(tenantId).delete();
   }
  }
  finally{await app.delete();}
 }
}
module.exports={verifyDemoImport};
