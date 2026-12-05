'use strict';
const {createHash}=require('node:crypto');
function identity(...parts){
  return 'mews_'+createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function planSync({tenantId,enterpriseId,serviceId,stays,existing=[],confirmedDepartures=[]}){
  if(!tenantId||!enterpriseId||!serviceId||!Array.isArray(stays))throw new Error('Missing synchronization scope');
  const scoped=existing.filter(g=>g.tenantId===tenantId&&g.enterpriseId===enterpriseId&&g.serviceId===serviceId&&g.provider==='mews');
  const byStay=new Map(scoped.map(g=>[g.stayId,g]));
  const activeByCustomer=new Map(), incoming=new Map(), actions=[],issues=[];
  for(const g of scoped)if(g.status==='in_house'){
    if(!activeByCustomer.has(g.customerId))activeByCustomer.set(g.customerId,new Set());
    activeByCustomer.get(g.customerId).add(g.stayId);
  }
  for(const s of stays){
    if(s.serviceId!==serviceId||!s.reservationId||!s.resourceId||!s.room||!s.checkIn||!s.checkOut||!Array.isArray(s.guests))continue;
    for(const g of s.guests){
      if(!g.customerId||!g.name)continue;
      const guestId=identity(tenantId,enterpriseId,g.customerId);
      const stayId=identity(tenantId,enterpriseId,s.reservationId,g.customerId);
      if(!incoming.has(guestId))incoming.set(guestId,new Map());
      const rows=incoming.get(guestId);
      const row={provider:'mews',tenantId,enterpriseId,serviceId,customerId:g.customerId,reservationId:s.reservationId,resourceId:s.resourceId,guestId,stayId,name:g.name,surname:g.surname||'',birthDate:g.birthDate||'',room:s.room,checkIn:s.checkIn,checkOut:s.checkOut,status:'in_house'};
      if(rows.has(stayId)&&JSON.stringify(rows.get(stayId))!==JSON.stringify(row)){
        issues.push({code:'CONFLICTING_STAY',stayId});rows.set(stayId,null);
      }else if(!rows.has(stayId))rows.set(stayId,row);
    }
  }
  const departureIds=new Set(confirmedDepartures.filter(d=>d&&d.enterpriseId===enterpriseId&&d.serviceId===serviceId&&d.state==='Processed'&&d.reservationId).map(d=>d.reservationId));
  for(const [guestId,rows] of incoming){
    if(rows.size!==1||[...rows.values()].some(r=>!r)){issues.push({code:'AMBIGUOUS_ACTIVE_STAY',guestId});continue;}
    const row=[...rows.values()][0];
    if(departureIds.has(row.reservationId)){issues.push({code:'CONFLICTING_RESERVATION_STATE',stayId:row.stayId});continue;}
    const conflicting=[...(activeByCustomer.get(row.customerId)||[])].filter(id=>id!==row.stayId);
    // Never overwrite another active stay; even confirmed departures require
    // a separate execution/refresh before a new stay may be opened.
    if(conflicting.length){issues.push({code:'OTHER_ACTIVE_STAY',guestId});continue;}
    const previous=byStay.get(row.stayId);
    if(!previous){actions.push({type:'CHECK_IN',row});continue;}
    if(previous.status!=='in_house'){issues.push({code:'REOPEN_REVIEW',stayId:row.stayId});continue;}
    // Missing upstream identity is not an instruction to erase an active stay's identity.
    // Keep raw incoming fields in the action so the transaction can resolve against
    // the latest guest document, including concurrent verified staff edits.
    const changed=['name','surname','birthDate','room','resourceId','checkIn','checkOut'].filter(k=>{
      if(k==='surname'||k==='birthDate')return Boolean(row[k])&&previous[k]!==row[k];
      return previous[k]!==row[k];
    });
    if(changed.length)actions.push({type:'UPDATE_STAY',row,changed});
  }
  const incomingIds=new Set([...incoming.values()].flatMap(m=>[...m.keys()]));
  for(const g of scoped){
    if(g.status!=='in_house'||!departureIds.has(g.reservationId))continue;
    if(incomingIds.has(g.stayId))continue;
    actions.push({type:'CHECK_OUT',row:g});
  }
  return {actions,issues};
}
module.exports={identity,planSync};
