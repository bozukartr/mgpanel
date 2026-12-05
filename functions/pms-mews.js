'use strict';

// Read-only Mews Connector transport. No arbitrary hosts or endpoints.
const BASES = new Set([
  'https://api.mews-demo.com/api/connector/v1',
  'https://api.mews.com/api/connector/v1'
]);
const ENDPOINTS = new Set(['configuration/get','resources/getAll',
  'reservations/getAll/2023-06-06','companionships/getAll','customers/getAll','services/getAll','resourceCategories/getAll','resourceCategoryAssignments/getAll']);

const {createHash}=require('node:crypto');
const throttled=new Map();
function retryDelay(header,now){
  if(typeof header==='string'&&/^\d+$/.test(header.trim()))return Math.max(1000,Number(header)*1000);
  const date=Date.parse(header||'');
  return Number.isFinite(date)?Math.max(1000,date-now):30000;
}
function createMewsClient(cfg, deps) {
  const base = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!BASES.has(base)) throw new Error('Unsupported Mews base URL');
  const ClientToken = deps.decrypt(cfg.clientToken);
  const AccessToken = deps.decrypt(cfg.accessToken);
  if (!ClientToken || !AccessToken) throw new Error('Missing Mews credentials');
  const key=createHash('sha256').update(JSON.stringify([base,AccessToken])).digest('hex');
  function remaining(){
    const left=Number.isFinite(deps.deadlineMs)?deps.deadlineMs-Date.now():Infinity;
    if(left<=0)throw new Error('Mews operation deadline exceeded');
    return left;
  }
  async function request(endpoint, payload = {}) {
    remaining();
    if (!ENDPOINTS.has(endpoint)) throw new Error('Unsupported Mews endpoint');
    const now=Date.now();
    for(const [k,until] of throttled)if(until<=now)throttled.delete(k);
    if((throttled.get(key)||0)>now)throw new Error('Mews HTTP 429');
    if(deps.throttleStore){
      let until;
      try{until=await deps.throttleStore.until(key);}catch(_){throw new Error('Mews cooldown store unavailable');}
      if(until>Date.now()){
        throttled.set(key,Math.max(throttled.get(key)||0,until));
        throw new Error('Mews HTTP 429');
      }
    }
    const url = base + '/' + endpoint;
    await deps.assertSafeUrl(url, 'Mews');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(remaining(),deps.timeoutMs || 7000));
    try {
      const response = await deps.fetch(url, {
        method: 'POST', redirect: 'manual', signal: ctrl.signal,
        headers: {'Content-Type':'application/json', Accept:'application/json'},
        body: JSON.stringify({...payload, ClientToken, AccessToken, Client:'Hotizy 1.0.0'})
      });
      if(response.status===429){
        const now=Date.now(),delay=retryDelay(response.headers.get('Retry-After'),now);
        throttled.set(key,Math.max(throttled.get(key)||0,now+delay));
        if(response.body)await response.body.cancel().catch(()=>{});
        if(deps.throttleStore)await deps.throttleStore.block(key,throttled.get(key));
        throw new Error('Mews HTTP 429');
      }
      if (!response.ok) throw new Error('Mews HTTP ' + response.status);
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        while (true) {
          const {done,value} = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 2 * 1024 * 1024) throw new Error('Mews response too large');
          chunks.push(Buffer.from(value));
        }
      } finally { await reader.cancel().catch(() => {}); }
      remaining();
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      // Never propagate upstream response bodies or credentials.
      if (e.name === 'AbortError') throw new Error('Mews request timed out');
      if (/^Mews (HTTP \d+|response too large|operation deadline exceeded)$/.test(e.message)) throw e;
      throw new Error('Mews request failed');
    } finally { clearTimeout(timer); }
  }
  async function all(endpoint, key, payload = {}, maxPages = 20) {
    const rows = [], seen = new Set();
    let cursor;
    for (let i = 0; i < maxPages; i++) {
      const data = await request(endpoint, {...payload, Limitation: {
        Count: 100, ...(cursor ? {Cursor:cursor} : {})
      }});
      if (!Array.isArray(data[key])) throw new Error('Invalid Mews collection');
      rows.push(...data[key]);
      if (data.Cursor == null || data.Cursor === '') return rows;
      if (typeof data.Cursor !== 'string' || seen.has(data.Cursor)) throw new Error('Invalid Mews cursor');
      cursor = data.Cursor;
      seen.add(cursor);
    }
    throw new Error('Mews pagination limit exceeded');
  }
  return {request, all};
}
module.exports = {createMewsClient};
