'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const src=fs.readFileSync(path.join(__dirname,'../js/modules/crm.js'),'utf8');
const html=fs.readFileSync(path.join(__dirname,'../crm.html'),'utf8');
const segment=(a,b)=>{const i=src.indexOf(a),j=src.indexOf(b,i+1);assert.ok(i>=0&&j>i);return src.slice(i,j);};
const guest={id:'mews_'+'a'.repeat(64),activeStayId:'mews_'+'b'.repeat(64),tenantId:'hotel-a',provider:'mews',status:'in_house',name:'Example',surname:'Known',birthDate:''};
function setup({admin=true,call=async()=>{}}={}){
 const elements=new Map(),calls=[],toasts=[];
 function byId(id){
  assert.ok(html.includes('id="'+id+'"'),'Missing markup '+id);
  if(!elements.has(id)){
   const el={value:'',disabled:false,checked:false,textContent:'',listeners:{},open:false,
    addEventListener(name,fn){this.listeners[name]=fn;},
    showModal(){this.open=true;},
    close(){this.open=false;this.listeners.close?.();},
    reset(){for(const key of ['mewsIdentitySurname','mewsIdentityBirth','mewsIdentityConfirmed']){byId(key).value='';byId(key).checked=false;}}
   };
   elements.set(id,el);
  }
  return elements.get(id);
 }
 const directory=[{...guest}];
 const firebase={app:()=>({functions:region=>({httpsCallable:name=>async payload=>{calls.push({region,name,payload});return call(payload);}})})};
 const build=new Function('byId','firebase','guestDirectory','canCompleteMewsIdentity','showToast','today','currentGuestId','TENANT_ID',
 segment('const missingMewsIdentity','const missingInfo')+
 segment('let identityTarget = null;','function previewInventory')+
 '\nreturn {openIdentityDialog,canCompleteIdentity};');
 const api=build(byId,firebase,directory,admin,(...args)=>toasts.push(args),()=> '2026-12-05',guest.id,'hotel-a');
 const submit=()=>byId('mewsIdentityForm').onsubmit({preventDefault(){}});
 return {api,byId,directory,calls,toasts,submit};
}
test('identity UI is restricted to admin and active same-hotel managed stay',()=>{
 const s=setup();
 assert.equal(s.api.canCompleteIdentity(guest),true);
 for(const patch of [{tenantId:'hotel-b'},{status:'checked_out'},{provider:'manual'},{activeStayId:''},{birthDate:'1990-01-01'}])
 assert.equal(s.api.canCompleteIdentity({...guest,...patch}),false);
 assert.equal(setup({admin:false}).api.canCompleteIdentity(guest),false);
});
test('identity dialog locks existing fields and sends missing fields only',async()=>{
 const s=setup();s.api.openIdentityDialog(guest);
 assert.equal(s.byId('mewsIdentitySurname').disabled,true);
 assert.equal(s.byId('mewsIdentityBirth').required,true);
 s.byId('mewsIdentityBirth').value='1990-01-01';s.byId('mewsIdentityConfirmed').checked=true;
 await s.submit();
 assert.deepEqual(s.calls,[{region:'us-central1',name:'pmsCompleteMewsIdentity',payload:{guestId:guest.id,stayId:guest.activeStayId,birthDate:'1990-01-01',confirmed:true}}]);
 assert.equal(s.byId('mewsIdentityDialog').open,false);
});
test('stale stay is not submitted to callable',async()=>{
 const s=setup();s.api.openIdentityDialog(guest);
 s.directory[0].activeStayId='mews_'+'c'.repeat(64);
 await s.submit();assert.equal(s.calls.length,0);
 assert.match(s.byId('mewsIdentityError').textContent,/Konaklama/);
});
test('double submit is blocked and failure preserves form for retry',async()=>{
 let reject;const s=setup({call:()=>new Promise((_,r)=>{reject=r;})});
 s.api.openIdentityDialog(guest);s.byId('mewsIdentityBirth').value='1990-01-01';s.byId('mewsIdentityConfirmed').checked=true;
 const first=s.submit();await s.submit();
 assert.equal(s.calls.length,1);assert.equal(s.byId('mewsIdentitySave').disabled,true);
 reject({code:'functions/permission-denied'});await first;
 assert.equal(s.byId('mewsIdentitySave').disabled,false);
 assert.equal(s.byId('mewsIdentityDialog').open,true);
 assert.equal(s.byId('mewsIdentityBirth').value,'1990-01-01');
 assert.match(s.byId('mewsIdentityError').textContent,/yönetici/);
});
