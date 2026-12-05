'use strict';

// Pure mapping: no database writes, no inferred guest identities.
// Caller must select an accommodation service and explicitly map its resources.
function normalizeBirthDate(value){
  if(typeof value!=='string')return '';
  const match=value.match(/^(\d{4}-\d{2}-\d{2})(?:T.*)?$/);
  if(!match)return '';
  const day=match[1],d=new Date(day+'T00:00:00Z');
  return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===day&&day>='1900-01-01'&&day<=new Date().toISOString().slice(0,10)?day:'';
}
function mapStays({reservations, resources, companionships, customers, serviceId, roomMap, timeZone}) {
  if (!serviceId || !timeZone || !(roomMap instanceof Map)) throw new Error('Missing Mews mapping scope');
  const format = new Intl.DateTimeFormat('en-CA', {timeZone, year:'numeric', month:'2-digit', day:'2-digit'});
  function date(value) {
    if (!value || !Number.isFinite(Date.parse(value))) return '';
    const parts = Object.fromEntries(format.formatToParts(new Date(value)).map(p=>[p.type,p.value]));
    return parts.year+'-'+parts.month+'-'+parts.day;
  }
  const rooms = new Map(resources.filter(r=>r.IsActive === true).map(r=>[r.Id,r]));
  const profiles = new Map(customers.map(c=>[c.Id,c]));
  const companions = new Map();
  for (const c of companionships) {
    if (!c.ReservationId || !c.CustomerId) continue;
    if (!companions.has(c.ReservationId)) companions.set(c.ReservationId,new Set());
    companions.get(c.ReservationId).add(c.CustomerId);
  }
  const results = [], issues = [], seen = new Set();
  for (const r of reservations) {
    if (r.ServiceId !== serviceId || r.State !== 'Started' || !r.Id || seen.has(r.Id)) continue;
    seen.add(r.Id);
    const resource = rooms.get(r.AssignedResourceId);
    const room = roomMap.get(r.AssignedResourceId);
    if (!resource || typeof room !== 'string' || !room.trim()) {
      issues.push({reservationId:r.Id,code:'UNMAPPED_ROOM'}); continue;
    }
    const checkIn = date(r.StartUtc), checkOut = date(r.EndUtc);
    if (!checkIn || !checkOut || Date.parse(r.EndUtc) <= Date.parse(r.StartUtc)) {
      issues.push({reservationId:r.Id,code:'INVALID_DATES'}); continue;
    }
    const ids = new Set(companions.get(r.Id) || []);
    if (r.AccountType === 'Customer' && r.AccountId) ids.add(r.AccountId);
    const guests = [];
    for (const id of ids) {
      const c = profiles.get(id);
      const name = c && [c.FirstName,c.LastName].filter(x=>typeof x==='string' && x.trim()).join(' ').trim();
      if (!name) { issues.push({reservationId:r.Id,code:'MISSING_PROFILE',customerId:id}); continue; }
      const surname=typeof c.LastName==='string'?c.LastName.trim():'';
      const birthDate=normalizeBirthDate(c.BirthDate);
      if(!surname||!birthDate)issues.push({reservationId:r.Id,code:'QR_IDENTITY_MISSING',customerId:id});
      guests.push({customerId:id,name,room,checkIn,checkOut,surname,birthDate});
    }
    const expected = Array.isArray(r.PersonCounts) ? r.PersonCounts.reduce((n,p)=>n+(Number.isInteger(p.Count)&&p.Count>0?p.Count:0),0) : null;
    if (expected !== null && expected > guests.length) issues.push({reservationId:r.Id,code:'UNNAMED_GUESTS',count:expected-guests.length});
    results.push({reservationId:r.Id,resourceId:r.AssignedResourceId,serviceId,room,checkIn,checkOut,guests});
  }
  return {stays:results,issues};
}
module.exports = {mapStays,normalizeBirthDate};
