'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mapStays,normalizeBirthDate}=require('../functions/pms-mews-mapping');

function fixture(){
  return {
    serviceId:'hotel',timeZone:'Europe/Istanbul',
    roomMap:new Map([['a','101'],['b','201']]),
    resources:[{Id:'a',Name:'101',IsActive:true},{Id:'b',Name:'101',IsActive:true}],
    reservations:[{Id:'stay',ServiceId:'hotel',State:'Started',AccountType:'Customer',AccountId:'one',AssignedResourceId:'b',StartUtc:'2026-12-04T22:30:00Z',EndUtc:'2026-12-07T10:00:00Z',PersonCounts:[{Count:2}]}],
    companionships:[{ReservationId:'stay',CustomerId:'one'},{ReservationId:'stay',CustomerId:'two'},{ReservationId:'stay',CustomerId:'two'},{ReservationId:'other',CustomerId:'three'}],
    customers:[{Id:'one',FirstName:'Ada',LastName:'A',BirthDate:'1990-03-01'},{Id:'two',FirstName:'Deniz',LastName:'B',BirthDate:'1991-04-02'},{Id:'three',FirstName:'Ece',LastName:'C',BirthDate:'1992-05-03'}]
  };
}
test('deduplicates owner and companions; joins by resource and reservation IDs',()=>{
  const f=fixture();f.reservations.push({...f.reservations[0]});
  const r=mapStays(f);
  assert.equal(r.stays.length,1);
  assert.equal(r.stays[0].room,'201');
  assert.equal(r.stays[0].checkIn,'2026-12-05');
  assert.deepEqual(r.stays[0].guests.map(g=>g.customerId).sort(),['one','two']);
  assert.deepEqual(r.issues,[]);
});
test('ignores other service and non-started reservations',()=>{
  const f=fixture();
  f.reservations.push({...f.reservations[0],Id:'other',ServiceId:'other'},{...f.reservations[0],Id:'closed',State:'Processed'});
  assert.equal(mapStays(f).stays.length,1);
});
test('does not fabricate missing profiles',()=>{
  const f=fixture();f.customers=f.customers.slice(0,1);
  const r=mapStays(f);
  assert.equal(r.stays[0].guests.length,1);
  assert.deepEqual(r.issues.map(i=>i.code),['MISSING_PROFILE','UNNAMED_GUESTS']);
});
test('unmapped resource is excluded',()=>{
  const f=fixture();f.roomMap.delete('b');
  const r=mapStays(f);
  assert.equal(r.stays.length,0);
  assert.equal(r.issues[0].code,'UNMAPPED_ROOM');
});
test('company owner is not treated as a customer',()=>{
  const f=fixture();f.reservations[0].AccountType='Company';
  f.companionships=f.companionships.filter(c=>c.CustomerId!=='one');
  assert.deepEqual(mapStays(f).stays[0].guests.map(g=>g.customerId),['two']);
});

test('missing or invalid birth date never becomes a guessed QR credential',()=>{
  const f=fixture(); f.customers[0].BirthDate='1990-02-30';
  const result=mapStays(f);
  assert.equal(result.stays[0].guests.find(g=>g.customerId==='one').birthDate,'');
  assert.ok(result.issues.some(i=>i.code==='QR_IDENTITY_MISSING'&&i.customerId==='one'));
  assert.equal(normalizeBirthDate('2000-02-29T00:00:00Z'),'2000-02-29');
  assert.equal(normalizeBirthDate('2999-01-01'),'');
});
