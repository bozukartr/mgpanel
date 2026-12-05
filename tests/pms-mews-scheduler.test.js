'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {orderHotels,scheduleHotels}=require('../functions/pms-mews-scheduler');
test('unprocessed and oldest completed hotels run first with deterministic ties',()=>{
 const ids=['recent','z-new','old','a-new','middle'];
 assert.deepEqual(orderHotels(ids,new Map([['recent',300],['old',100],['middle',200]])),['a-new','z-new','old','middle','recent']);
 assert.equal(ids[0],'recent');
});
test('scheduler bounds parallel runs and isolates tenant errors',async()=>{
 let active=0,max=0;const seen=[];
 const result=await scheduleHotels(['a','b','c','d','e','f','g'],async()=>0,async(id,deadline)=>{
  assert.equal(deadline,10000);seen.push(id);active++;max=Math.max(max,active);
  try{await new Promise(resolve=>setImmediate(resolve));if(id==='b')throw Error('tenant failed');}
  finally{active--;}
 },{deadlineMs:10000,now:()=>0});
 assert.equal(result.attempted,7);assert.equal(max,3);
 assert.deepEqual(seen,['a','b','c','d','e','f','g']);
});
test('scheduler stops new batches at deadline and gives deferred hotels priority next run',async()=>{
 let clock=0;const statuses=new Map(),seen=[];
 const ids=['a','b','c','d','e','f'];
 const read=async id=>statuses.get(id);
 const run=async id=>{seen.push(id);statuses.set(id,10);clock=100;};
 assert.equal((await scheduleHotels(ids,read,run,{deadlineMs:100,now:()=>clock})).attempted,3);
 assert.deepEqual(seen,['a','b','c']);
 clock=101;seen.length=0;
 assert.equal((await scheduleHotels(ids,read,async id=>{seen.push(id);clock=200;},{deadlineMs:200,now:()=>clock})).attempted,3);
 assert.deepEqual(seen,['d','e','f']);
});
test('expired scheduler budget starts neither status reads nor tenant jobs',async()=>{
 let calls=0;
 const result=await scheduleHotels(['a'],async()=>{calls++;},async()=>{calls++;},{deadlineMs:1,now:()=>1});
 assert.equal(result.attempted,0);assert.equal(calls,0);
});
