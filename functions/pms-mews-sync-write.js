'use strict';
const {randomUUID}=require('node:crypto');
const {identity}=require('./pms-mews-sync-plan');
function sameScope(data,row){
  return data && ['tenantId','enterpriseId','serviceId','provider','customerId'].every(k=>data[k]===row[k]);
}
async function applyAction(db,fieldValue,action,scope){
  const {type,row}=action;
  if(!row||row.provider!=='mews'||!['CHECK_IN','UPDATE_STAY','CHECK_OUT'].includes(type)||
    !['tenantId','enterpriseId','serviceId'].every(k=>row[k]&&row[k]===scope[k])||
    !row.customerId||!row.reservationId||
    row.guestId!==identity(row.tenantId,row.enterpriseId,row.customerId)||
    row.stayId!==identity(row.tenantId,row.enterpriseId,row.reservationId,row.customerId)) throw new Error('Invalid Mews action scope');
  const guestRef=db.collection('guestDirectory').doc(row.guestId);
  const stayRef=db.collection('stays').doc(row.stayId);
  const configRef=db.collection('pmsConfig').doc(row.tenantId);
  const inventoryRef=db.collection('crmRooms').doc(row.tenantId);
  return db.runTransaction(async tx=>{
    const [gs,ss,cs,is,ls,ts]=await Promise.all([tx.get(guestRef),tx.get(stayRef),tx.get(configRef),tx.get(inventoryRef),tx.get(db.collection('pmsSyncLocks').doc(row.tenantId)),tx.get(db.collection('tenants').doc(row.tenantId))]);
    const tenant=ts.data();
    if(!tenant||tenant.archived||tenant.suspended)return 'TENANT_DISABLED';
    const lease=ls.data();
    if(!scope.leaseId||lease?.owner!==scope.leaseId||lease.expiresAtMs<=Date.now())return 'LEASE_LOST';
    const g=gs.data(),s=ss.data(),cfg=cs.data();
    if(!cfg||cfg.provider!=='mews'||cfg.enabled!==true||cfg.syncEnabled!==true||
      cfg.enterpriseId!==scope.enterpriseId||cfg.serviceId!==scope.serviceId||
      cfg.baseUrl!==scope.baseUrl||cfg.clientToken!==scope.clientToken||cfg.accessToken!==scope.accessToken||
      cfg.timeZone!==scope.timeZone||JSON.stringify(Object.entries(cfg.roomMap||{}).sort())!==JSON.stringify(Object.entries(scope.roomMap||{}).sort())) return 'CONFIG_CHANGED';
    if(gs.exists&&!sameScope(g,row))return 'GUEST_ID_CONFLICT';
    if(ss.exists&&(!sameScope(s,row)||s.reservationId!==row.reservationId||s.guestId!==row.guestId))return 'STAY_ID_CONFLICT';
    if(type==='CHECK_OUT'){
      if(!g||!s)return 'MISSING_RECORD';
      if(g.activeStayId!==row.stayId||g.status!=='in_house'||s.status!=='in_house')return 'STALE_CHECKOUT';
      tx.update(stayRef,{status:'checked_out',checkedOutAt:fieldValue.serverTimestamp(),checkedOutBy:'mews'});
      tx.update(guestRef,{status:'checked_out',activeStayId:fieldValue.delete(),lastUpdated:new Date().toISOString()});
      return 'CHECKED_OUT';
    }
    const inventory=is.data()?.rooms;
    if(!Array.isArray(inventory)||!inventory.includes(row.room)||cfg.roomMap?.[row.resourceId]!==row.room)return 'UNMAPPED_ROOM';
    if(!row.name||!row.checkIn||!row.checkOut)return 'INVALID_GUEST';
    if(g?.activeStayId&&g.activeStayId!==row.stayId)return 'OTHER_ACTIVE_STAY';
    if(s&&s.status!=='in_house')return 'REOPEN_REVIEW';
    if(type==='UPDATE_STAY'&&(!g||!s||g.activeStayId!==row.stayId||g.status!=='in_house'))return 'STALE_UPDATE';
    if(type==='CHECK_IN'&&(s||g?.activeStayId))return 'ALREADY_EXISTS';
    if(type==='CHECK_IN'&&g&&g.status==='in_house')return 'GUEST_STATE_CONFLICT';
    // Manual records are not automatically linked or replaced. Refuse to
    // create another active record if the same name already exists in room.
    if(type==='CHECK_IN'){
      const q=db.collection('guestDirectory').where('tenantId','==',row.tenantId).where('room','==',row.room);
      const occupants=await tx.get(q);
      const key=row.name.trim().toLocaleLowerCase('tr-TR');
      if(occupants.docs.some(d=>d.id!==row.guestId&&d.data().status==='in_house'&&String(d.data().name||'').trim().toLocaleLowerCase('tr-TR')===key&&d.data().provider!=='mews'))return 'MANUAL_MATCH_REVIEW';
    }
    const meta={provider:'mews',tenantId:row.tenantId,enterpriseId:row.enterpriseId,serviceId:row.serviceId,customerId:row.customerId};
    const details={room:row.room,checkIn:row.checkIn,checkOut:row.checkOut,status:'in_house',resourceId:row.resourceId,reservationId:row.reservationId};
    const guest={...meta,...details,name:row.name,surname:row.surname||(g?.activeStayId===row.stayId?g.surname:'')||'',birthDate:row.birthDate||(g?.activeStayId===row.stayId?g.birthDate:'')||'',nameKey:row.name.trim().toLocaleLowerCase('tr-TR'),activeStayId:row.stayId,lastUpdated:new Date().toISOString()};
    // Rotate only for new stays or actual identity changes, not routine refreshes.
    if(type==='CHECK_IN'||['name','surname','birthDate'].some(k=>g?.[k]!==guest[k]))guest.qrIdentityRevision=randomUUID();
    const stay={...meta,...details,guestId:row.guestId,guestName:row.name};
    if(!ss.exists)stay.createdAt=fieldValue.serverTimestamp();
    tx.set(guestRef,guest,{merge:true});
    tx.set(stayRef,stay,{merge:true});
    return type==='CHECK_IN'?'CHECKED_IN':'UPDATED';
  });
}
module.exports={applyAction};
