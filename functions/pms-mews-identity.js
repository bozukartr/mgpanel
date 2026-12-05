'use strict';
const {randomUUID}=require('node:crypto');
const {identity}=require('./pms-mews-sync-plan');
function fail(code){const e=new Error(code);e.code=code;throw e;}
async function completeIdentity(db,fv,uid,input){
 const {guestId,stayId,surname,birthDate,confirmed}=input||{};
 if(!uid||typeof uid!=='string'||uid.includes('/'))fail('permission-denied');
 if(!/^mews_[a-f0-9]{64}$/.test(guestId||'')||!/^mews_[a-f0-9]{64}$/.test(stayId||'')||confirmed!==true)fail('invalid-argument');
 if(surname!==undefined&&(typeof surname!=='string'||surname.trim().length>60||!/\p{L}/u.test(surname)||/[\u0000-\u001f\u007f]/.test(surname)))fail('invalid-argument');
 if(birthDate!==undefined){
  if(typeof birthDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)||birthDate<'1900-01-01'||birthDate>new Date().toISOString().slice(0,10))fail('invalid-argument');
  const date=new Date(birthDate+'T00:00:00Z');
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==birthDate)fail('invalid-argument');
 }
 if(surname===undefined&&birthDate===undefined)fail('invalid-argument');
 const ref=db.collection('guestDirectory').doc(guestId);
 const audit=db.collection('pmsIdentityAudit').doc();
 return db.runTransaction(async tx=>{
  const actor=(await tx.get(db.collection('systemUsers').doc(uid))).data();
  if(!actor?.tenantId||actor.role!=='admin'||actor.disabled===true||actor.active===false)fail('permission-denied');
  const [gs,ss,ts]=await Promise.all([tx.get(ref),tx.get(db.collection('stays').doc(stayId)),tx.get(db.collection('tenants').doc(actor.tenantId))]);
  const g=gs.data(),s=ss.data(),t=ts.data();
  if(!g||g.tenantId!==actor.tenantId)fail('permission-denied');
  if(!t||t.archived||t.suspended||!s||g.provider!=='mews'||s.provider!=='mews'||g.status!=='in_house'||s.status!=='in_house'||g.activeStayId!==stayId||s.guestId!==guestId||!['tenantId','enterpriseId','serviceId','customerId','reservationId'].every(k=>g[k]&&g[k]===s[k])||guestId!==identity(g.tenantId,g.enterpriseId,g.customerId)||stayId!==identity(g.tenantId,g.enterpriseId,g.reservationId,g.customerId))fail('failed-precondition');
  const patch={};
  for(const [key,value] of Object.entries({surname:surname?.trim(),birthDate})){
   if(value===undefined)continue;
   if(g[key]&&g[key]!==value)fail('failed-precondition');
   if(!g[key])patch[key]=value;
  }
  const fields=Object.keys(patch);
  if(!fields.length)return {ok:true,changed:[]};
  tx.update(ref,{...patch,qrIdentityRevision:randomUUID(),lastUpdated:new Date().toISOString()});
  tx.create(audit,{tenantId:g.tenantId,guestId,stayId,actorUid:uid,fields,createdAt:fv.serverTimestamp(),action:'COMPLETE_MISSING_IDENTITY'});
  return {ok:true,changed:fields};
 });
}
module.exports={completeIdentity};
