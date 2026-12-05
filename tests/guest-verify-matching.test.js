'use strict';
// Evaluate the actual matching helpers and filter from the callable.
// Full birth date and unambiguous identity are mandatory.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'..','functions','index.js'),'utf8');
function segment(a,b){
 const start=src.indexOf(a),end=src.indexOf(b,start+1);
 assert.ok(start>=0&&end>start,'Missing source segment: '+a);
 return src.slice(start,end);
}
const normalization=segment('function _normTr(s) {','function _istanbulToday()');
const helpers=segment('function guestBirthDate(value) {','exports.verifyGuestIdentity =');
const occupancy=segment('function inHouse(guest) {','function matchesCurrentStay(');
const callable=segment('exports.verifyGuestIdentity =','function inHouse(guest) {');
const start=callable.indexOf('  const matches = [];');
const end=callable.indexOf('  const guest = matches[0];',start);
assert.ok(start>=0&&end>start);
const filter=callable.slice(start,end);
const run=new Function('docs','input','today',normalization+helpers+occupancy+`
 function _istanbulToday(){return today;}
 const tenant=input.tenant,surname=normalizedGuestName(input.surname),birthDate=guestBirthDate(input.birthDate);
 const snap={forEach:fn=>docs.forEach((d,i)=>fn({id:'g'+i,data:()=>d}))};
 `+filter+'\nreturn {ok:true,matches};');
const base={tenantId:'otel',name:'Test Göl',room:'1001',birthDate:'1990-02-03',status:'in_house',checkOut:'2026-08-20'};
const ask=(docs,input={})=>run(docs,{tenant:'otel',surname:'Göl',birthDate:'1990-02-03',...input},'2026-08-14');
test('valid full birth date and surname match',()=>assert.equal(ask([base]).ok,true));
test('legacy missing status remains eligible',()=>assert.equal(ask([{...base,status:undefined}]).ok,true));
test('checked out and expired stays are rejected',()=>{
 for(const g of [{...base,status:'checked_out'},{...base,checkOut:'2026-08-01'}])assert.equal(ask([g]).reason,'no_match');
});
test('tenant normalization never permits another tenant',()=>{
 assert.equal(ask([{...base,tenantId:'Otel'}]).ok,true);
 assert.equal(ask([{...base,tenantId:'other'}]).reason,'no_match');
});
test('legacy non-ISO departure does not silently exclude guest',()=>assert.equal(ask([{...base,checkOut:'20/08/2026'}]).ok,true));
test('duplicate matching identities are ambiguous even in same room',()=>assert.equal(ask([base,{...base}]).reason,'ambiguous'));
test('different day in same year does not match',()=>assert.equal(ask([base],{birthDate:'1990-02-04'}).reason,'no_match'));
test('birth year alone cannot authenticate',()=>assert.equal(ask([{...base,birthDate:undefined,birthYear:1990}]).reason,'no_match'));
test('Mews requires explicit surname',()=>{
 assert.equal(ask([{...base,provider:'mews'}]).reason,'no_match');
 assert.equal(ask([{...base,provider:'mews',surname:'Göl'}]).ok,true);
});
test('recorded surname takes precedence over full name suffix',()=>assert.equal(ask([{...base,surname:'Other'}]).reason,'no_match'));
test('Turkish surname case is normalized',()=>assert.equal(ask([base],{surname:'GÖL'}).ok,true));
test('invalid date cannot be stored as a valid matching credential',()=>assert.equal(ask([{...base,birthDate:'1990-02-30'}]).reason,'no_match'));
