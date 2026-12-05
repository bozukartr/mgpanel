'use strict';
const {createMewsClient}=require('./pms-mews');
const {mapStays}=require('./pms-mews-mapping');
async function loadStays(cfg,deps) {
  const {enterpriseId,serviceId,timeZone}=cfg;
  if (!enterpriseId || !serviceId || !timeZone || !cfg.roomMap || typeof cfg.roomMap !== 'object' || Array.isArray(cfg.roomMap)) throw new Error('Mews hotel, service and room mapping required');
  const roomMap=new Map(Object.entries(cfg.roomMap));
  const client=createMewsClient(cfg,deps);
  const config=await client.request('configuration/get');
  if (config.Enterprise?.Id !== enterpriseId || config.Enterprise?.TimeZoneIdentifier !== timeZone) throw new Error('Mews hotel or timezone mismatch');
  const scope={EnterpriseIds:[enterpriseId]};
  const reservations=(await client.all('reservations/getAll/2023-06-06','Reservations',{...scope,ServiceIds:[serviceId],States:['Started']})).filter(r=>r.ServiceId===serviceId && r.State==='Started' && r.Id && roomMap.has(r.AssignedResourceId));
  if (!reservations.length) return {stays:[],issues:[]};
  async function batches(endpoint,key,filter,ids,extra={}) {
    const unique=[...new Set(ids.filter(Boolean))], result=[];
    for(let i=0;i<unique.length;i+=100) {
      const chunk=unique.slice(i,i+100);
      result.push(...await client.all(endpoint,key,{...scope,...extra,[filter]:chunk}));
    }
    return result;
  }
  const resIds=new Set(reservations.map(r=>r.Id));
  const [resources,rawCompanions]=await Promise.all([
    batches('resources/getAll','Resources','ResourceIds',reservations.map(r=>r.AssignedResourceId),{Extent:{Resources:true}}),
    batches('companionships/getAll','Companionships','ReservationIds',[...resIds])
  ]);
  const companionships=rawCompanions.filter(c=>resIds.has(c.ReservationId));
  const customerIds=new Set([...reservations.filter(r=>r.AccountType==='Customer').map(r=>r.AccountId),...companionships.map(c=>c.CustomerId)].filter(Boolean));
  const customers=(await batches('customers/getAll','Customers','CustomerIds',[...customerIds])).filter(c=>customerIds.has(c.Id));
  return mapStays({reservations,resources,companionships,customers,serviceId,roomMap,timeZone});
}
// Instance-local, bounded, short-lived cache. No guest data persisted.
// Include tenant and effective configuration (encrypted secrets included only
// as hash input), so changing a credential or room map never reuses old data.
const {createHash}=require('node:crypto');
const cache=new Map();
const TTL_MS=30000, MAX_TENANTS=32;
function cacheKey(cfg,tenant){
  return createHash('sha256').update(JSON.stringify([
    tenant,cfg.baseUrl,cfg.enterpriseId,cfg.serviceId,cfg.timeZone,
    cfg.clientToken,cfg.accessToken,Object.entries(cfg.roomMap||{}).sort()
  ])).digest('hex');
}
async function cachedStays(cfg,deps,opts,loader=loadStays){
  if(opts.diagnose||!deps.mewsTenantId)return loader(cfg,deps);
  const key=cacheKey(cfg,deps.mewsTenantId), now=Date.now();
  for(const [k,v] of cache)if(!v.pending&&v.expires<=now)cache.delete(k);
  const existing=cache.get(key);
  if(existing)return existing.promise;
  if(cache.size>=MAX_TENANTS){
    const idle=[...cache].find(([,v])=>!v.pending);
    if(!idle)return loader(cfg,deps);
    cache.delete(idle[0]);
  }
  const entry={pending:true,expires:0,promise:null};
  entry.promise=Promise.resolve().then(()=>loader(cfg,deps)).then(value=>{
    entry.pending=false;entry.expires=Date.now()+TTL_MS;
    return value;
  },err=>{if(cache.get(key)===entry)cache.delete(key);throw err;});
  cache.set(key,entry);
  return entry.promise;
}
async function lookup(cfg,q,deps,opts={}) {
  const {stays,issues}=await cachedStays(cfg,deps,opts);
  const needle=q.toLocaleLowerCase('tr-TR');
  const results=stays.flatMap(s=>s.guests.map(g=>({customerId:g.customerId,name:g.name,room:g.room,checkIn:g.checkIn,checkOut:g.checkOut,reservationId:s.reservationId,resourceId:s.resourceId,vip:false}))).filter(g=>g.name.toLocaleLowerCase('tr-TR').includes(needle)||g.room.toLocaleLowerCase('tr-TR')===needle).slice(0,12);
  return {enabled:true,source:'mews',results,...(opts.diagnose?{diag:{status:200,rawCount:stays.length,kept:results.length,issueCount:issues.length,resultsPathFound:true}}:{})};
}
module.exports={loadStays,lookup,cachedStays};
