'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {effectiveIssues}=require('../functions/pms-mews-sync');
const {identity}=require('../functions/pms-mews-sync-plan');
const scope={tenantId:'hotel-a',enterpriseId:'ent',serviceId:'svc'};
const guestId=identity('hotel-a','ent','c1'),stayId=identity('hotel-a','ent','r1','c1');
const issue={code:'QR_IDENTITY_MISSING',reservationId:'r1',customerId:'c1'};
const other={code:'UNNAMED_GUESTS',reservationId:'r1',count:1};
const old={...scope,guestId,stayId,customerId:'c1',reservationId:'r1',provider:'mews',status:'in_house',surname:'Verified',birthDate:'1990-01-01'};
const incoming={customerId:'c1',surname:'',birthDate:''};
const check=(existing=[old],row=incoming,issues=[],stays=[{reservationId:'r1',guests:[row]}])=>effectiveIssues({stays,issues:[issue,other]},existing,scope,{issues});
test('valid current CRM identity resolves only matching QR warning',()=>{
 assert.deepEqual(check(),[other]);
 assert.deepEqual(check([{...old,surname:''}],{...incoming,surname:'Mews'}),[other]);
});
test('missing or invalid local fields keep QR warning',()=>{
 for(const patch of [{surname:''},{birthDate:''},{birthDate:'1990-02-30'},{birthDate:'2999-01-01'}])assert.deepEqual(check([{...old,...patch}]),[issue,other]);
});
test('different tenant, customer, reservation, scope or closed stay cannot resolve warning',()=>{
 for(const patch of [{tenantId:'hotel-b'},{enterpriseId:'other'},{serviceId:'other'},{customerId:'other'},{reservationId:'old'},{guestId:'other'},{stayId:'old'},{status:'checked_out'},{provider:'manual'}])assert.deepEqual(check([{...old,...patch}]),[issue,other]);
 assert.deepEqual(check([]),[issue,other]);
});
test('conflicting or duplicated incoming identity keeps QR warning',()=>{
 assert.deepEqual(check([old],incoming,[{code:'OTHER_ACTIVE_STAY',guestId}]),[issue,other]);
 assert.deepEqual(check([old],incoming,[{code:'CONFLICTING_RESERVATION_STATE',stayId}]),[issue,other]);
 assert.deepEqual(check([old],incoming,[],[{reservationId:'r1',guests:[incoming,incoming]}]),[issue,other]);
});
