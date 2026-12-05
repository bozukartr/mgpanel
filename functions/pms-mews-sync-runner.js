'use strict';
const {randomUUID}=require('node:crypto');
const {previewSync}=require('./pms-mews-sync');
const {applyAction}=require('./pms-mews-sync-write');
const LEASE_MS=180000;
const RUN_BUDGET_MS=120000;
async function runTenant(db,fieldValue,tenantId,deps){
  const ref=db.collection('pmsSyncLocks').doc(tenantId),owner=randomUUID();
  const acquired=await db.runTransaction(async tx=>{
    const old=(await tx.get(ref)).data();
    if(old?.expiresAtMs>Date.now())return false;
    tx.set(ref,{owner,expiresAtMs:Date.now()+LEASE_MS});
    return true;
  });
  if(!acquired)return {status:'BUSY'};
  const started=Date.now(),counts={};
  let status='OK';
  try{
    const cfg=(await db.collection('pmsConfig').doc(tenantId).get()).data();
    const tenant=(await db.collection('tenants').doc(tenantId).get()).data();
    if(!tenant||tenant.archived||tenant.suspended||!cfg||cfg.provider!=='mews'||!cfg.enabled||cfg.syncEnabled!==true){status='DISABLED';return {status};}
    const deadlineMs=Math.min(started+RUN_BUDGET_MS,deps.deadlineMs??Infinity);
    if(Date.now()>=deadlineMs)throw Error('Mews operation deadline exceeded');
    const plan=await previewSync(db,tenantId,cfg,{...deps,deadlineMs});
    if(Date.now()>=deadlineMs)throw Error('Mews operation deadline exceeded');
    counts.issues=plan.issues.length;
    if(counts.issues)status='PARTIAL';
    // Bounded writes; subsequent runs recompute from current PMS state.
    for(const action of plan.actions.slice(0,100)){
      if(Date.now()>=deadlineMs){status='PARTIAL';break;}
      const result=await applyAction(db,fieldValue,action,{...cfg,tenantId,leaseId:owner});
      counts[result]=(counts[result]||0)+1;
      if(!['CHECKED_IN','UPDATED','CHECKED_OUT'].includes(result))status='PARTIAL';
      if(['LEASE_LOST','CONFIG_CHANGED','TENANT_DISABLED'].includes(result))break;
    }
    if(plan.actions.length>100)status='PARTIAL';
    return {status,counts};
  }catch(_){
    status='FAILED';
    return {status,counts};
  }finally{
    await db.runTransaction(async tx=>{
      const current=(await tx.get(ref)).data();
      if(current?.owner!==owner)return;
      tx.delete(ref);
      tx.set(db.collection('pmsSyncStatus').doc(tenantId),{status,counts,finishedAt:fieldValue.serverTimestamp(),durationMs:Date.now()-started});
    });
  }
}
module.exports={runTenant,LEASE_MS,RUN_BUDGET_MS};
