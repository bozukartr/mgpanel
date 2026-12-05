'use strict';
// Oldest attempted tenant first. Persisted completion timestamps survive cold starts.
function orderHotels(hotels,statuses){
 return [...hotels].sort((a,b)=>{
  const time=id=>{const n=statuses.get(id);return Number.isFinite(n)&&n>=0?n:0;};
  return time(a)-time(b)||(a<b?-1:a>b?1:0);
 });
}
async function scheduleHotels(ids,readStatus,run,{deadlineMs,now=Date.now,batchSize=3}){
 const statuses=new Map();
 // Bound concurrent status reads as well as remote runs.
 for(let i=0;i<ids.length;i+=30){
  if(now()>=deadlineMs)return {attempted:0};
  const batch=ids.slice(i,i+30);
  const results=await Promise.all(batch.map(async id=>[id,await readStatus(id)]));
  for(const [id,status] of results)statuses.set(id,status);
 }
 const ordered=orderHotels(ids,statuses);
 let attempted=0;
 for(let i=0;i<ordered.length;i+=batchSize){
  if(now()>=deadlineMs)break;
  const batch=ordered.slice(i,i+batchSize);
  attempted+=batch.length;
  await Promise.allSettled(batch.map(id=>Promise.resolve().then(()=>run(id,deadlineMs))));
 }
 return {attempted};
}
module.exports={orderHotels,scheduleHotels};
