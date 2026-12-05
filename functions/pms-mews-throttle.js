'use strict';
// Keys are hashes of the API environment and access token, never raw credentials.
function createThrottleStore(db){
 const ref=key=>{
  if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid throttle key');
  return db.collection('pmsMewsThrottle').doc(key);
 };
 return {
  async until(key){
   const data=(await ref(key).get()).data();
   return Number.isFinite(data?.untilMs)?data.untilMs:0;
  },
  async block(key,untilMs){
   if(!Number.isFinite(untilMs))throw Error('Invalid cooldown');
   const doc=ref(key);
   await db.runTransaction(async tx=>{
    const previous=(await tx.get(doc)).data()?.untilMs||0;
    if(untilMs>previous)tx.set(doc,{untilMs,expiresAt:new Date(untilMs)});
   });
  }
 };
}
module.exports={createThrottleStore};
