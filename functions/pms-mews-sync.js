'use strict';
const {createMewsClient}=require('./pms-mews');
const {loadStays}=require('./pms-mews-lookup');
const {planSync,identity}=require('./pms-mews-sync-plan');
const {normalizeBirthDate}=require('./pms-mews-mapping');

async function confirmedDepartures(cfg,deps,existing){
  const ids=[...new Set(existing.filter(s=>s.provider==='mews'&&s.enterpriseId===cfg.enterpriseId&&s.serviceId===cfg.serviceId&&s.status==='in_house').map(s=>s.reservationId).filter(Boolean))];
  if(!ids.length)return [];
  const client=createMewsClient(cfg,deps);
  const result=new Map(), conflicts=new Set();
  for(let i=0;i<ids.length;i+=100){
    const batch=ids.slice(i,i+100),allowed=new Set(batch);
    const rows=await client.all('reservations/getAll/2023-06-06','Reservations',{
      EnterpriseIds:[cfg.enterpriseId],ServiceIds:[cfg.serviceId],ReservationIds:batch
    });
    for(const r of rows){
      if(!allowed.has(r.Id)||r.ServiceId!==cfg.serviceId)continue;
      if(result.has(r.Id)&&result.get(r.Id)!==r.State)conflicts.add(r.Id);
      result.set(r.Id,r.State);
    }
  }
  return [...result].filter(([id,state])=>state==='Processed'&&!conflicts.has(id))
    .map(([reservationId,state])=>({reservationId,state,enterpriseId:cfg.enterpriseId,serviceId:cfg.serviceId}));
}
// A missing upstream field remains actionable unless the exact active CRM stay
// already supplies a valid value. Never suppress unrelated or ambiguous issues.
function effectiveIssues(snapshot,existing,scope,plan){
  const active=new Map(existing.filter(s=>s.status==='in_house').map(s=>[s.stayId,s]));
  const blockedGuests=new Set(plan.issues.filter(i=>i.guestId).map(i=>i.guestId));
  const blockedStays=new Set(plan.issues.filter(i=>i.stayId).map(i=>i.stayId));
  const incoming=new Map();
  for(const s of snapshot.stays)for(const g of s.guests){
    const key=JSON.stringify([s.reservationId,g.customerId]);
    if(incoming.has(key))incoming.set(key,null);
    else incoming.set(key,g);
  }
  return snapshot.issues.filter(i=>{
    if(i.code!=='QR_IDENTITY_MISSING'||!i.reservationId||!i.customerId)return true;
    const guestId=identity(scope.tenantId,scope.enterpriseId,i.customerId);
    const stayId=identity(scope.tenantId,scope.enterpriseId,i.reservationId,i.customerId);
    if(blockedGuests.has(guestId)||blockedStays.has(stayId))return true;
    const old=active.get(stayId),row=incoming.get(JSON.stringify([i.reservationId,i.customerId]));
    if(!old||!row||old.guestId!==guestId||old.customerId!==i.customerId||old.reservationId!==i.reservationId||
      old.tenantId!==scope.tenantId||old.enterpriseId!==scope.enterpriseId||old.serviceId!==scope.serviceId||old.provider!=='mews')return true;
    const surname=row.surname||old.surname;
    const birthDate=row.birthDate||old.birthDate;
    return !(typeof surname==='string'&&surname.trim()&&normalizeBirthDate(birthDate));
  });
}
async function previewSync(db,tenantId,cfg,deps){
  if(!tenantId||cfg.provider!=='mews'||cfg.enabled!==true)throw new Error('Mews integration disabled');
  const inventory=(await db.collection('crmRooms').doc(tenantId).get()).data()?.rooms;
  if(!Array.isArray(inventory)||!Object.values(cfg.roomMap||{}).every(r=>inventory.includes(r)))throw new Error('Invalid CRM room mapping');
  const snap=await db.collection('stays').where('tenantId','==',tenantId).get();
  const existing=snap.docs.map(d=>({...d.data(),stayId:d.id})).filter(s=>s.provider==='mews'&&s.enterpriseId===cfg.enterpriseId&&s.serviceId===cfg.serviceId).map(s=>({...s,name:s.guestName||s.name}));
  // QR identity is stored in the guest directory, not duplicated in stay history.
  // Only read identities belonging to the current hotel's managed guest records.
  const guestIds=[...new Set(existing.filter(s=>s.status==='in_house').map(s=>s.guestId).filter(id=>typeof id==='string'&&/^mews_[a-f0-9]{64}$/.test(id)))];
  const identities=new Map();
  for(let i=0;i<guestIds.length;i+=100){
    const docs=await db.getAll(...guestIds.slice(i,i+100).map(id=>db.collection('guestDirectory').doc(id)));
    for(const doc of docs){
      const g=doc.data();
      if(g&&g.tenantId===tenantId&&g.provider==='mews'&&g.enterpriseId===cfg.enterpriseId&&g.serviceId===cfg.serviceId)identities.set(doc.id,g);
    }
  }
  for(const stay of existing){
    const g=identities.get(stay.guestId);
    if(g&&g.status==='in_house'&&g.activeStayId===stay.stayId&&g.customerId===stay.customerId&&g.reservationId===stay.reservationId){
      stay.surname=g.surname||'';
      stay.birthDate=g.birthDate||'';
    }
  }
  // Both remote operations must succeed before any decision can be used.
  const snapshot=await loadStays(cfg,deps);
  const departures=await confirmedDepartures(cfg,deps,existing);
  const plan=planSync({tenantId,enterpriseId:cfg.enterpriseId,serviceId:cfg.serviceId,stays:snapshot.stays,existing,confirmedDepartures:departures});
  return {...plan,issues:[...effectiveIssues(snapshot,existing,{tenantId,enterpriseId:cfg.enterpriseId,serviceId:cfg.serviceId},plan),...plan.issues]};
}
module.exports={confirmedDepartures,previewSync,effectiveIssues};
