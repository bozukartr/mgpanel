'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {planSync,identity}=require('../functions/pms-mews-sync-plan');
const scope={tenantId:'hotel-a',enterpriseId:'ent-a',serviceId:'svc-a'};
const stay={serviceId:'svc-a',reservationId:'r1',resourceId:'room-a',room:'101',checkIn:'2026-12-01',checkOut:'2026-12-09',guests:[{customerId:'c1',name:'Ada A',surname:'A',birthDate:'1990-01-01'},{customerId:'c2',name:'Deniz B',surname:'B',birthDate:'1991-02-02'}]};
const plan=(stays,existing=[],confirmedDepartures=[])=>planSync({...scope,stays,existing,confirmedDepartures});
const rows=()=>plan([stay]).actions.map(a=>a.row);
test('two guests in one room receive independent stable identities',()=>{
 const a=rows();assert.equal(a.length,2);assert.notEqual(a[0].guestId,a[1].guestId);assert.notEqual(a[0].stayId,a[1].stayId);assert.deepEqual(a,rows());
});
test('repeated synchronization is idempotent',()=>assert.deepEqual(plan([stay],rows()).actions,[]));
test('missing active reservation is not checkout',()=>assert.deepEqual(plan([],rows()).actions,[]));
test('explicit processed reservation closes its occupants only',()=>{
 const a=plan([],rows(),[{enterpriseId:'ent-a',serviceId:'svc-a',reservationId:'r1',state:'Processed'}]);assert.equal(a.actions.length,2);assert.ok(a.actions.every(x=>x.type==='CHECK_OUT'));
});
test('wrong service or enterprise departure is ignored',()=>{
 for(const d of [{enterpriseId:'other',serviceId:'svc-a'},{enterpriseId:'ent-a',serviceId:'other'}])assert.deepEqual(plan([],rows(),[{...d,reservationId:'r1',state:'Processed'}]).actions,[]);
});
test('room change and extension preserve stay identity',()=>{
 const a=plan([{...stay,room:'102',resourceId:'room-b',checkOut:'2026-12-10'}],rows());assert.equal(a.actions.length,2);assert.ok(a.actions.every(x=>x.type==='UPDATE_STAY'&&x.changed.includes('room')&&x.changed.includes('checkOut')));assert.equal(a.actions[0].row.stayId,rows()[0].stayId);
});
test('another active stay blocks new check-in',()=>{
 const a=plan([{...stay,reservationId:'r2'}],rows());assert.equal(a.actions.length,0);assert.ok(a.issues.every(i=>i.code==='OTHER_ACTIVE_STAY'));
});
test('tenant identity isolation',()=>{
 assert.notEqual(identity('hotel-a','ent-a','c1'),identity('hotel-b','ent-a','c1'));
 const a=plan([stay],rows().map(r=>({...r,tenantId:'hotel-b'})));assert.equal(a.actions.length,2);assert.ok(a.actions.every(x=>x.type==='CHECK_IN'));
});
test('processed and started simultaneously does not write',()=>{
 const a=plan([stay],rows(),[{enterpriseId:'ent-a',serviceId:'svc-a',reservationId:'r1',state:'Processed'}]);assert.equal(a.actions.length,0);assert.ok(a.issues.every(i=>i.code==='CONFLICTING_RESERVATION_STATE'));
});

test('missing upstream identity does not plan erasure of current stay fields',()=>{
 const missing={...stay,guests:stay.guests.map(g=>({...g,surname:'',birthDate:''}))};
 assert.deepEqual(plan([missing],rows()).actions,[]);
 const changed=plan([{...missing,checkOut:'2026-12-10'}],rows()).actions;
 assert.equal(changed.length,2);
 assert.ok(changed.every(a=>a.changed.length===1&&a.changed[0]==='checkOut'&&a.row.birthDate===''));
});
test('nonempty upstream identity still plans a correction',()=>{
 const updated={...stay,guests:stay.guests.map(g=>({...g,birthDate:'1992-03-03'}))};
 assert.ok(plan([updated],rows()).actions.every(a=>a.changed.includes('birthDate')));
});
