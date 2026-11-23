'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {desk, allowed, nightsBetween} = require('../functions/hotizy-pms');

test('Hotel and named staff must both have access', () => {
  const hotel = {hotizyPms: {enabled:true, users:['one']}};
  const staff = {tenantId:'lale'};
  assert.equal(allowed(hotel,staff,'one','lale'),true);
  for (const [h,s,uid,tid] of [
    [hotel,staff,'two','lale'], [hotel,staff,'one','other'], [{},staff,'one','lale'],
    [{...hotel,suspended:true},staff,'one','lale'], [hotel,{...staff,mustChangePassword:true},'one','lale'],
    [{hotizyPms:{enabled:false,users:['one']}},staff,'one','lale'], [hotel,null,'one','lale']
  ]) assert.equal(allowed(h,s,uid,tid),false);
});
test('Nights exclude departure and reject invalid dates', () => {
  assert.deepEqual(nightsBetween('2028-02-28','2028-03-01'),['2028-02-28','2028-02-29']);
  for (const [a,b] of [['2026-02-30','2026-03-04'],['2026-04-01','2026-04-01'],['2026-04-01','2026-05-03']])
    assert.deepEqual(nightsBetween(a,b),[]);
});
test('Last room, identical retries, adjacent stays and live revocation', async () => {
  const config = {enabled:true,users:['uid'],types:[{id:'classic',capacity:1,rate:2500}]};
  const records = new Map([['tenants/lale',{hotizyPms:config}],['systemUsers/uid',{tenantId:'lale'}]]);
  const snap = ref => ({exists:records.has(ref),data:()=>records.get(ref)});
  const tx = {get:async ref=>snap(ref),getAll:async(...refs)=>refs.map(snap),
    set:(ref,v)=>records.set(ref,{...v,sold:(records.get(ref)?.sold || 0)+v.sold}),
    create:(ref,v)=>{assert.ok(!records.has(ref));records.set(ref,v);}};
  const db = {collection:name=>({doc:id=>name+'/'+id}),runTransaction:cb=>cb(tx)};
  class DomainError extends Error {constructor(code,message){super(message);this.code=code;}}
  const send = booking => desk(db,{auth:{uid:'uid'},data:{tenantId:'lale',action:'book',booking}},DomainError,{increment:n=>n});
  const booking = {id:randomUUID(),name:'Örnek Misafir',start:'2099-01-01',end:'2099-01-03',rate:2500,type:'classic'};
  assert.equal((await send(booking)).booking.total,5000);
  assert.equal((await send(booking)).booking.total,5000);
  await assert.rejects(send({...booking,id:randomUUID()}), {code:'failed-precondition'});
  await assert.rejects(send({...booking,name:'Değişik Ad'}), {code:'already-exists'});
  await assert.rejects(send({...booking,id:randomUUID(),rate:5}), {code:'failed-precondition'});
  await send({...booking,id:randomUUID(),start:'2099-01-03',end:'2099-01-04'});
  config.enabled=false;
  await assert.rejects(send(booking), {code:'permission-denied'});
});
