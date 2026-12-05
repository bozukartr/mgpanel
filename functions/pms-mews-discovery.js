'use strict';
const {createMewsClient}=require('./pms-mews');
const ROOM_TYPES=new Set(['Room','Bed','Dorm','Apartment','Suite','Villa','Cabin','Pod','Treehouse']);
async function discover(cfg,deps) {
  const client=createMewsClient(cfg,deps);
  const {Enterprise:e}=await client.request('configuration/get');
  if (!e?.Id || !e.TimeZoneIdentifier || (cfg.enterpriseId && e.Id!==cfg.enterpriseId)) throw new Error('Mews enterprise mismatch');
  const scope={EnterpriseIds:[e.Id]};
  const services=(await client.all('services/getAll','Services',{...scope,ServiceType:'Bookable'}))
    .filter(s=>s.EnterpriseId===e.Id && s.IsActive===true && s.Data?.Discriminator==='Bookable');
  const result={enterprise:{id:e.Id,name:e.Name||e.Id,timeZone:e.TimeZoneIdentifier},
    services:services.map(s=>({id:s.Id,name:s.Names?.['tr-TR']||s.Names?.['en-US']||Object.values(s.Names||{})[0]||s.Name||s.Id})),rooms:[]};
  if (!cfg.serviceId) return result;
  if (!services.some(s=>s.Id===cfg.serviceId)) throw new Error('Invalid Mews service');
  const categories=(await client.all('resourceCategories/getAll','ResourceCategories',{...scope,ServiceIds:[cfg.serviceId],ActivityStates:['Active']}))
    .filter(c=>c.EnterpriseId===e.Id && c.ServiceId===cfg.serviceId && c.IsActive===true && ROOM_TYPES.has(c.Type));
  const byCategory=new Map(categories.map(c=>[c.Id,c]));
  if (!categories.length) return result;
  const assigned=new Map();
  for(let i=0;i<categories.length;i+=100) {
    const rows=await client.all('resourceCategoryAssignments/getAll','ResourceCategoryAssignments',{...scope,ResourceCategoryIds:categories.slice(i,i+100).map(c=>c.Id),ActivityStates:['Active']});
    for(const a of rows) if(a.IsActive===true && byCategory.has(a.CategoryId)) {
      if(!assigned.has(a.ResourceId)) assigned.set(a.ResourceId,new Set());
      assigned.get(a.ResourceId).add(byCategory.get(a.CategoryId).Type);
    }
  }
  const ids=[...assigned.keys()];
  for(let i=0;i<ids.length;i+=100) {
    const batch=ids.slice(i,i+100), allowed=new Set(batch);
    const resources=await client.all('resources/getAll','Resources',{...scope,ResourceIds:batch,Extent:{Resources:true}});
    for(const r of resources) if(allowed.has(r.Id)&&r.EnterpriseId===e.Id&&r.IsActive===true)
      result.rooms.push({id:r.Id,name:r.Name,types:[...assigned.get(r.Id)]});
  }
  result.rooms=[...new Map(result.rooms.map(r=>[r.id,r])).values()];
  return result;
}
module.exports={discover};
