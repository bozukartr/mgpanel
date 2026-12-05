/* Misafir QR siparişi (guestOrders) — sunucu tarafı güvenlik kuralları:
 *   - kalem şekli/aralığı (qty 1-10, string uzunlukları) doğrulanır
 *   - sipariş yalnızca, çağıranın verifiedGuestSessions/{uid} dokümanındaki
 *     GERÇEK odasıyla eşleşen room değeriyle oluşturulabilir (mandatory
 *     doğrulama — bkz. functions/index.js:verifyGuestIdentity). İstemcinin
 *     gönderdiği room değeri artık TEK BAŞINA hiçbir şey kanıtlamaz.
 *   - verifiedGuestSessions doğrulaması, guestDirectory.status=='in_house'
 *     canlı kontrolüyle bağlıdır — checkout sonrası oturum otomatik geçersiz.
 *   - sistemin KANITLA bildiği (check-out yapılmış, roomAccess.open=false)
 *     bir odaya, doğrulanmış oturum olsa BİLE sipariş açılamaz (ek katman).
 *   - Misafir kendi oturumunu okuyabilir; başka oturumu okuyamaz veya
 *     doğrulama belgesi yazamaz. Sunucu doğrulaması zorunludur.
 * Emülatörde firestore.rules'un GERÇEK halini yükler. */
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc, getDoc, updateDoc, collection, addDoc, Timestamp } = require('firebase/firestore');
const { rulesEnv, anonCtx } = require('./helpers');

const PID = 'guest-order-rules-test';
const T = 'hotel-a';
let env;

function baseOrder(overrides) {
  return Object.assign({
    sessionUid: 'guest-1', guestId: 'guest-101', stayId: 'stay-101',
    status: 'pending',
    tenantId: T,
    room: '101',
    items: [{ id: 'i1', name: 'Su', qty: 1, category: 'Oda Servisi' }]
  }, overrides);
}

before(async () => {
  env = await rulesEnv(PID);
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc: d, setDoc: s } = require('firebase/firestore');

    // guestDirectory: 101 in_house (doğrulanmış oturumla eşleşecek), 204
    // checked_out (guestDirectory tarafında da artık in_house değil).
    await s(d(db, 'guestDirectory', 'guest-101'), { tenantId: T, room: '101', status: 'in_house', name: 'Ayşe Yılmaz', birthDate: '1990-01-01', activeStayId: 'stay-101', checkOut: '2099-01-01' });
    await s(d(db, 'guestDirectory', 'guest-204'), { tenantId: T, room: '204', status: 'checked_out', name: 'Eski Misafir', birthDate: '1985-01-01', activeStayId: 'stay-204', checkOut: '2099-01-01' });

    // verifyGuestIdentity callable'ının yazdığı doğrulanmış oturum —
    // guest-1 gerçekten 101 numaralı odada doğrulanmış.
    await s(d(db, 'verifiedGuestSessions', 'guest-1'), { tenantId: T, guestId: 'guest-101', room: '101', stayId: 'stay-101', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });
    // guest-2: 204'te (artık checked_out olan) bir misafire bağlı ESKİ bir
    // doğrulanmış oturum — checkout sonrası guestDirectory.status kontrolü
    // sayesinde bu oturum artık GEÇERSİZ olmalı (canlı kontrol).
    await s(d(db, 'verifiedGuestSessions', 'guest-2'), { tenantId: T, guestId: 'guest-204', room: '204', stayId: 'stay-204', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });
    // guest-3: farklı bir tenant için doğrulanmış — cross-tenant reddedilmeli.
    await s(d(db, 'verifiedGuestSessions', 'guest-3'), { tenantId: 'hotel-b', guestId: 'guest-101', room: '101', stayId: 'stay-101', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });

    // roomAccess: 204 sistemin KANITLA kapalı bildiği bir oda (ek katman).
    await s(d(db, 'roomAccess', T + '__204'), { tenantId: T, open: false });
    await s(d(db, 'roomAccess', T + '__101'), { tenantId: T, open: true });
  });
});
after(async () => { if (env) await env.cleanup(); });

test('doğrulanmış oturumun GERÇEK odasıyla eşleşen sipariş OLUŞTURULABİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({ room: '101' })));
});

test('doğrulanmış oturum VARKEN başka bir odaya sipariş REDDEDİLİR (room manipülasyonu)', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ room: '999-baska-oda' })));
});

test('HİÇ doğrulanmamış oturum sipariş OLUŞTURAMAZ', async () => {
  const db = anonCtx(env, 'guest-hic-dogrulanmamis').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-hic-dogrulanmamis', room: '101' })));
});

test('checkout sonrası (guestDirectory.status artık in_house değil) eski doğrulanmış oturum GEÇERSİZDİR', async () => {
  const db = anonCtx(env, 'guest-2').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-2', guestId: 'guest-204', stayId: 'stay-204', room: '204' })));
});

test('farklı tenant için doğrulanmış oturum bu tenant’a sipariş açamaz', async () => {
  const db = anonCtx(env, 'guest-3').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-3', room: '101' })));
});

test('KANITLANMIŞ kapalı (check-out yapılmış roomAccess) odaya, doğrulanmış oturum olsa bile sipariş REDDEDİLİR', async () => {
  // guest-2'nin doğrulanmış odası zaten 204 ve guestDirectory kontrolünde
  // düşüyor; roomIsExplicitlyClosed katmanını izole test etmek için ayrı
  // bir doğrulanmış oturum + hâlâ in_house bir misafir simüle edelim.
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc: d, setDoc: s } = require('firebase/firestore');
    await s(d(db, 'guestDirectory', 'guest-204b'), { tenantId: T, room: '204', status: 'in_house', name: 'Yeni Misafir', birthDate: '1992-01-01', activeStayId: 'stay-204b', checkOut: '2099-01-01' });
    await s(d(db, 'verifiedGuestSessions', 'guest-4'), { tenantId: T, guestId: 'guest-204b', room: '204', stayId: 'stay-204b', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });
  });
  const db = anonCtx(env, 'guest-4').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-4', guestId: 'guest-204b', stayId: 'stay-204b', room: '204' })));
});

test('misafir yalnızca kendi doğrulanmış oturumunu okuyabilir', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(getDoc(doc(db, 'verifiedGuestSessions', 'guest-1')));
  await assertFails(getDoc(doc(db, 'verifiedGuestSessions', 'guest-2')));
});

test('verifiedGuestSessions istemciye (misafir dahil) hiç yazılamaz', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(setDoc(doc(db, 'verifiedGuestSessions', 'guest-1'), { tenantId: T, guestId: 'guest-101', room: '101' }));
});

test('kalem adedi (qty) 10\'dan fazlaysa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 11 }]
  })));
});

test('kalem adı (name) eksikse REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', qty: 1 }]
  })));
});

test('kalem şekli geçerliyse (qty sınırında, uzun ama sınır içi not, modifiers) OLUŞTURULABİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{
      id: 'i1', name: 'Su', qty: 10, note: 'x'.repeat(300), option: 'Soğuk',
      modifiers: [{ name: 'Buzsuz', type: 'remove', priceDelta: 0 }, { name: 'Limonlu', type: 'extra', priceDelta: 10 }]
    }]
  })));
});

test('modifiers 10\'dan fazlaysa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  const modifiers = Array.from({ length: 11 }, (_, i) => ({ name: 'Mod' + i, type: 'extra' }));
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 1, modifiers }]
  })));
});

// ── Ürün içerikleri (grup + adet) ve tahmini teslim süresi ──
test('grup ve adet taşıyan içerikler + süre damgası OLUŞTURULABİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{
      id: 'i1', name: 'Cheeseburger', qty: 1, etaMin: 15, etaMax: 25,
      modifiers: [
        { name: 'Ekstra Peynir', type: 'extra', priceDelta: 20, qty: 3, group: 'Ekstralar' },
        { name: 'Soğansız', type: 'remove', priceDelta: 0 }
      ]
    }]
  })));
});

test('içerik adedi (qty) 10\'u aşarsa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Burger', qty: 1, modifiers: [{ name: 'Peynir', type: 'extra', qty: 99 }] }]
  })));
});

test('aşırı uzun grup adı REDDEDİLİR (doküman şişirme)', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Burger', qty: 1, modifiers: [{ name: 'Peynir', type: 'extra', group: 'g'.repeat(41) }] }]
  })));
});

test('uydurma süre değeri (24 saatten uzun / sayı olmayan) REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 1, etaMin: 5, etaMax: 99999 }]
  })));
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 1, etaMin: 'çok' }]
  })));
});

test('20 kalemin TAMAMI doğrulanır — 20. kalem geçersizse (qty>10) REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  const items = Array.from({ length: 19 }, (_, i) => ({ id: 'i' + i, name: 'Su', qty: 1 }));
  items.push({ id: 'i19', name: 'Kötü', qty: 999 });
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ room: '101', items })));
});

// ── Transfer'e özel yapılandırılmış alanlar (Nereden/Nereye/Tarih/Saat) ──
test('Transfer alanları (transferFrom/To/Date/Time) sınır içindeyse OLUŞTURULABİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{
      id: 'i1', name: 'VIP Transfer', qty: 1, option: 'Sprinter',
      transferFrom: 'Otel Lobisi', transferTo: 'Havalimanı', transferDate: '2026-08-01', transferTime: '14:30'
    }]
  })));
});

test('transferFrom 80 karakterden uzunsa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'VIP Transfer', qty: 1, transferFrom: 'x'.repeat(81) }]
  })));
});

test('transferDate 10 karakterden uzunsa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'VIP Transfer', qty: 1, transferDate: '2026-08-01-fazla' }]
  })));
});

test('transferTime 5 karakterden uzunsa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'VIP Transfer', qty: 1, transferTime: '14:30:00' }]
  })));
});

// ── Misafir artık siparişini DOĞRUDAN iptal edemez (yalnızca Cloud
//    Function üzerinden — bkz. cancelGuestOrder/cancelGuestOrderItem) ──
test('misafir kendi siparişini DOĞRUDAN .update({status:"cancelled"}) ile iptal EDEMEZ (yalnızca Cloud Function üzerinden)', async () => {
  const id = 'direct-cancel-test-order';
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'guestOrders', id), baseOrder({ room: '101' }));
  });
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(updateDoc(doc(db, 'guestOrders', id), { status: 'cancelled' }));
});

// ── QR talep akışı denetimi (operasyonel) ──────────────────────────────
// Misafirin gerçek istemcisinin gönderdiği TAM sipariş şekli kabul edilmeli
// (fiyat, ikon, katalog kimliği, statusLog vb.) — yeni kısıtlar meşru
// siparişi kırmamalı.
test('gerçek istemci şekli (fiyat, ikon, statusLog, toplam) OLUŞTURULABİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', guestName: 'Ayşe Yılmaz', itemCount: 1, total: 120, currency: '₺', showPrices: true,
    statusLog: [{ status: 'pending', at: 1, by: 'guest' }], createdAtMs: 1,
    items: [{ id: 'i0_x', catalogId: 'c1', name: 'Meyve Tabağı', category: 'Oda Servisi', icon: '🍎', department: 'Yiyecek & İçecek',
      price: 120, qty: 1, note: '', preferredTime: '', option: '', etaMin: 20, etaMax: 30, maxQty: 0, modifiers: [],
      transferFrom: '', transferTo: '', transferDate: '', transferTime: '', status: 'pending' }]
  })));
});

test('kalem önceden logId/resId taşıyorsa REDDEDİLİR (köprüyü atlatma / başka kaydı hedefleme)', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 1, logId: 'baska-bir-kayit' }]
  })));
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Transfer', qty: 1, resId: 'baska-rezervasyon' }]
  })));
});

test('kalem "pending" dışında bir durumla doğamaz', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Su', qty: 1, status: 'completed' }]
  })));
});

test('negatif / sayı olmayan fiyat REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Burger', qty: 1, price: -500 }]
  })));
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({
    room: '101', items: [{ id: 'i1', name: 'Burger', qty: 1, price: 'bedava' }]
  })));
});

test('sipariş kimlik/atama alanı (guestId, assignedTo) taşıyorsa REDDEDİLİR', async () => {
  const db = anonCtx(env, 'guest-1').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ room: '101', guestId: 'baska-misafir' })));
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ room: '101', assignedTo: 'personel-uid' })));
});

test('oda değişikliği: misafir başka odaya taşındıysa ESKİ odaya talep açılamaz', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc: d, setDoc: s } = require('firebase/firestore');
    // Doğrulama 305'te yapıldı, sonra resepsiyon misafiri 410'a taşıdı.
    await s(d(db, 'guestDirectory', 'guest-moved'), { tenantId: T, room: '410', status: 'in_house', name: 'Taşınan Misafir', birthDate: '1980-01-01', activeStayId: 'stay-moved', checkOut: '2099-01-01' });
    await s(d(db, 'verifiedGuestSessions', 'guest-5'), { tenantId: T, guestId: 'guest-moved', room: '305', stayId: 'stay-moved', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });
  });
  const db = anonCtx(env, 'guest-5').firestore();
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-5', guestId: 'guest-moved', stayId: 'stay-moved', room: '305' })));
  // Yeni odaya da (yeniden doğrulamadan) açılamaz — oturum 305'e bağlı.
  await assertFails(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-5', guestId: 'guest-moved', stayId: 'stay-moved', room: '410' })));
});

test('durum alanı hiç yazılmamış (eski/PMS) konaklayan kaydı talep açabilir — doğrulamayla tutarlı', async () => {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const { doc: d, setDoc: s } = require('firebase/firestore');
    await s(d(db, 'guestDirectory', 'guest-legacy'), { tenantId: T, room: '512', name: 'Eski Kayıt', birthDate: '1975-01-01', activeStayId: 'stay-legacy', checkOut: '2099-01-01' });
    await s(d(db, 'verifiedGuestSessions', 'guest-6'), { tenantId: T, guestId: 'guest-legacy', room: '512', stayId: 'stay-legacy', checkout: '2099-01-01', verifiedBy: 'birthDate', expiresAt: Timestamp.fromMillis(Date.now()+3600000) });
  });
  const db = anonCtx(env, 'guest-6').firestore();
  await assertSucceeds(addDoc(collection(db, 'guestOrders'), baseOrder({ sessionUid: 'guest-6', guestId: 'guest-legacy', stayId: 'stay-legacy', room: '512' })));
});

test('identity revision change immediately rejects stale QR session before trigger cleanup',async()=>{
 const guestId='guest-revision',stayId='stay-revision',uid='guest-revision-user';
 await env.withSecurityRulesDisabled(async ctx=>{
  const db=ctx.firestore();
  await setDoc(doc(db,'guestDirectory',guestId),{tenantId:T,room:'101',status:'in_house',activeStayId:stayId,checkOut:'2099-01-01',qrIdentityRevision:'revision-a',provider:'mews'});
  await setDoc(doc(db,'verifiedGuestSessions',uid),{tenantId:T,guestId,stayId,room:'101',checkout:'2099-01-01',verifiedBy:'birthDate',expiresAt:Timestamp.fromMillis(Date.now()+3600000),qrIdentityRevision:'revision-a'});
 });
 const db=anonCtx(env,uid).firestore();
 const order=baseOrder({guestId,stayId,sessionUid:uid});
 await assertSucceeds(addDoc(collection(db,'guestOrders'),order));
 await env.withSecurityRulesDisabled(async ctx=>{
  await updateDoc(doc(ctx.firestore(),'guestDirectory',guestId),{qrIdentityRevision:'revision-b'});
 });
 await assertFails(addDoc(collection(db,'guestOrders'),order));
 await assertFails(updateDoc(doc(db,'verifiedGuestSessions',uid),{qrIdentityRevision:'revision-b'}));
 await env.withSecurityRulesDisabled(async ctx=>{
  await updateDoc(doc(ctx.firestore(),'verifiedGuestSessions',uid),{qrIdentityRevision:'revision-b'});
 });
 await assertSucceeds(addDoc(collection(db,'guestOrders'),order));
});
