/* PMS güvenlik denetimi — Firestore kuralları:
 *   pmsConfig     : yalnızca superadmin okur/yazar (mevcut davranış — regresyon koruması)
 *   pmsOAuthCache : DENY-ALL — superadmin DAHİL hiçbir client SDK çağrısı canlı
 *                   OAuth2 bearer token'ı okuyamaz/yazamaz (yalnızca Admin SDK).
 * Emülatörde firestore.rules'un GERÇEK halini yükler. */
'use strict';
const { test, before, after } = require('node:test');
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc } = require('firebase/firestore');
const { rulesEnv, staffCtx, anonCtx } = require('./helpers');

const PID = 'pms-rules-test';
let env;

before(async () => {
  env = await rulesEnv(PID);
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc: d, setDoc: s } = require('firebase/firestore');
    await s(d(db, 'superAdmins', 'super-1'), { note: 'platform operatörü' });
    await s(d(db, 'systemUsers', 'hotel-a-admin'), { tenantId: 'hotel-a', username: 'hotel-a.admin', role: 'admin' });
    await s(d(db, 'systemUsers', 'hotel-a-staff'), { tenantId: 'hotel-a', username: 'hotel-a.garson', role: 'staff' });
    await s(d(db, 'pmsConfig', 'hotel-a'), {
      enabled: true, provider: 'generic', apiKey: 'iv:tag:cipher',
      extraHeaders: { 'x-app-key': 'iv2:tag2:cipher2' }
    });
    await s(d(db, 'pmsOAuthCache', 'hotel-a'), { token: 'canli-bearer-token-xyz', expiresAt: Date.now() + 300000 });
  });
});
after(async () => { if (env) await env.cleanup(); });

test('süperadmin pmsConfig OKUYABİLİR (mevcut davranış — ayar formu için gerekli)', async () => {
  const db = staffCtx(env, 'super-1').firestore();
  await assertSucceeds(getDoc(doc(db, 'pmsConfig', 'hotel-a')));
});

test('otel admin/staff pmsConfig OKUYAMAZ', async () => {
  await assertFails(getDoc(doc(staffCtx(env, 'hotel-a-admin').firestore(), 'pmsConfig', 'hotel-a')));
  await assertFails(getDoc(doc(staffCtx(env, 'hotel-a-staff').firestore(), 'pmsConfig', 'hotel-a')));
});

test('anonim (QR misafir) pmsConfig OKUYAMAZ', async () => {
  await assertFails(getDoc(doc(anonCtx(env, 'anon-1').firestore(), 'pmsConfig', 'hotel-a')));
});

// ── pmsOAuthCache: canlı bearer token — deny-all, superadmin dahil ──
test('süperadmin pmsOAuthCache OKUYAMAZ (canlı token client SDK ile hiç çekilemez)', async () => {
  const db = staffCtx(env, 'super-1').firestore();
  await assertFails(getDoc(doc(db, 'pmsOAuthCache', 'hotel-a')));
});

test('süperadmin pmsOAuthCache YAZAMAZ', async () => {
  const db = staffCtx(env, 'super-1').firestore();
  await assertFails(setDoc(doc(db, 'pmsOAuthCache', 'hotel-a'), { token: 'x', expiresAt: 0 }));
});

test('otel admin pmsOAuthCache OKUYAMAZ', async () => {
  const db = staffCtx(env, 'hotel-a-admin').firestore();
  await assertFails(getDoc(doc(db, 'pmsOAuthCache', 'hotel-a')));
});

test('anonim (QR misafir) pmsOAuthCache OKUYAMAZ', async () => {
  const db = anonCtx(env, 'anon-1').firestore();
  await assertFails(getDoc(doc(db, 'pmsOAuthCache', 'hotel-a')));
});

test('hiç kimliği doğrulanmamış istek pmsOAuthCache OKUYAMAZ', async () => {
  const db = env.unauthenticatedContext().firestore();
  await assertFails(getDoc(doc(db, 'pmsOAuthCache', 'hotel-a')));
});

test('PMS config cannot be written directly even by superadmin',async()=>{
  const db=staffCtx(env,'super-1').firestore();
  await assertFails(updateDoc(doc(db,'pmsConfig','hotel-a'),{syncEnabled:true}));
});
test('PMS locks and status are server only',async()=>{
  for(const uid of ['super-1','hotel-a-admin','hotel-a-staff']){
    const db=staffCtx(env,uid).firestore();
    for(const col of ['pmsSyncLocks','pmsSyncStatus']){
      await assertFails(getDoc(doc(db,col,'hotel-a')));
      await assertFails(setDoc(doc(db,col,'hotel-a'),{status:'OK'}));
    }
  }
});
test('managed guest identity and lifecycle cannot be forged or modified',async()=>{
  await env.withSecurityRulesDisabled(async ctx=>{
    const db=ctx.firestore();
    await setDoc(doc(db,'guestDirectory','mews_test'),{tenantId:'hotel-a',provider:'mews',name:'Guest',status:'in_house',room:'101'});
    await setDoc(doc(db,'stays','mews_stay'),{tenantId:'hotel-a',provider:'mews',status:'in_house',room:'101'});
  });
  const db=staffCtx(env,'hotel-a-admin').firestore();
  const guest=doc(db,'guestDirectory','mews_test'),stay=doc(db,'stays','mews_stay');
  await assertSucceeds(getDoc(guest));
  await assertSucceeds(updateDoc(guest,{notes:'test',lastUpdated:'now'}));
  await assertFails(updateDoc(guest,{room:'102'}));
  await assertFails(updateDoc(guest,{birthDate:'1990-01-01'}));
  await assertFails(updateDoc(guest,{provider:'manual'}));
  await assertFails(deleteDoc(guest));
  await assertFails(updateDoc(stay,{status:'checked_out'}));
  await assertFails(deleteDoc(stay));
  await assertFails(setDoc(doc(db,'guestDirectory','forged'),{tenantId:'hotel-a',provider:'mews'}));
  await assertFails(setDoc(doc(db,'stays','mews_forged'),{tenantId:'hotel-a'}));
  const manual=doc(db,'guestDirectory','manual-test');
  await assertSucceeds(setDoc(manual,{tenantId:'hotel-a',name:'Manual',room:'101'}));
  await assertSucceeds(updateDoc(manual,{room:'102'}));
  await assertSucceeds(deleteDoc(manual));
});

test('shared Mews cooldown cannot be read or changed by any client',async()=>{
  const key='a'.repeat(64);
  await env.withSecurityRulesDisabled(async ctx=>{
    await setDoc(doc(ctx.firestore(),'pmsMewsThrottle',key),{untilMs:Date.now()+60000});
  });
  const clients=['super-1','hotel-a-admin','hotel-a-staff'].map(uid=>staffCtx(env,uid).firestore());
  clients.push(anonCtx(env,'guest-throttle').firestore(),env.unauthenticatedContext().firestore());
  for(const db of clients){
    const existing=doc(db,'pmsMewsThrottle',key);
    await assertFails(getDoc(existing));
    await assertFails(updateDoc(existing,{untilMs:0}));
    await assertFails(deleteDoc(existing));
    await assertFails(setDoc(doc(db,'pmsMewsThrottle','b'.repeat(64)),{untilMs:0}));
  }
});

test('Mews identity audit records cannot be read, created, changed or deleted by clients',async()=>{
  await env.withSecurityRulesDisabled(async ctx=>{
    await setDoc(doc(ctx.firestore(),'pmsIdentityAudit','entry-1'),{tenantId:'hotel-a',actorUid:'hotel-a-admin',fields:['birthDate']});
  });
  const clients=['super-1','hotel-a-admin','hotel-a-staff'].map(uid=>staffCtx(env,uid).firestore());
  clients.push(anonCtx(env,'guest-audit').firestore(),env.unauthenticatedContext().firestore());
  for(const db of clients){
    const entry=doc(db,'pmsIdentityAudit','entry-1');
    await assertFails(getDoc(entry));
    await assertFails(updateDoc(entry,{actorUid:'forged'}));
    await assertFails(deleteDoc(entry));
    await assertFails(setDoc(doc(db,'pmsIdentityAudit','forged'),{tenantId:'hotel-a'}));
  }
});
