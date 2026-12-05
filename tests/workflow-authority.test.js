'use strict';
const { test, before, after } = require('node:test');
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, getDoc, writeBatch, runTransaction } = require('firebase/firestore');
const assert = require('node:assert/strict');
const { rulesEnv, staffCtx } = require('./helpers');
let env;
const base = {tenantId:'hotel-a',department:'Housekeeping',status:'Following',updates:[]};
before(async()=>{
  env=await rulesEnv('workflow-authority-test');
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async ctx=>{
    const db=ctx.firestore(), b=writeBatch(db);
    for(const [uid,department,role,tenantId,active] of [
      ['hk1','Kat Hizmetleri','staff','hotel-a',true],
      ['hk2','Housekeeping','staff','hotel-a',true],
      ['eng','Engineering','staff','hotel-a',true],
      ['manager','Engineering','manager','hotel-a',true],
      ['foreign','Housekeeping','admin','hotel-b',true],
      ['inactive','Housekeeping','staff','hotel-a',false]
    ]) b.set(doc(db,'systemUsers',uid),{username:uid,department,role,tenantId,active});
    for(const id of ['wrongdept','correct','wrongowner','owner','race','manager','foreign','inactive','spoof','reroute','notes','reopen','forgedowner','direct']) {
      b.set(doc(db,'guestLogs',id), {...base,...(['wrongowner','owner','forgedowner'].includes(id)?{status:'InProgress',acknowledgedBy:'hk1'}:{}),...(id==='reopen'?{status:'Solved',acknowledgedBy:'hk1',completedBy:'hk1'}:{})});
    }
    await b.commit();
  });
});
after(async()=>{if(env)await env.cleanup();});
const db = uid=>staffCtx(env,uid).firestore();
const ref=(uid,id)=>doc(db(uid),'guestLogs',id);
const take=uid=>({status:'InProgress',acknowledgedBy:uid});
test('wrong department cannot take',()=>assertFails(updateDoc(ref('eng','wrongdept'),take('eng'))));
test('Turkish and English department aliases match',()=>assertSucceeds(updateDoc(ref('hk1','correct'),take('hk1'))));
test('same department non-owner cannot complete',()=>assertFails(updateDoc(ref('hk2','wrongowner'),{status:'Solved',completedBy:'hk2'})));
test('owner can complete',()=>assertSucceeds(updateDoc(ref('hk1','owner'),{status:'Solved',completedBy:'hk1'})));
test('manager can intervene',()=>assertSucceeds(updateDoc(ref('manager','manager'),take('manager'))));
test('other tenant admin cannot intervene',()=>assertFails(updateDoc(ref('foreign','foreign'),take('foreign'))));
test('inactive staff cannot take',()=>assertFails(updateDoc(ref('inactive','inactive'),take('inactive'))));
test('cannot impersonate another owner',()=>assertFails(updateDoc(ref('hk2','spoof'),take('hk1'))));
test('cannot reroute to own department',()=>assertFails(updateDoc(ref('eng','reroute'),{department:'Engineering'})));
test('cross department notes remain editable',()=>assertSucceeds(updateDoc(ref('eng','notes'),{updates:[{text:'note'}]})));
test('owner identity cannot be replaced without transition',()=>assertFails(updateDoc(ref('hk2','forgedowner'),{acknowledgedBy:'hk2'})));
test('completed by caller can undo',()=>assertSucceeds(updateDoc(ref('hk1','reopen'),{status:'InProgress',completedBy:null,completedAt:null})));
test('authorized department can complete unowned pending record',()=>assertSucceeds(updateDoc(ref('hk2','direct'),{status:'Solved',completedBy:'hk2'})));
test('two workers racing for one record: exactly one wins',async()=>{
  const attempt=uid=>{const d=db(uid),r=doc(d,'guestLogs','race');return runTransaction(d,async tx=>{
    const snap=await tx.get(r);if(snap.data().status!=='Following')return false;
    tx.update(r,take(uid));return true;
  });};
  const users=['hk1','hk2'];
  const results=await Promise.allSettled(users.map(attempt));
  const winners=results.map((r,i)=>r.status==='fulfilled' && r.value===true ? users[i] : null).filter(Boolean);
  assert.equal(winners.length,1);
  for(const r of results) {
    if(r.status==='rejected') assert.equal(r.reason.code,'permission-denied');
    else assert.ok(typeof r.value==='boolean');
  }
  const data=(await getDoc(ref('hk1','race'))).data();
  assert.equal(data.status,'InProgress');
  assert.equal(data.acknowledgedBy,winners[0]);
});
