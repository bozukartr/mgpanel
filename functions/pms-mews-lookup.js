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
async function lookup(cfg,q,deps,opts={}) {
  const {stays,issues}=await loadStays(cfg,deps);
  const needle=q.toLocaleLowerCase('tr-TR');
  const results=stays.flatMap(s=>s.guests.map(g=>({...g,reservationId:s.reservationId,resourceId:s.resourceId,vip:false}))).filter(g=>g.name.toLocaleLowerCase('tr-TR').includes(needle)||g.room.toLocaleLowerCase('tr-TR')===needle).slice(0,12);
  return {enabled:true,source:'mews',results,...(opts.diagnose?{diag:{status:200,rawCount:stays.length,kept:results.length,issueCount:issues.length,resultsPathFound:true}}:{})};
}
module.exports={loadStays,lookup};
