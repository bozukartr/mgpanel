/* Hotizy — Cloud Functions (tek codebase).
 *
 * Kapsam: misafir QR akışı (kimlik doğrulama, sipariş köprüsü, düzenleme/
 * iptal), bildirim fan-out'u, restoran adisyon işlemleri, PMS entegrasyonu,
 * kullanıcı/otel yönetimi ve bakım/göç görevleri.
 *
 * ONLINE ÖDEME KALDIRILDI: PayTR ve Lemon Squeezy entegrasyonları (6 fonksiyon
 * ve ilgili secret'lar) üründen çıkarıldı — abonelik tahsilatı artık çevrim
 * dışı yapılıyor. Operatör superadmin panelinden ödemeyi elle kaydediyor ve
 * abonelik bitiş tarihini elle uzatıyor.
 *
 * Sunucu sırları (istemci koduna asla inmez):
 *   firebase functions:secrets:set TENANT_SIG_SECRET
 *   firebase functions:secrets:set RESEND_API_KEY
 *   firebase functions:secrets:set PMS_CRED_ENC_KEY
 */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const { FieldValue, Timestamp, FieldPath } = require('firebase-admin/firestore');
const crypto = require('crypto');
const dns = require('dns').promises;

admin.initializeApp();
const db = admin.firestore();

// Cloudflare Worker'ın (cloudflare/hotizy-subdomain-proxy.js) gerçek gelen
// subdomain'i imzalamak için kullandığı paylaşılan sır — mintGuestClaim bu
// imzayı doğrular. Worker'daki Cloudflare secret ile AYNI değer olmalı.
//   firebase functions:secrets:set TENANT_SIG_SECRET
const TENANT_SIG_SECRET = defineSecret('TENANT_SIG_SECRET');

// Resend (e-posta gönderimi) — yeni bir teklif talebi geldiğinde bildirim
// e-postası göndermek için. Kurulum: docs/e-posta-bildirim-kurulum.md
//   firebase functions:secrets:set RESEND_API_KEY
const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

// Her otelin PMS API anahtarı/OAuth2 client secret'ı pmsConfig/{tenantId}'de
// saklanıyor — bu tek bir platform sırrı değil, otel başına farklı bir
// değer olduğundan defineSecret'a (deploy-zamanlı, tek değerli) doğrudan
// taşınamıyor. Bunun yerine bu TEK master anahtarla alan-seviyesinde
// (AES-256-GCM) şifrelenip Firestore'a öyle yazılıyor — bkz. pmsEncrypt/
// pmsDecrypt. Düz metin secret hiçbir zaman Firestore'a inmiyor.
//   firebase functions:secrets:set PMS_CRED_ENC_KEY
const PMS_CRED_ENC_KEY = defineSecret('PMS_CRED_ENC_KEY');

const REGION = 'us-central1';

// ─── Web Push fan-out ─────────────────────────────────────────────
// When an in-app notification is written, push it to the recipient's
// registered devices via FCM. Tokens live in `pushTokens` (doc id = token).
// Requires a deployed function; until then the in-app bell still works.
const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require('firebase-functions/v2/firestore');

exports.onNotificationCreate = onDocumentCreated(
  { document: 'notifications/{id}', region: REGION },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const n = snap.data() || {};
    if (!n.toUid) return;

    const tokensSnap = await db.collection('pushTokens').where('uid', '==', n.toUid).get();
    const tokens = tokensSnap.docs.map((d) => d.id);
    if (!tokens.length) return;

    const recordId = n.recordId || '';
    // App Shell rotaları (app.html#route) — eski bağımsız sayfalara (/panel.html,
    // /concierge.html) değil; böylece bildirim tıklayınca sabit header/nav korunur.
    const link = (n.type === 'guestOrder')
      ? '/app#concierge' + (recordId ? '?order=' + encodeURIComponent(recordId) : '')
      : (n.type === 'passwordReset')
      // Admin paneli App Shell'in DIŞINDA ayrı bir sayfa; app#admin
      // diye bir shell rotası yok (varsayılan rotaya düşüyordu).
      ? '/admin#users'
      : '/app#kayitlar' + (recordId ? '?open=' + encodeURIComponent(recordId) : '');
    const message = {
      notification: { title: n.title || 'Hotizy', body: n.body || '' },
      data: {
        recordId: recordId,
        type: n.type || 'request',
        url: link
      },
      webpush: {
        notification: { icon: '/logo.png', badge: '/logo.png' },
        fcmOptions: { link: link }
      },
      tokens
    };

    try {
      const resp = await admin.messaging().sendEachForMulticast(message);
      // Prune tokens that are no longer valid so the collection stays clean.
      const stale = [];
      resp.responses.forEach((r, i) => {
        if (!r.success) {
          const code = r.error && r.error.code;
          if (code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token') {
            stale.push(tokens[i]);
          }
        }
      });
      await Promise.all(stale.map((t) => db.collection('pushTokens').doc(t).delete().catch(() => {})));
    } catch (e) {
      console.error('push send failed', e);
    }
  }
);

// ─── New guest order → notify the hotel's staff ───────────────────
// A guest (anonymous) creates a guestOrder; they cannot write notifications,
// so this trigger fans out an in-app notification to every staff member of the
// tenant. That makes the bell light up in the persistent App Shell (no matter
// which tab is open) AND triggers onNotificationCreate for a web-push.
// Aynı misafir oturumundan 10 dakikada en fazla 6 talep (istemci zaten
// gönderimler arasında 60 sn bekletiyor; gerçek kullanım bunun çok altında).
const GUEST_ORDER_WINDOW_MS = 10 * 60 * 1000;
const GUEST_ORDER_MAX_PER_WINDOW = 6;
exports.onGuestOrderCreate = onDocumentCreated(
  // retry: platform bu olayı hata/zaman aşımı durumunda YENİDEN dener.
  // Eskiden kapalıydı: köprü veya bildirim adımı zaman aşımına uğrarsa
  // misafirin talebi personele HİÇ ulaşmıyor ve bir daha denenmiyordu.
  // Güvenli, çünkü tüm yazımlar idempotent: guestLogs/reservations
  // deterministik kimlikli (qr_{orderId}_{itemId}, order-bridge.js) ve
  // bildirimler de deterministik kimlikli merge yazımı (notifId) —
  // yeniden çalışma mükerrer kayıt/bildirim üretmez. (Mükerrer PUSH da
  // oluşmaz: aynı kimliğe yeniden yazım 'update' sayılır, push'u tetikleyen
  // onNotificationCreate ise yalnızca 'create'te çalışır.)
  // Not: köprü/bildirim adımları kendi try/catch'leri içinde olduğundan
  // yeniden deneme yalnızca GERÇEK bir çökme/zaman aşımında devreye girer —
  // yani kalıcı bir hatada 24 saatlik deneme döngüsüne girme riski düşük.
  { document: 'guestOrders/{id}', region: REGION, retry: true },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const o = snap.data() || {};
    if ((o.status || 'pending') !== 'pending') return;
    const tenantId = o.tenantId;
    if (!tenantId) return; // etiketsiz sipariş — hangi otele ait bilinmiyor, bildirim gönderme (fail-closed)
    const room = String(o.room || '').trim();
    const items = Array.isArray(o.items) ? o.items : [];
    const count = items.length;

    // Sunucu tarafı hız sınırı. İstemcideki 60 sn bekleme yalnızca arayüzdeydi:
    // doğrulanmış bir oturum Firestore'a doğrudan yazarak dakikada yüzlerce
    // talep açabilir, her biri TÜM personele push bildirimi + oda kaydı
    // üretirdi. Aynı oturumdan pencere içinde sınırı aşan talep köprülenmez,
    // bildirim gönderilmez; misafir nedenini görür (iptal + açıklama).
    // Yeniden denemede (retry) sipariş artık 'pending' olmadığından yukarıdaki
    // kontrol zaten çıkar — idempotent.
    const sessionUid = String(o.sessionUid || '');
    if (sessionUid) {
      try {
        const since = Date.now() - GUEST_ORDER_WINDOW_MS;
        const mine = await db.collection('guestOrders')
          .where('sessionUid', '==', sessionUid).where('tenantId', '==', tenantId).get();
        const recent = mine.docs.filter((d) => {
          const x = d.data() || {};
          if (x.throttled || x.stayId !== o.stayId || x.guestId !== o.guestId) return false;
          const t = (x.createdAt && x.createdAt.toMillis) ? x.createdAt.toMillis() : (Number(x.createdAtMs) || 0);
          return t >= since;
        }).length;
        if (recent > GUEST_ORDER_MAX_PER_WINDOW) {
          console.warn('guest order throttled', { tenantId, recent });
          await snap.ref.update({
            status: 'cancelled', throttled: true,
            cancelReason: 'Kısa sürede çok sayıda talep gönderildi. Acil bir durum varsa lütfen resepsiyonu arayın.',
            items: items.map((it) => Object.assign({}, it, { status: 'cancelled' })),
            updatedAt: FieldValue.serverTimestamp()
          });
          return;
        }
      } catch (e) { console.error('guest order throttle check failed', e); /* kontrol yapılamazsa talep normal akar */ }
    }

    // Kimlik (kimlik migrasyonu): anonim misafir istemcisi guestDirectory'yi
    // okuyamaz (kurallar personele kilitli), bu yüzden guestId/stayId sipariş
    // OLUŞTURULURKEN eklenemiyor — burada, Admin SDK ile sunucu tarafında
    // odadaki konaklayan misafire çözülüp siparişe damgalanır. Oda o an bir
    // in_house misafire çözülemiyorsa damgalanmaz; backfill/inceleme kuyruğu
    // sonradan ele alır (asla tahmin edilmez).
    let stamped = { guestId: o.guestId || '', stayId: o.stayId || '', guestName: o.guestName || '' };
    if (room && !o.guestId) {
      try {
        const occSnap = await db.collection('guestDirectory')
          .where('tenantId', '==', tenantId).where('status', '==', 'in_house').get();
        const roomKey = room.toLowerCase();
        const matches = occSnap.docs.filter((d) =>
          String((d.data() || {}).room || '').trim().toLowerCase() === roomKey);
        if (matches.length === 1) { // tek eşleşme — belirsizlikte damgalama yok
          const occ = matches[0];
          const upd = { guestId: occ.id };
          const activeStayId = (occ.data() || {}).activeStayId;
          if (activeStayId) upd.stayId = activeStayId;
          await snap.ref.update(upd);
          // Ad dizinden (kanonik) alınır; misafirin cihazından gelen ad
          // yalnızca yedektir — istemci alanı serbestçe yazılabiliyordu.
          stamped = { guestId: occ.id, stayId: activeStayId || '', guestName: String((occ.data() || {}).name || '').trim() || stamped.guestName };
        }
      } catch (e) { console.error('guest order identity stamp failed', e); }
    }

    // QR → Misafir Kayıtları köprüsü: SİPARİŞ GELDİĞİ ANDA kalem başına
    // guestLogs 'talep' kaydı açılır (istemci köprüsüyle aynı şema; logId
    // kalemlere geri yazılır — çekmecenin mevcut güncelleme yolu bozulmaz).
    // Böylece üstlenme/çözüm süreleri misafirin talep ETTİĞİ andan ölçülür;
    // SLA/eskalasyon/performans QR talepleri için de çalışır. Deterministik
    // kimlik (qr_{orderId}_{itemId}) → yeniden tetiklenme mükerrer üretmez.
    let conciergeResNames = [];
    // Köprünün ÇÖZÜMLEDİĞİ departmanları taşıyan kalemler — departman-hedefli
    // bildirim bunları kullanır (kalemin ham `department` alanı boş olabilir,
    // asıl departman kategoriye göre burada belirlenir).
    let bridgedItems = [];
    try {
      const extra = { guestId: stamped.guestId, stayId: stamped.stayId, guestName: stamped.guestName };
      const oWithName = Object.assign({}, o, { guestName: stamped.guestName });
      // 1) Normal kalemler → guestLogs (concierge kalemleri burada atlanır)
      const bridge = orderBridge.buildOrderLogDocs(oWithName, event.params.id, extra);
      // Çözümlenmiş departmanı orijinal kalemin adı/adediyle eşleştir
      // (guestLogs.complaint tam biçimlendirilmiş metindir, bildirim gövdesi
      // için kalemin sade adı kullanılır).
      bridgedItems = bridge.docs.map((d) => {
        const src = items.filter((x) => String((x && x.id) || '') === String(d.data.itemId))[0] || {};
        return { department: d.data.department, name: src.name || '', qty: Number(src.qty) || 1 };
      });
      // 2) Concierge kalemleri → reservations (Pending) — Concierge panelinde
      //    "Bekleyen" olarak doğar; normal talep akışına girmez.
      const resBridge = orderBridge.buildOrderReservationDocs(
        Object.assign({}, oWithName, { items: bridge.items }), event.params.id, extra);
      if (bridge.docs.length || resBridge.docs.length) {
        const lb = db.batch();
        bridge.docs.forEach((d) => lb.set(
          db.collection('guestLogs').doc(d.id),
          Object.assign({}, d.data, { createdAt: FieldValue.serverTimestamp() }),
          { merge: true }
        ));
        resBridge.docs.forEach((d) => lb.set(
          db.collection('reservations').doc(d.id),
          Object.assign({}, d.data, { createdAt: FieldValue.serverTimestamp() }),
          { merge: true }
        ));
        lb.update(snap.ref, { items: resBridge.items });
        await lb.commit();
        conciergeResNames = resBridge.docs.map((d) => d.data.resName).filter(Boolean);
      }
    } catch (e) {
      console.error('order→log/res bridge failed', e);
      // Köprü başarısız olursa kalemler asla logId/resId almaz — personel bu
      // talebi HİÇBİR yerde göremez, misafirin sonraki düzenleme/iptal
      // çağrıları (resId/logId yok) sessizce "başarılı" döner ama hiçbir
      // gerçek kayda dokunmaz (bkz. QR Concierge denetimi). Otomatik yeniden
      // deneme yok (kapsam dışı) ama en azından Firestore'da görünür bir
      // bayrak bırakılır ki operasyon/destek ekibi sorguyla tespit edebilsin.
      try {
        await snap.ref.update({ bridgeError: true, bridgeErrorAt: FieldValue.serverTimestamp() });
      } catch (e2) { console.error('bridge error flag write also failed', e2); }
    }

    // Bildirimler İDEMPOTENT yazılır: kimlik sipariş+alıcı+bildirim-türünden
    // türetilir (auto-id DEĞİL). Cloud Functions tetikleyicileri "en az bir
    // kez" çalışır — bir retry (ör. yukarıdaki köprü adımından sonra zaman
    // aşımı) aynı ID'yi merge ile üzerine yazar, kişi başı mükerrer bildirim
    // ASLA oluşmaz. targetedUids: departman-özel bildirim alan kişiler genel
    // yayından da AYRICA bildirim almasın diye (aynı sipariş için iki kez
    // rahatsız edilmesinler) toplanır.
    const targetedUids = new Set();
    const notifId = (kind, uid) => 'qr_' + event.params.id + '_' + kind + '_' + uid;

    // Otelin bildirim ayarları — TÜM bildirim bloklarından ÖNCE okunur.
    // DENETİM DÜZELTMESİ: eskiden bu okuma Concierge/F&B bloklarından SONRA
    // yapılıyordu, dolayısıyla "misafir talebi bildirimini kapat" ayarı o iki
    // departmanı hiç susturmuyordu (ayar yarım çalışıyordu).
    let cfg = {};
    try { const c = await db.collection('notifyConfig').doc(tenantId).get(); if (c.exists) cfg = c.data() || {}; } catch (e) { /* varsayılanlarla devam */ }
    if (cfg.guestOrderEnabled === false) return; // operatör bildirimi kapatmış

    let staffAll = null;
    const loadStaff = async () => {
      staffAll = staffAll || await db.collection('systemUsers').where('tenantId', '==', tenantId).get();
      return staffAll;
    };
    // Bir alıcı kümesine bildirim yazar. targetedUids YALNIZCA commit
    // BAŞARILI olduktan sonra doldurulur — eskiden döngü içinde ekleniyordu,
    // dolayısıyla commit hata alırsa o personel hem departman bildirimini
    // alamıyor hem de genel yayından dışlanıyordu (hiç haber alamıyordu).
    const notifyGroup = async (recips, kind, title, body) => {
      if (!recips.length) return;
      const nb = db.batch();
      recips.forEach((d) => {
        nb.set(db.collection('notifications').doc(notifId(kind, d.id)), {
          tenantId, toUid: d.id, toUsername: (d.data() || {}).username || '',
          fromUid: 'system', fromUsername: 'QR-Misafir',
          title, body, recordId: event.params.id, type: 'guestOrder', read: false,
          createdAt: FieldValue.serverTimestamp()
        }, { merge: true });
      });
      await nb.commit();
      recips.forEach((d) => targetedUids.add(d.id));
    };

    // Concierge talebi bildirimi: Concierge departmanı personeline; o
    // departman yoksa Ön Büro/Front Office/Resepsiyon personeline düşer.
    if (conciergeResNames.length) {
      try {
        await loadStaff();
        const deptOf = (d) => String((d.data() || {}).department || '').toLocaleLowerCase('tr-TR');
        let recips = staffAll.docs.filter((d) => /concierge|konsiyerj/.test(deptOf(d)));
        if (!recips.length) recips = staffAll.docs.filter((d) => /ön ?büro|onburo|front|resepsiyon/.test(deptOf(d)));
        const title = '🛎️ Yeni Concierge talebi' + (room ? ' · Oda ' + room : '');
        const body = conciergeResNames.slice(0, 3).join(', ')
          + (conciergeResNames.length > 3 ? ' +' + (conciergeResNames.length - 3) : '')
          + (stamped.guestName ? ' — ' + stamped.guestName : '');
        await notifyGroup(recips, 'concierge', title, body);
      } catch (e) { console.error('concierge notify failed', e); }
    }

    // Departman-hedefli bildirim — TÜM departmanlar için.
    // DENETİM DÜZELTMESİ: eskiden yalnızca Concierge ve F&B'nin hedefli bloğu
    // vardı; Kat Hizmetleri/Teknik/Ön Büro talepleri SADECE genel yayına
    // kalıyordu. Sonuç: (a) ilgili departman "sana özel" bir uyarı almıyordu,
    // (b) otel "yalnızca yönetici" ayarını seçtiyse o personel HİÇ bildirim
    // almıyordu. Artık köprünün ÇÖZÜMLEDİĞİ departman (guestLogs.department,
    // eşanlamlı tablosuyla eşleştirilir) üzerinden hedefleme yapılır.
    try {
      const byDept = new Map(); // departman → kalem adları
      bridgedItems.forEach((it) => {
        const dep = String((it && it.department) || '').trim();
        if (!dep) return; // departmansız kalem yalnızca genel yayına kalır
        if (!byDept.has(dep)) byDept.set(dep, []);
        byDept.get(dep).push(String((it && it.name) || '').trim() + (it && it.qty > 1 ? ' x' + it.qty : ''));
      });
      if (byDept.size) {
        await loadStaff();
        for (const [dep, names] of byDept) {
          const recips = staffAll.docs.filter((d) =>
            !targetedUids.has(d.id) && orderBridge.sameDept((d.data() || {}).department, dep));
          const title = '📋 ' + dep + ' talebi' + (room ? ' · Oda ' + room : '');
          let body = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
          if (stamped.guestName) body += ' — ' + stamped.guestName;
          await notifyGroup(recips, 'dept_' + orderBridge.safeId(dep), title, body);
        }
      }
    } catch (e) { console.error('department notify failed', e); }

    // F&B (oda servisi) siparişi bildirimi: yalnızca F&B/mutfak personeline —
    // aksi halde her oda servisi siparişinde temizlik/teknik/resepsiyon dahil
    // TÜM personel rahatsız edilirdi (denetimde tespit edilen boşluk).
    const fnbItems = items.filter((it) => orderBridge.isFnbItem(it));
    if (fnbItems.length) {
      try {
        await loadStaff();
        const deptOf = (d) => String((d.data() || {}).department || '').toLocaleLowerCase('tr-TR');
        // Yukarıdaki departman-hedefli blokta zaten bildirim alanlar hariç
        // tutulur (aynı sipariş için iki kez rahatsız edilmesinler).
        const recips = staffAll.docs.filter((d) =>
          !targetedUids.has(d.id) && /yiyecek|i̇çecek|icecek|içecek|food|beverage|f&b|mutfak/.test(deptOf(d)));
        const names = fnbItems.map((it) => String((it && it.name) || '').trim() + (it && it.qty > 1 ? ' x' + it.qty : '')).filter(Boolean);
        const title = '🍽️ Yeni oda servisi siparişi' + (room ? ' · Oda ' + room : '');
        let body = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
        if (stamped.guestName) body += ' — ' + stamped.guestName;
        await notifyGroup(recips, 'fnb', title, body);
      } catch (e) { console.error('fnb notify failed', e); }
    }

    // Genel yayın: yukarıdaki hedefli bloklardan hiçbirini almamış personel.
    // (cfg zaten yukarıda, tüm bloklardan ÖNCE okundu.)
    const staffSnap = staffAll || await db.collection('systemUsers').where('tenantId', '==', tenantId).get();
    if (staffSnap.empty) return;
    let recipients = staffSnap.docs;
    if (cfg.guestOrderRecipients === 'managers') {
      recipients = recipients.filter((d) => {
        const r = String((d.data() || {}).role || '').toLowerCase();
        return r === 'admin' || r === 'manager';
      });
    }
    // Departman-hedefli bildirim (Concierge/F&B/ilgili departman) zaten alan
    // personel genel yayından hariç tutulur — aynı sipariş için iki kez
    // bildirim gitmez.
    recipients = recipients.filter((d) => !targetedUids.has(d.id));
    if (!recipients.length) return;

    const title = (cfg.guestOrderTitle && String(cfg.guestOrderTitle).trim()) || '🛎️ Yeni misafir talebi';
    // İçerik: talep edilen ürün adları (ör. "Havlu x2, Su, Kahvaltı"). Ayar
    // kapalıysa yalnızca adet ("3 talep"). Push gövdesi için makul uzunlukta kırp.
    const showItems = cfg.guestOrderShowItems !== false;
    let detail = '';
    if (showItems && count) {
      const names = items
        .map((it) => String((it && it.name) || '').trim() + (it && it.qty > 1 ? ' x' + it.qty : ''))
        .filter((s) => s);
      detail = names.join(', ');
      if (detail.length > 120) detail = detail.slice(0, 117) + '…';
    } else if (count) {
      detail = count + ' talep';
    }
    const body = (room ? 'Oda ' + room : 'Misafir') + (detail ? ' · ' + detail : '');

    const batch = db.batch();
    recipients.forEach((doc) => {
      const ref = db.collection('notifications').doc(notifId('general', doc.id));
      batch.set(ref, {
        toUid: doc.id,
        toUsername: (doc.data() || {}).username || '',
        title: title,
        body: body,
        recordId: event.params.id,
        type: 'guestOrder',
        fromUid: 'system',
        fromUsername: 'Misafir',
        tenantId: tenantId,
        read: false,
        createdAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    try { await batch.commit(); } catch (e) { console.error('guest order notify failed', e); }
  }
);

// ── QR Concierge rezervasyonu → sipariş kalemi durum senkronu ─────
// Concierge personeli QR kaynaklı rezervasyonu Onaylı/İptal yapınca
// misafirin sipariş kalemine geri yansıtılır: misafir kendi ekranında
// talebinin "Onaylandı" olduğunu canlı görür (rezervasyon koleksiyonunu
// anonim misafir okuyamaz — durumun misafire görünen tek kaynağı sipariş).
exports.onReservationUpdate = onDocumentUpdated(
  // retry: durum senkronu misafirin ekranına yansıyan tek kaynak — bir
  // hata/zaman aşımında yeniden denenmezse misafir personelin onayını/
  // iptalini hiç görmezdi. Yazım idempotent (aynı durumu tekrar yazmak
  // sonucu değiştirmez).
  { document: 'reservations/{id}', region: REGION, retry: true },
  async (event) => {
    const before = event.data && event.data.before ? event.data.before.data() : null;
    const after = event.data && event.data.after ? event.data.after.data() : null;
    if (!before || !after) return;
    if (after.source !== 'guest-order' || !after.orderId || !after.itemId) return;

    // 'Pending' MAP'te YOKTU — personel yanlışlıkla Onayladığı bir
    // rezervasyonu Pending'e geri alırsa misafir ekranı 'confirmed'de donup
    // kalıyordu. 'Done' artık CANLI: concierge.js'e "Tamamlandı" aksiyonu
    // eklendi (transfer gerçekleştikten sonra kayıt kapanabilsin ve misafir
    // değerlendirme yapabilsin).
    const MAP = { Pending: 'pending', Confirmed: 'confirmed', Cancelled: 'cancelled', Done: 'completed' };
    const next = MAP[after.status];

    // DENETİM DÜZELTMESİ — DETAY SENKRONU:
    // Eskiden burada `if (before.status === after.status) return;` vardı, yani
    // personel panelde transferin SAATİNİ/YERİNİ/ARACINI değiştirdiğinde
    // misafire HİÇBİR ŞEY ulaşmıyordu; misafirin ekranı gönderim anında
    // donmuş eski değeri göstermeye devam ediyor, misafir yanlış saatte
    // lobide bekliyordu. Artık durum DEĞİŞMESE DE ilgili alanlar kaleme
    // yansıtılır.
    const DETAIL = [
      ['date', 'transferDate', 10],
      ['time', 'transferTime', 5],
      ['from', 'transferFrom', 80],
      ['to', 'transferTo', 80],
      ['vehicle', 'option', 60]
    ];
    const detailChanged = DETAIL.some(([f]) => String(before[f] || '') !== String(after[f] || ''));
    const statusChanged = before.status !== after.status;
    if (!statusChanged && !detailChanged) return;
    if (statusChanged && !next) return; // tanınmayan durum — dokunma

    const oRef = db.collection('guestOrders').doc(after.orderId);
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(oRef);
        if (!snap.exists) return;
        const o = snap.data() || {};
        if (o.status === 'cancelled') return;
        const items = (Array.isArray(o.items) ? o.items : []).map((it) => {
          if (!it || it.id !== after.itemId) return it;
          const patched = Object.assign({}, it);
          // Durum: final durumdan geri dönülmez.
          if (statusChanged && next && it.status !== 'completed' && it.status !== 'cancelled') {
            patched.status = next;
            // Personel iptal nedeni girdiyse (concierge.js zorunlu-neden
            // promptu) KALEM-seviyesinde taşı — sipariş-seviyesi
            // o.cancelReason guest-orders.js'in AYRI toplu-iptal akışından
            // gelir, karıştırılmaz.
            if (next === 'cancelled' && after.cancelReason) {
              patched.cancelReason = String(after.cancelReason).slice(0, 300);
            }
          }
          // Detaylar: personel panelde değiştirdiyse misafirin gördüğü
          // alanlara yansıt. İptal/tamamlanmış kalemde artık anlamsız.
          if (detailChanged && it.status !== 'cancelled') {
            DETAIL.forEach(([resField, itemField, max]) => {
              const v = after[resField];
              if (v !== undefined && v !== null) patched[itemField] = String(v).slice(0, max);
            });
            patched.staffUpdatedAt = FieldValue.serverTimestamp();
          }
          return patched;
        });
        // Sipariş-seviyesi rollup: PAYLAŞILAN yardımcı kullanılır.
        // Eskiden burada yerel bir kopya vardı ve `allCancelled` dalı YOKTU —
        // tek kalemli bir Concierge talebi personel tarafından iptal edilince
        // `items.every(done)` true oluyor ve sipariş 'completed' damgalanıyordu:
        // misafir 🎉 "Talebiniz tamamlandı. Teşekkürler!" görüyordu. Artık
        // rollupOrderStatus (allCancelled → 'cancelled') kullanılıyor.
        const rolled = rollupOrderStatus(items, o.status || 'pending');
        // rollupOrderStatus yalnızca "hepsi bitti/iptal" durumlarını çevirir;
        // "hepsi ele alındı ama henüz bitmedi" (pending → confirmed) yükselişi
        // burada korunur.
        const settled = (s) => s === 'completed' || s === 'cancelled' || s === 'confirmed' || s === 'in_progress';
        let status = rolled;
        if (status === 'pending' && items.length && items.every((it) => settled(it.status))) status = 'confirmed';
        tx.update(oRef, { items, status, updatedAt: FieldValue.serverTimestamp() });
      });
    } catch (e) { console.error('reservation→order sync failed', e); }
  }
);

// ── Yeni teklif talebi → e-posta bildirimi ──────────────────────────
// hotizy.com'daki "Teklif Al" formu quoteRequests'e bir doküman yazınca
// (bkz. firestore.rules — herkese açık, alan-sınırlı create) platform
// operatörüne Resend üzerinden bir e-posta gönderilir. Firebase'in kendisi
// e-posta göndermiyor — Resend'in HTTP API'si kullanılıyor. Kurulum:
// docs/e-posta-bildirim-kurulum.md. RESEND_API_KEY henüz tanımlı değilse
// sessizce atlanır (quoteRequests yazımı hiçbir zaman buna bağımlı değil —
// süperadmin paneli e-postadan bağımsız olarak zaten canlı listeliyor).
const QUOTE_NOTIFY_EMAIL = 'bu.gol@outlook.com';
const QUOTE_NOTIFY_FROM = 'Hotizy <bildirim@hotizy.com>'; // hotizy.com Resend'de doğrulandı — artık herhangi bir alıcıya gönderilebilir

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

exports.onQuoteRequestCreate = onDocumentCreated(
  { document: 'quoteRequests/{id}', region: REGION, secrets: [RESEND_API_KEY] },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const apiKey = RESEND_API_KEY.value();
    if (!apiKey) return; // henüz yapılandırılmadı — bkz. docs/e-posta-bildirim-kurulum.md

    const q = snap.data() || {};
    const subject = 'Yeni teklif talebi — ' + (q.hotel || q.name || 'İsimsiz');
    const html = `
      <div style="font-family:Arial,sans-serif;max-width:520px;">
        <h2 style="margin:0 0 14px;">Yeni Teklif Talebi</h2>
        <table style="border-collapse:collapse;width:100%;font-size:14px;">
          <tr><td style="color:#666;padding:4px 10px 4px 0;">Otel</td><td><b>${escapeHtml(q.hotel || '—')}</b></td></tr>
          <tr><td style="color:#666;padding:4px 10px 4px 0;">Yetkili</td><td>${escapeHtml(q.name || '—')}</td></tr>
          <tr><td style="color:#666;padding:4px 10px 4px 0;">E-posta</td><td>${escapeHtml(q.email || '—')}</td></tr>
          <tr><td style="color:#666;padding:4px 10px 4px 0;">Telefon</td><td>${escapeHtml(q.phone || '—')}</td></tr>
          <tr><td style="color:#666;padding:4px 10px 4px 0;">Oda sayısı</td><td>${escapeHtml(q.rooms || '—')}</td></tr>
          <tr><td style="color:#666;padding:4px 10px 4px 0;">Otel sayısı</td><td>${escapeHtml(q.hotels || '—')}</td></tr>
        </table>
        <p style="color:#666;margin:16px 0 4px;">Mesaj</p>
        <div style="white-space:pre-wrap;border:1px solid #e6eaf2;border-radius:8px;padding:12px;font-size:14px;">${escapeHtml(q.message || '(yok)')}</div>
        <p style="color:#999;font-size:12px;margin-top:18px;">Süperadmin panelinden görüntüleyip yanıtlayın: https://hotizy.com/superadmin</p>
      </div>`;

    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: QUOTE_NOTIFY_FROM, to: [QUOTE_NOTIFY_EMAIL], subject, html })
      });
      if (!resp.ok) console.error('quote email send failed', resp.status, await resp.text().catch(() => ''));
    } catch (e) {
      console.error('quote email send error', e);
    }
  }
);

// ═══════════════════════════════════════════════════════════════════
// PMS INTEGRATION
// Per-hotel PMS config lives in pmsConfig/{tenantId} (superadmin-only via
// rules; the function reads it with the Admin SDK). Guest lookups are
// proxied here so the hotel's credentials never reach the browser and CORS
// is never an issue. Providers: 'mock' (demo, always works) and 'generic'
// (configurable REST adapter). 'generic' supports two auth shapes:
//   - authType 'apikey' (default, back-compat): static header (ör. otelin
//     verdiği sabit bir API anahtarı).
//   - authType 'oauth2': OAuth2 client-credentials akışı (ör. Oracle OPERA
//     Cloud/OHIP gibi süreli token isteyen sistemler) — token alınır,
//     süresine kadar önbelleklenir, süresi dolunca otomatik yenilenir.
// cfg.extraHeaders, sağlayıcının gerektirdiği sabit ek header'lar içindir
// (ör. OPERA'nın x-app-key'i) — auth türünden bağımsız, her zaman eklenir.
//
// Yalnızca OKUMA: bu adaptör hiçbir zaman PMS'e yazmaz (rezervasyon
// oluşturma/iptal yok) — kasıtlı bir kapsam sınırı, bkz. superadmin.js.
// ═══════════════════════════════════════════════════════════════════

// PMS okuma adaptörünün çekirdeği (URL kurma, kimlik doğrulama, OAuth2,
// yanıt okuma, alan eşleme, demo veri) functions/pms-core.js'te — ağ, SSRF
// denetimi, şifre çözme ve token önbelleği buradan enjekte edilir. Böylece
// çekirdek gerçek bir PMS olmadan, sahte bir PMS sunucusuna karşı uçtan uca
// test edilebiliyor (tests/pms-core.test.js).
const pmsCore = require('./pms-core');

// Alan-seviyesi şifreleme (AES-256-GCM) — pmsConfig.apiKey / oauth2.clientSecret /
// extraHeaders.* artık DÜZ METİN değil, bu master anahtarla (PMS_CRED_ENC_KEY)
// şifrelenmiş saklanır. Saf şifreleme mantığı functions/pms-crypto.js'de —
// saf birim testleriyle (tests/pms-crypto.test.js) doğrulanabilir.
const pmsCrypto = require('./pms-crypto');
function pmsEncrypt(plaintext) { return pmsCrypto.encrypt(plaintext, PMS_CRED_ENC_KEY.value()); }
function pmsDecrypt(blob) { return pmsCrypto.decrypt(blob, PMS_CRED_ENC_KEY.value()); }

// SSRF savunması (baseUrl/tokenUrl doğrulaması) — saf mantık functions/
// pms-ssrf-guard.js'de (bkz. tests/pms-ssrf-guard.test.js). DNS çözümleyici
// burada (gerçek dns.promises.lookup ile) enjekte edilir; HttpsError'a
// çeviren ince bir sarmalayıcı.
const pmsSsrfGuard = require('./pms-ssrf-guard');
async function assertSafeOutboundUrl(urlStr, label) {
  try {
    await pmsSsrfGuard.assertSafeOutboundUrl(urlStr, label,
      async (hostname) => (await dns.lookup(hostname, { all: true })).map((r) => r.address));
  } catch (e) {
    throw new HttpsError(e.code || 'invalid-argument', e.message);
  }
}

// PMS başarısızlıklarını yapılandırılmış şekilde logla — önceden yalnızca
// istemcinin genel bir catch'e düşmesiyle her şey sessizce kayboluyordu, ne
// personel ne süperadmin arızayı fark edebiliyordu. tenantId varsa (gerçek
// personel araması) mevcut errorLogs koleksiyonuna da yazılır — süperadmin
// panelinin "Hatalar" sekmesinde diğer istemci hatalarıyla birlikte görünür.
// GÜVENLİK DÜZELTMESİ (minör bilgi sızıntısı): otel admin'i errorLogs'u
// okuyabiliyor ama pmsConfig'i (baseUrl dahil) OKUYAMIYOR (yalnızca
// superadmin) — fetch hata mesajları (ör. DNS/ECONNREFUSED metinleri) hedef
// URL/hostname'i içerdiğinden, admin normalde erişemediği PMS altyapı
// bilgisini hata metninden dolaylı görebiliyordu (bkz. operasyonel denetim).
// Tam mesaj yalnızca console.error'a (Cloud Logging — yalnızca platform
// operatörü erişir) gider; errorLogs'a (tenant admin okuyabilir) yazılan
// kopyada URL/hostname benzeri alt dizeler kırpılır.
function redactHostInfo(msg) {
  return String(msg || '')
    .replace(/https?:\/\/[^\s'"]+/gi, '[url gizlendi]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, '[host gizlendi]');
}
function logPmsFailure(tenantId, route, err) {
  const message = String((err && err.message) || err || 'bilinmeyen hata').slice(0, 500);
  console.error('[PMS]', route, tenantId || '(tenantsız/test)', message);
  if (!tenantId) return;
  db.collection('errorLogs').add({
    tenantId, level: 'error', message: redactHostInfo(message).slice(0, 500), stack: '', route, context: null,
    uid: null, username: 'PMS', userAgent: 'cloud-function',
    createdAt: FieldValue.serverTimestamp()
  }).catch(() => {});
}

// OAuth2 token önbelleği: bellek (sıcak instance) + `pmsOAuthCache/{tenantId}`
// (soğuk başlangıçlar arası; firestore.rules: deny-all — canlı bearer token'ı
// hiçbir client, superadmin dahil, okuyamaz). Kayıt {token, expiresAt, fp}:
// fp kimlik bilgilerinin özetidir, bilgiler değişince eski token kullanılmaz.
// Süperadmin testi (kaydedilmemiş form değerleri) yalnızca bellekte, otelin
// canlı önbelleğinden AYRI bir anahtarla tutulur.
const oauthMemCache = new Map();
function pmsTokenCache(tenantId, persist) {
  const key = persist && tenantId ? tenantId : '_test';
  return {
    async get() {
      const m = oauthMemCache.get(key);
      if (m && m.expiresAt > Date.now()) return m;
      if (persist && tenantId) {
        try {
          const snap = await db.collection('pmsOAuthCache').doc(tenantId).get();
          if (snap.exists) { const c = snap.data(); oauthMemCache.set(key, c); return c; }
        } catch (e) { /* önbellek okunamadı — taze token alınır */ }
      }
      return null;
    },
    async set(v) {
      oauthMemCache.set(key, v);
      if (persist && tenantId) db.collection('pmsOAuthCache').doc(tenantId).set(v).catch(() => {});
    }
  };
}

// Kaydedilmiş (ya da süperadmin testinde form) yapılandırmasıyla arama.
// opts.test: kısa sorgu hata verir + yanıt yapısı teşhisi döner; token
// otelin canlı önbelleğine yazılmaz.
async function pmsRunLookup(cfg, query, tenantId, opts) {
  opts = opts || {};
  const deps = {
    fetch: (url, init) => fetch(url, init),
    assertSafeUrl: assertSafeOutboundUrl,
    decrypt: pmsDecrypt,
    tokenCache: pmsTokenCache(tenantId, !opts.test),
    mewsTenantId: opts.test ? null : tenantId,
    throttleStore: require('./pms-mews-throttle').createThrottleStore(db)
  };
  try {
    return await pmsCore.runLookup(cfg, query, deps, { diagnose: !!opts.test });
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    if (e && e.isPmsError) throw new HttpsError(e.code, e.message);
    throw new HttpsError('unavailable', 'PMS bağlantısı başarısız: ' + ((e && e.message) || 'bilinmeyen hata'));
  }
}

// Hız sınırlama: mevcut _rateLimits deseni (getGuestName/fnbLoginGate'te
// olduğu gibi) — önceden pmsLookup'ta hiç yoktu. İki ayrı pencereli sayaç:
// tek bir personel hesabı (ele geçirilmişse) VE otelin tamamı (tüm personel
// toplamda) için — ikisi de otelin gerçek PMS API kotasını/maliyetini
// tüketebilecek toplu aramaya karşı (bkz. güvenlik denetimi).
const PMS_RATE_MAX_UID = 30;      // bir kullanıcı, pencere başına en fazla 30 arama
const PMS_RATE_MAX_TENANT = 90;   // bir otelin tüm personeli toplamda, pencere başına en fazla 90 arama

// Hotel users call this while typing a guest name / room number.
exports.pmsLookup = onCall({ region: REGION, timeoutSeconds: 20, secrets: [PMS_CRED_ENC_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const uid = request.auth.uid;
  const userSnap = await db.collection('systemUsers').doc(uid).get();
  if (!userSnap.exists) throw new HttpsError('permission-denied', 'Kullanıcı bulunamadı.');
  const tenantId = userSnap.data().tenantId;
  if (!tenantId) throw new HttpsError('failed-precondition', 'Kullanıcının oteli (tenant) tanımlı değil.'); // fail-closed

  if (!(await withinRateLimit('pms_uid_' + uid, PMS_RATE_MAX_UID))) {
    throw new HttpsError('resource-exhausted', 'Çok fazla PMS araması yaptınız. Lütfen birkaç dakika sonra tekrar deneyin.');
  }
  if (!(await withinRateLimit('pms_tenant_' + tenantId, PMS_RATE_MAX_TENANT))) {
    throw new HttpsError('resource-exhausted', 'Otel için PMS arama sınırı aşıldı. Lütfen birkaç dakika sonra tekrar deneyin.');
  }

  const cfgSnap = await db.collection('pmsConfig').doc(tenantId).get();
  if (!cfgSnap.exists) return { enabled: false, results: [] };
  try {
    return await pmsRunLookup(cfgSnap.data(), request.data && request.data.query, tenantId);
  } catch (e) {
    logPmsFailure(tenantId, 'pmsLookup', e);
    throw e;
  }
});

// Superadmin-only: validate a config (before saving) by running a live query.
// If `tenantId` is passed (testing an EXISTING hotel's already-saved config,
// as opposed to a brand-new/unsaved form), the outcome is persisted to
// pmsConfig/{tenantId}._lastTest so the modal can show "son test" next time
// it's opened without requiring another live call.
exports.pmsTestConfig = onCall({ region: REGION, timeoutSeconds: 20, secrets: [PMS_CRED_ENC_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');
  const cfg = Object.assign({}, (request.data && request.data.config) || {});
  // Varsayılan 'a' KALDIRILDI: 2 karakterden kısa sorgu PMS'e hiç gitmeden
  // "başarılı" dönüyordu — test hiçbir zaman gerçek bağlantıyı denemiyordu.
  // Çekirdek artık test modunda kısa sorguya açık hata veriyor.
  const query = String((request.data && request.data.query) || '').trim();
  const tenantId = (request.data && request.data.tenantId) || null;

  // superadmin.js artık kaydedilmiş secret'ları forma geri okumuyor (bkz.
  // openPmsModal) — alan boş bırakıldıysa ve zaten kaydedilmiş bir
  // yapılandırma varsa, o yapılandırmanın (hâlâ şifreli) secret'ı buraya
  // taşınır; pmsRunLookup'un tek decrypt adımı hem bunu hem taze/düz metin
  // test değerini doğru şekilde ele alır.
  let effectiveCfg = cfg;
  let existingMews = {};
  if (tenantId) {
    const existingSnap = await db.collection('pmsConfig').doc(tenantId).get();
    const existing = existingSnap.exists ? existingSnap.data() : null;
    if (existing) {
      existingMews = existing;
      if (!cfg.apiKey && existing.apiKey) effectiveCfg = Object.assign({}, effectiveCfg, { apiKey: existing.apiKey });
      if (cfg.authType === 'oauth2' && (!cfg.oauth2 || !cfg.oauth2.clientSecret) && existing.oauth2 && existing.oauth2.clientSecret) {
        effectiveCfg = Object.assign({}, effectiveCfg, { oauth2: Object.assign({}, cfg.oauth2, { clientSecret: existing.oauth2.clientSecret }) });
      }
      // Ek header değerleri de aynı kurala tabi: form o anahtar için boş
      // gönderdiyse (form artık gerçek değeri hiç göstermiyor) mevcut
      // şifreli değer teste taşınır — aksi halde ör. OPERA'nın x-app-key'i
      // testte hiç gönderilmez ve test sahte biçimde 401 ile başarısız olur.
      effectiveCfg = Object.assign({}, effectiveCfg, {
        extraHeaders: pmsCrypto.fillMissingExtraHeaders(existing.extraHeaders, cfg.extraHeaders)
      });
    }
  }

  // Formdan gelen TAZE (düz metin) gizli değerler çekirdeğe şifrelenmiş
  // verilir: decrypt, tam iki ':' içeren düz bir anahtarı şifreli sanıp
  // boşaltıyordu (test sahte 401 alıyordu). Kayıtlı değerler zaten şifreli.
  effectiveCfg = Object.assign({}, effectiveCfg);
  if (cfg.apiKey) effectiveCfg.apiKey = pmsEncrypt(String(cfg.apiKey).trim());
  if (cfg.oauth2 && cfg.oauth2.clientSecret) {
    effectiveCfg.oauth2 = Object.assign({}, effectiveCfg.oauth2, { clientSecret: pmsEncrypt(String(cfg.oauth2.clientSecret).trim()) });
  }
  if (cfg.extraHeaders && typeof cfg.extraHeaders === 'object') {
    const eh = Object.assign({}, effectiveCfg.extraHeaders || {});
    Object.keys(cfg.extraHeaders).forEach((k) => { if (cfg.extraHeaders[k]) eh[k] = pmsEncrypt(String(cfg.extraHeaders[k]).trim()); });
    effectiveCfg.extraHeaders = eh;
  }

  if (cfg.provider === 'mews') Object.assign(effectiveCfg, mewsConfigFields(cfg, existingMews));
  try {
    const result = await pmsRunLookup(Object.assign({}, effectiveCfg, { enabled: true }), query, tenantId, { test: true });
    if (tenantId) {
      db.collection('pmsConfig').doc(tenantId).set({
        _lastTest: { ok: true, count: result.results.length, at: FieldValue.serverTimestamp() }
      }, { merge: true }).catch(() => {});
    }
    return result;
  } catch (e) {
    if (tenantId) {
      db.collection('pmsConfig').doc(tenantId).set({
        _lastTest: { ok: false, message: String((e && e.message) || 'hata').slice(0, 200), at: FieldValue.serverTimestamp() }
      }, { merge: true }).catch(() => {});
    }
    throw e;
  }
});

// Superadmin-only: persist a hotel's PMS config. apiKey/oauth2.clientSecret
// are encrypted here (never stored in plaintext, see PMS_CRED_ENC_KEY) — a
// blank secret field means "keep the existing one" (the client no longer
// reads secrets back to display them, see superadmin.js openPmsModal).
// Mews credentials are encrypted on the server; blank values retain only
// credentials from the same provider and environment.
function mewsConfigFields(cfg, existing) {
  const baseUrl = String(cfg.baseUrl || '').trim().replace(/\/+$/, '');
  if (!['https://api.mews-demo.com/api/connector/v1','https://api.mews.com/api/connector/v1'].includes(baseUrl)) {
    throw new HttpsError('invalid-argument', 'Mews ortamı geçersiz.');
  }
  const prior = existing && existing.provider === 'mews' && existing.baseUrl === baseUrl ? existing : {};
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const enterpriseId = String(cfg.enterpriseId || '').trim();
  const serviceId = String(cfg.serviceId || '').trim();
  const timeZone = String(cfg.timeZone || '').trim();
  if (!uuid.test(enterpriseId) || !uuid.test(serviceId)) throw new HttpsError('invalid-argument', 'Mews otel ve hizmet kimlikleri gerekli.');
  try { new Intl.DateTimeFormat('en', { timeZone }); } catch (_) { throw new HttpsError('invalid-argument', 'Saat dilimi geçersiz.'); }
  if (!cfg.roomMap || typeof cfg.roomMap !== 'object' || Array.isArray(cfg.roomMap)) throw new HttpsError('invalid-argument', 'Oda eşleştirmesi gerekli.');
  const entries = Object.entries(cfg.roomMap);
  if (entries.length > 2000 || entries.some(([id, room]) => !uuid.test(id) || typeof room !== 'string' || !room.trim() || room.length > 20)) throw new HttpsError('invalid-argument', 'Oda eşleştirmesi geçersiz.');
  const roomMap = Object.fromEntries(entries.map(([id,room]) => [id,room.trim()]));
  if (new Set(Object.values(roomMap)).size !== entries.length) throw new HttpsError('invalid-argument', 'Bir Hotizy odasına birden fazla Mews odası eşlenemez.');
  const sameScope = prior.enterpriseId === enterpriseId;
  const tokens = {};
  for (const key of ['clientToken','accessToken']) {
    const value = String(cfg[key] || '').trim();
    if (value.length > 512) throw new HttpsError('invalid-argument', 'Mews token uzunluğu geçersiz.');
    tokens[key] = value ? pmsEncrypt(value) : (sameScope ? prior[key] : '');
    if (!tokens[key]) throw new HttpsError('invalid-argument', 'Mews token bilgileri gerekli.');
  }
  return {baseUrl, enterpriseId, serviceId, timeZone, roomMap, ...tokens};
}

// Discovery returns only hotel metadata, services and resource IDs, never guest data.
exports.pmsDiscoverMews = onCall({ region: REGION, timeoutSeconds: 120, secrets: [PMS_CRED_ENC_KEY] }, async (request) => {
  await requireSuperAdmin(request);
  const {tenantId, config: cfg = {}} = request.data || {};
  if (typeof tenantId !== 'string' || !tenantId || tenantId.includes('/')) throw new HttpsError('invalid-argument','Otel gerekli.');
  if (!(await db.collection('tenants').doc(tenantId).get()).exists) throw new HttpsError('not-found','Otel bulunamadı.');
  if (!(await withinRateLimit('mews_discovery_' + request.auth.uid, 10))) throw new HttpsError('resource-exhausted','Keşif sınırı aşıldı.');
  const baseUrl = String(cfg.baseUrl || '').trim();
  if (!['https://api.mews-demo.com/api/connector/v1','https://api.mews.com/api/connector/v1'].includes(baseUrl)) throw new HttpsError('invalid-argument','Mews ortamı geçersiz.');
  const existing = (await db.collection('pmsConfig').doc(tenantId).get()).data() || {};
  const same = existing.provider === 'mews' && existing.baseUrl === baseUrl && existing.enterpriseId === cfg.enterpriseId;
  const effective = {baseUrl,enterpriseId:String(cfg.enterpriseId || ''),serviceId:String(cfg.serviceId || '')};
  for (const k of ['clientToken','accessToken']) {
    const v = String(cfg[k] || '').trim();
    if (v.length > 512) throw new HttpsError('invalid-argument','Token uzunluğu geçersiz.');
    effective[k] = v ? pmsEncrypt(v) : (same ? existing[k] : '');
    if (!effective[k]) throw new HttpsError('invalid-argument','Mews token bilgileri gerekli.');
  }
  try {
    const result = await require('./pms-mews-discovery').discover(effective,{
      fetch: (url, init) => fetch(url, init), assertSafeUrl: assertSafeOutboundUrl, decrypt:pmsDecrypt, throttleStore:require('./pms-mews-throttle').createThrottleStore(db)
    });
    const inventory = (await db.collection('crmRooms').doc(tenantId).get()).data()?.rooms;
    return {...result,hotizyRooms:Array.isArray(inventory)?inventory.filter(r=>typeof r==='string' && r.trim()):[]};
  } catch (_) {
    throw new HttpsError('unavailable','Mews keşfi başarısız. Tokenları, ortamı, otel ve hizmet seçimini kontrol edin.');
  }
});

// Scheduled polling is intentionally opt-in; existing PMS configurations
// without syncEnabled are excluded. No client-supplied synchronization actions.
exports.pmsMewsScheduledSync = require('firebase-functions/v2/scheduler').onSchedule({
  region: REGION, schedule: 'every 1 minutes', timeoutSeconds: 540,
  maxInstances: 1, secrets: [PMS_CRED_ENC_KEY]
}, async () => {
  if(!MEWS_SYNC_RELEASED)return;
  const snap = await db.collection('pmsConfig').where('syncEnabled','==',true).get();
  const hotels = snap.docs.filter(d=>d.data().provider==='mews'&&d.data().enabled===true);
  const deps = {fetch:(url,init)=>fetch(url,init),assertSafeUrl:assertSafeOutboundUrl,decrypt:pmsDecrypt,throttleStore:require('./pms-mews-throttle').createThrottleStore(db)};
  const {runTenant}=require('./pms-mews-sync-runner');
  const {scheduleHotels}=require('./pms-mews-scheduler');
  await scheduleHotels(hotels.map(d=>d.id),async id=>{
    const status=(await db.collection('pmsSyncStatus').doc(id).get()).data();
    return status?.finishedAt?.toMillis()||0;
  },(id,deadlineMs)=>runTenant(db,FieldValue,id,{...deps,deadlineMs}),
  {deadlineMs:Date.now()+300000,batchSize:3});
});

// Release gate: keep all automatic guest writes disabled until integration tests pass.
const MEWS_SYNC_RELEASED = false;
async function mewsSyncContext(request) {
  await requireSuperAdmin(request);
  const tenantId=request.data?.tenantId;
  if(typeof tenantId!=='string'||!tenantId||tenantId.includes('/'))throw new HttpsError('invalid-argument','Otel gerekli.');
  const tenant=(await db.collection('tenants').doc(tenantId).get()).data();
  if(!tenant||tenant.archived||tenant.suspended)throw new HttpsError('failed-precondition','Otel aktif değil.');
  const cfg=(await db.collection('pmsConfig').doc(tenantId).get()).data();
  if(!cfg||cfg.provider!=='mews')throw new HttpsError('failed-precondition','Önce Mews ayarlarını kaydedin.');
  return {tenantId,cfg};
}
exports.pmsMewsSyncControl=onCall({region:REGION,timeoutSeconds:180,secrets:[PMS_CRED_ENC_KEY]},async request=>{
  const {tenantId,cfg}=await mewsSyncContext(request);
  const mode=request.data?.mode;
  const ref=db.collection('pmsConfig').doc(tenantId);
  if(mode==='status'){
    const last=(await db.collection('pmsSyncStatus').doc(tenantId).get()).data();
    return {enabled:cfg.syncEnabled===true,released:MEWS_SYNC_RELEASED,last:last?{status:last.status,counts:last.counts,durationMs:last.durationMs,finishedAtMs:last.finishedAt?.toMillis()||null}:null};
  }
  if(mode==='disable'){
    await ref.update({syncEnabled:false});
    return {enabled:false};
  }
  if(!['preview','enable','run'].includes(mode))throw new HttpsError('invalid-argument','Geçersiz işlem.');
  if(!MEWS_SYNC_RELEASED&&mode!=='preview')throw new HttpsError('failed-precondition','Aktif senkronizasyon henüz kullanıma açılmadı.');
  if(!(await withinRateLimit('mews_sync_'+request.auth.uid,10)))throw new HttpsError('resource-exhausted','İşlem sınırı aşıldı.');
  if(cfg.enabled!==true)throw new HttpsError('failed-precondition','Mews bağlantısı etkin değil.');
  const deps={fetch:(url,init)=>fetch(url,init),assertSafeUrl:assertSafeOutboundUrl,decrypt:pmsDecrypt,throttleStore:require('./pms-mews-throttle').createThrottleStore(db)};
  if(mode==='run')return require('./pms-mews-sync-runner').runTenant(db,FieldValue,tenantId,deps);
  if(mode==='enable')throw new HttpsError('failed-precondition','Etkinleştirme doğrulaması henüz tamamlanmadı.');
  try{
    const plan=await require('./pms-mews-sync').previewSync(db,tenantId,cfg,deps);
    const counts={CHECK_IN:0,UPDATE_STAY:0,CHECK_OUT:0};
    const issues={};
    for(const a of plan.actions)counts[a.type]++;
    for(const i of plan.issues)issues[i.code]=(issues[i.code]||0)+1;
    return {status:'PREVIEW',counts,issues};
  }catch(_){throw new HttpsError('unavailable','Ön izleme başarısız. Mews bağlantısını ve oda eşleştirmelerini kontrol edin.');}
});

const PMS_MAP_FIELDS = ['name', 'room', 'checkIn', 'checkOut', 'vip', 'phone', 'email', 'birthDate'];
exports.pmsSaveConfig = onCall({ region: REGION, secrets: [PMS_CRED_ENC_KEY] }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');
  const tenantId = (request.data && request.data.tenantId) || '';
  if (!tenantId) throw new HttpsError('invalid-argument', 'tenantId gerekli.');
  const cfg = (request.data && request.data.config) || {};

  const ref = db.collection('pmsConfig').doc(tenantId);
  const existing = (await ref.get()).data() || {};

  const out = {
    enabled: !!cfg.enabled,
    syncEnabled: false,
    presetId: String(cfg.presetId || ''),
    provider: ['generic','mews','mock'].includes(cfg.provider) ? cfg.provider : 'mock',
    authType: cfg.authType === 'oauth2' ? 'oauth2' : 'apikey',
    baseUrl: String(cfg.baseUrl || '').trim().slice(0, 300),
    searchPath: String(cfg.searchPath || '').trim().slice(0, 200),
    // Oda numarası gibi görünen sorgular için ayrı yol (opsiyonel).
    roomSearchPath: String(cfg.roomSearchPath || '').trim().slice(0, 200),
    resultsPath: String(cfg.resultsPath || '').trim().slice(0, 200),
    authHeader: String(cfg.authHeader || '').trim().slice(0, 80) || 'Authorization',
    // Kırpılmış saklanır; boşluk ve OAuth2'deki "Bearer" varsayılanı
    // pms-core authValue'da eklenir ("Bearer" boşluksuz yazılınca 401 oluyordu).
    authPrefix: String(cfg.authPrefix || '').trim().slice(0, 40),
    // Yalnızca bilinen eşleme alanları, düz metin yol olarak.
    map: PMS_MAP_FIELDS.reduce((m, k) => {
      const v = cfg.map && typeof cfg.map === 'object' ? String(cfg.map[k] || '').trim().slice(0, 200) : '';
      if (v) m[k] = v;
      return m;
    }, {}),
    updatedAt: FieldValue.serverTimestamp()
  };
  if (out.provider === 'generic' && out.baseUrl && !/^https?:\/\//i.test(out.baseUrl)) {
    throw new HttpsError('invalid-argument', 'Base URL http:// veya https:// ile başlamalı.');
  }
  if (out.provider === 'mews') {
    Object.assign(out, mewsConfigFields(cfg, existing));
    const tenant = await db.collection('tenants').doc(tenantId).get();
    if (!tenant.exists) throw new HttpsError('not-found','Otel bulunamadı.');
    const inventory = (await db.collection('crmRooms').doc(tenantId).get()).data()?.rooms;
    const allowed = new Set(Array.isArray(inventory) ? inventory.filter(r=>typeof r==='string') : []);
    const mapped = Object.values(out.roomMap);
    if (mapped.some(room=>!allowed.has(room))) throw new HttpsError('invalid-argument','Eşleştirmede CRM envanterinde bulunmayan oda var.');
    if (out.enabled && !mapped.length) throw new HttpsError('failed-precondition','Mews etkinleştirilmeden önce en az bir oda eşleştirilmeli.');
  }
  else Object.assign(out, {clientToken:'',accessToken:'',enterpriseId:'',serviceId:'',timeZone:'',roomMap:{}});
  const newApiKey = String(cfg.apiKey || '').trim();
  out.apiKey = newApiKey ? pmsEncrypt(newApiKey) : (existing.apiKey || '');

  // extraHeaders DEĞERLERİ de apiKey/clientSecret ile aynı kurala tabi —
  // bkz. functions/pms-crypto.js mergeExtraHeaders.
  out.extraHeaders = pmsCrypto.mergeExtraHeaders(existing.extraHeaders, cfg.extraHeaders, PMS_CRED_ENC_KEY.value());

  if (out.authType === 'oauth2') {
    const o = cfg.oauth2 || {};
    const newSecret = String(o.clientSecret || '').trim();
    out.oauth2 = {
      tokenUrl: String(o.tokenUrl || '').slice(0, 300),
      clientId: String(o.clientId || '').slice(0, 200),
      clientSecret: newSecret ? pmsEncrypt(newSecret) : ((existing.oauth2 && existing.oauth2.clientSecret) || ''),
      scope: String(o.scope || '').slice(0, 200)
    };
  } else {
    out.oauth2 = null;
  }

  // mergeFields: yazılan her ALAN bütünüyle değiştirilir, diğer alanlar
  // (_lastTest) korunur. Eskiden `merge: true` iç içe birleştiriyordu —
  // formdan kaldırılan bir ek header ya da alan eşlemesi kayıtta kalıyor ve
  // PMS'e GÖNDERİLMEYE devam ediyordu.
  await ref.set(out, { mergeFields: Object.keys(out) });
  // Kimlik bilgileri değişmiş olabilir — otelin token önbelleğini boşalt
  // (fp kontrolü zaten eski token'ı reddeder; bu yalnızca temizlik).
  oauthMemCache.delete(tenantId);
  db.collection('pmsOAuthCache').doc(tenantId).delete().catch(() => {});
  // Cheap client gate lives on the tenant doc (hotel users can read it).
  await db.collection('tenants').doc(tenantId).set({ pmsEnabled: out.enabled }, { merge: true });
  return { ok: true };
});

/* ── Hotel / user deletion (Admin SDK) ─────────────────────────────────────
 * Why a function? A staff member's login is a Firebase Auth account whose UID
 * is the systemUsers document id (see superadmin createHotel). The client SDK
 * can only delete the *currently signed-in* user, so deleting a hotel/user from
 * the panel left the Auth account orphaned — recreating with the same
 * name/username reused the derived email and failed with "email-already-in-use"
 * ("zaten tanımlı"). Here the Admin SDK removes the Auth account too, so the
 * slug/username is genuinely free again. Both are superadmin-only.
 */
async function requireSuperAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');
}

// Delete a single Auth account, tolerating an already-removed one.
async function deleteAuthUser(uid) {
  try {
    await admin.auth().deleteUser(uid);
  } catch (e) {
    if (e && e.code === 'auth/user-not-found') return; // already gone — fine
    throw e;
  }
}

// Delete every document a query returns, chunked under Firestore's 500/batch
// limit so it scales to large collections. Returns the number removed.
async function deleteByQuery(query) {
  let total = 0;
  for (;;) {
    const snap = await query.limit(450).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
    if (snap.size < 450) break;
  }
  return total;
}

// Hotel-scoped data. Most collections carry a `tenantId` field; a few config
// collections use the tenant id as the document id. Push tokens belong to a
// user, so they're cleared by the removed users' uids.
// NOTE: `payments` is intentionally excluded — financial records are kept even
// on full delete (they may be needed later for accounting/reference).
const TENANT_FIELD_COLLECTIONS = [
  'reservations', 'guestLogs', 'guestDirectory', 'tickets',
  'presence', 'notifications', 'requestCatalog', 'guestOrders', 'roomAccess',
  'restMenu', 'restChecks', 'folioCharges', 'issueTopics', 'guestMenus', 'errorLogs',
  // Restoran sertleştirme + kimlik migrasyonu koleksiyonları — tenant
  // silmede bunlar da temizlenmeli (bkz. restoran denetimi Z10): aksi
  // halde slug yeniden kullanıldığında hayalet masa kilitleri kalıyordu.
  'restTables', 'restSessions', 'restOps', 'restAudit', 'stays', 'migrationReview',
  'webauthnCredentials', // Face ID cihaz kayıtları (tenantId taşır)
  'screenLocks'          // ortak cihaz ekran kilidi (PIN özeti)
];
const TENANT_DOC_COLLECTIONS = [
  'maintenance', 'financeConfig', 'pmsConfig', 'pmsOAuthCache', 'pmsSyncLocks', 'pmsSyncStatus', 'guestConfig',
  'notifyConfig', 'issueConfig', 'restConfig', 'restCounters', 'shiftConfig', 'crmRooms'
];

// Permanently remove ALL of a hotel's data (used by "Tamamen Sil").
async function purgeTenantData(tenantId, userUids) {
  let removed = 0;
  for (const col of TENANT_FIELD_COLLECTIONS) {
    removed += await deleteByQuery(db.collection(col).where('tenantId', '==', tenantId));
  }
  for (const col of TENANT_DOC_COLLECTIONS) {
    await db.collection(col).doc(tenantId).delete().catch(() => {});
  }
  for (const uid of userUids) {
    removed += await deleteByQuery(db.collection('pushTokens').where('uid', '==', uid));
  }
  return removed;
}

// Superadmin-only: remove a hotel. Always deletes the staff Auth accounts,
// their systemUsers docs and the tenant document (so the code can be reused).
// When { purgeData: true }, ALSO permanently deletes every hotel-scoped record
// (reservations, guests, orders, logs, settings…) — the "Tamamen Sil" option.
exports.deleteHotel = onCall({ region: REGION }, async (request) => {
  await requireSuperAdmin(request);
  const tenantId = request.data && request.data.tenantId;
  if (!tenantId || typeof tenantId !== 'string') {
    throw new HttpsError('invalid-argument', 'Otel kodu gerekli.');
  }
  const purge = !!(request.data && request.data.purgeData);

  const usersSnap = await db.collection('systemUsers').where('tenantId', '==', tenantId).get();
  const userUids = usersSnap.docs.map((doc) => doc.id);

  let purgedDocs = 0;
  if (purge) purgedDocs = await purgeTenantData(tenantId, userUids);

  // Remove each staff member's Auth account (UID == doc id), then their record.
  await Promise.all(userUids.map((uid) => deleteAuthUser(uid)));
  if (!usersSnap.empty) {
    const batch = db.batch();
    usersSnap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
  }
  await db.collection('tenants').doc(tenantId).delete();

  return { deleted: true, removedUsers: usersSnap.size, purged: purge, purgedDocs };
});

// Remove a single staff member — Auth account + systemUsers doc — so the
// same username can be issued again. Superadmin: any hotel. Otel admin'i:
// yalnızca KENDİ otelinin personeli ve kendisi hariç. Eskiden yalnızca
// superadmin çağırabiliyordu; admin panelindeki "Erişimi Kaldır" bu yüzden
// sadece systemUsers dokümanını siliyordu — Auth hesabı yetim kalıyor, aynı
// kullanıcı adı / F&B kodu bir daha verilemiyordu ("zaten kullanımda").
exports.deleteUser = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const uid = request.data && request.data.uid;
  if (!uid || typeof uid !== 'string') {
    throw new HttpsError('invalid-argument', 'Kullanıcı kimliği gerekli.');
  }
  const isSuper = (await db.collection('superAdmins').doc(request.auth.uid).get()).exists;
  if (!isSuper) {
    await requireTenantAdminFor(request, uid);
    if (uid === request.auth.uid) {
      throw new HttpsError('failed-precondition', 'Kendi hesabınızı kaldıramazsınız.');
    }
  }
  await deleteAuthUser(uid);
  await db.collection('systemUsers').doc(uid).delete();
  // Yalnızca tam otel silme akışı (purgeTenantData) pushTokens'ı temizliyordu;
  // tekil kullanıcı silmede bu ve kullanıcıya yönelik notifications kayıtları
  // yetim kalıyordu (artık var olmayan bir uid'e push denemesi/bildirim listesi).
  await deleteByQuery(db.collection('pushTokens').where('uid', '==', uid));
  await deleteByQuery(db.collection('notifications').where('toUid', '==', uid));
  await pkDeleteForUser(uid); // Face ID cihaz kayıtları
  await db.collection('screenLocks').doc(uid).delete().catch(() => {}); // ekran kilidi PIN'i
  return { deleted: true };
});

// Otel admin'i kendi personelinin şifresini GERÇEKTEN geçersiz kılar (yeni
// rastgele bir geçici şifre üretip Auth'a yazar + oturum token'larını iptal
// eder). Öncesinde admin.js yalnızca bir `mustChangePassword` bayrağı
// yazıyordu — eski şifre kullanıcı elle değiştirene kadar tamamen geçerli
// kalıyordu; bkz. auth denetimi. Superadmin değil, YALNIZCA hedef
// kullanıcıyla aynı tenant'ın admin'i çağırabilir (client'ın önceki
// doğrudan-Firestore-yazma yetkisiyle aynı sınır, artık sunucuda uygulanıyor
// çünkü Admin SDK şifre değişikliği Firestore kurallarından geçmiyor).
function randomTempPassword() {
  return 'H' + crypto.randomBytes(8).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 9);
}
// Çağıranın, hedef kullanıcıyla AYNI tenant'ın admin'i olduğunu doğrular
// (superadmin değil — bu, hotel admin'in kendi personeli üzerindeki mevcut
// yetkisiyle aynı sınır, yalnızca Admin SDK gerektiren işlemler için sunucu
// tarafına taşındı). Hedef kullanıcının systemUsers verisini döndürür.
async function requireTenantAdminFor(request, targetUid) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  if (!targetUid || typeof targetUid !== 'string') {
    throw new HttpsError('invalid-argument', 'Kullanıcı kimliği gerekli.');
  }
  const targetSnap = await db.collection('systemUsers').doc(targetUid).get();
  if (!targetSnap.exists) throw new HttpsError('not-found', 'Kullanıcı bulunamadı.');

  // Süperadmin (platform operatörü) her tenant'taki her kullanıcıyı
  // sıfırlayabilir/oturumunu iptal edebilir — bir otelin TEK admin'i kendi
  // şifresini unuttuğunda, o otel içinde onu sıfırlayacak kimse
  // kalmadığından bu bir kaçış kapısı olarak gerekli.
  const superSnap = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (superSnap.exists) return targetSnap.data();

  const callerSnap = await db.collection('systemUsers').doc(request.auth.uid).get();
  if (!callerSnap.exists || (callerSnap.data().role || '').toLowerCase() !== 'admin') {
    throw new HttpsError('permission-denied', 'Yalnızca otel yöneticisi veya platform operatörü bu işlemi yapabilir.');
  }
  if (targetSnap.data().tenantId !== callerSnap.data().tenantId) {
    throw new HttpsError('permission-denied', 'Bu kullanıcı sizin otelinize ait değil.');
  }
  // GÜVENLİK (yetki yükseltme): systemUsers belgesi tek başına yeterli kanıt
  // DEĞİL — otel yöneticisi istemci SDK'sıyla HERHANGİ bir uid için kendi
  // oteline ait bir systemUsers belgesi yaratabiliyordu (ör. migrationReview.
  // resolvedBy'dan okunan platform operatörü uid'i) ve ardından o hesabın
  // şifresini sıfırlayıp (geçici şifre ona dönüyordu) platformu ele
  // geçirebiliyordu. Platform operatörü hesapları ve gerçek bir personel
  // hesabı olmayan kimlikler (anonim misafir, e-postasız) hedef alınamaz.
  const targetSuper = await db.collection('superAdmins').doc(targetUid).get();
  if (targetSuper.exists) {
    throw new HttpsError('permission-denied', 'Platform operatörü hesapları otel yöneticisi tarafından yönetilemez.');
  }
  let au = null;
  try { au = await admin.auth().getUser(targetUid); } catch (e) { au = null; }
  const providers = au ? (au.providerData || []).map((p) => p.providerId) : [];
  if (!au || !au.email || providers.indexOf('password') === -1) {
    throw new HttpsError('permission-denied', 'Bu kimlik bir personel hesabı değil.');
  }
  return targetSnap.data();
}
exports.resetUserPassword = onCall({ region: REGION }, async (request) => {
  const targetUid = request.data && request.data.uid;
  await requireTenantAdminFor(request, targetUid);
  const tempPassword = randomTempPassword();
  await admin.auth().updateUser(targetUid, { password: tempPassword });
  await admin.auth().revokeRefreshTokens(targetUid); // aktif oturumları da hemen sonlandır
  await db.collection('systemUsers').doc(targetUid).update({
    mustChangePassword: true,
    passwordResetAt: FieldValue.serverTimestamp()
  });
  // Şifre sıfırlama genelde "hesap başkasının elinde olabilir" anlamına gelir:
  // Face ID cihaz kayıtları da kaldırılır, kişi yeni şifreyle girip yeniden açar.
  await pkDeleteForUser(targetUid);
  return { tempPassword };
});

// Bir personelin rolü düşürüldüğünde/değiştirildiğinde aktif oturum
// token'larını iptal eder. Bu uygulamada Firestore kuralları rolü HER
// SEFERİNDE canlı olarak systemUsers'tan okuduğundan yazma yetkisi zaten
// aninda güncel role göre uygulanıyor — bu çağrı ek bir sertleştirme:
// aksi halde ~1 saate kadar geçerli kalabilecek mevcut ID token'ın süresi
// dolduğunda YENİLENEMEMESİNİ sağlar (bkz. auth denetimi).
exports.revokeUserSessions = onCall({ region: REGION }, async (request) => {
  const targetUid = request.data && request.data.uid;
  await requireTenantAdminFor(request, targetUid);
  await admin.auth().revokeRefreshTokens(targetUid);
  return { revoked: true };
});

// ── Misafir tenant claim'i (anonim oturuma DOĞRULANMIŞ otel kimliği) ────
// Anonim misafir Auth token'ında hangi otele ait olduğuna dair hiçbir bilgi
// yok — client'ın window.location.hostname'den okuyup iddia ettiği tenant
// güvenilemez (biri doğrudan SDK çağrısıyla farklı bir tenant iddia edebilir).
// Cloudflare Worker (cloudflare/hotizy-subdomain-proxy.js) GERÇEK gelen
// subdomain'i HMAC ile imzalayıp X-Hotizy-Tenant-* header'ları olarak iletir;
// bu fonksiyon imzayı doğrulayıp doğrulanmış tenant'ı bir Firebase Auth
// custom claim'i olarak yazar. firestore.rules sonra bu claim'i kullanarak
// misafirin gerçekten o otelin subdomain'inden geldiğini teyit eder.
//
// ÖNEMLİ: onCall DEĞİL onRequest — Functions SDK'nın httpsCallable() çağrısı
// doğrudan cloudfunctions.net'e gider, Cloudflare Worker'ı ATLAR. Bu yüzden
// bu fonksiyon yalnızca bir Hosting rewrite'ı (/api/mint-guest-claim,
// firebase.json) üzerinden, aynı origin'den (hotizy.com) çağrılmalı — ancak
// o zaman istek Worker'dan geçip imzalı header'ları taşır.
//
// Secret henüz tanımlı değilse veya imza doğrulanamazsa istek reddedilir;
// client (guest-order.js) bunu best-effort çağırır ve hatayı yutar — claim
// yoksa firestore.rules eski (claim'siz) davranışa düşer, hiçbir şey kırılmaz.
exports.mintGuestClaim = onRequest({ region: REGION, secrets: [TENANT_SIG_SECRET] }, async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }
  try {
    const authHeader = String(req.headers.authorization || '');
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!idToken) { res.status(401).json({ error: 'Giriş gerekli.' }); return; }
    const decoded = await admin.auth().verifyIdToken(idToken);

    const host = req.headers['x-hotizy-tenant-host'];
    const ts = req.headers['x-hotizy-tenant-ts'];
    const sig = req.headers['x-hotizy-tenant-sig'];
    if (!host || !ts || !sig) { res.status(412).json({ error: 'Doğrulanabilir subdomain bulunamadı.' }); return; }
    const age = Date.now() - Number(ts);
    if (!(age >= 0 && age < 5 * 60 * 1000)) { res.status(412).json({ error: 'İmza süresi doldu.' }); return; }

    const expected = crypto.createHmac('sha256', TENANT_SIG_SECRET.value())
      .update(String(host) + '.' + String(ts)).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(String(sig), 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'Geçersiz imza.' });
      return;
    }

    const parts = String(host).toLowerCase().split('.');
    const tenantId = (parts.length >= 3 && parts[0] !== 'www' && parts[0] !== 'app') ? parts[0] : null;
    if (!tenantId || !/^[a-z0-9-]{2,24}$/.test(tenantId)) {
      res.status(412).json({ error: 'Alt alan adından otel çözülemedi.' });
      return;
    }

    await admin.auth().setCustomUserClaims(decoded.uid, { tenantId });
    res.json({ ok: true, tenantId });
  } catch (e) {
    res.status(500).json({ error: e.message || 'hata' });
  }
});

// ── Misafir adı (QR self-servis) — güvenli ad çözümleme ─────────────
// Misafir sayfası anonim giriş yapar ve guestDirectory'yi OKUYAMAZ (kurallar
// personel-only). Bu callable, verilen (tenant, oda, soyadı) bilgisini SUNUCU
// tarafında guestDirectory ile eşleştirir ve tam adı YALNIZCA soyadı eşleşirse
// döndürür. Böylece misafir adları toplu olarak sızdırılamaz: adı almak için
// zaten o odanın soyadını bilmek gerekir.
function _normTr(s) {
  return String(s == null ? '' : s).trim().toLocaleLowerCase('tr')
    .replace(/ı/g, 'i').replace(/ç/g, 'c').replace(/ş/g, 's')
    .replace(/ğ/g, 'g').replace(/ü/g, 'u').replace(/ö/g, 'o')
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function _nameTokens(name) {
  return _normTr(name).split(/\s+/).filter((t) => t.length >= 2);
}
function _istanbulToday() {
  const d = new Date(Date.now() + 3 * 3600 * 1000); // UTC+3 (Europe/Istanbul)
  return d.toISOString().slice(0, 10);
}
function hhmmIstanbul() {
  const d = new Date(Date.now() + 3 * 3600 * 1000); // UTC+3 (Europe/Istanbul)
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

// Guest lookups share per-IP and per-target counters.
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 dakikalık kayan pencere
// IP başına bütçe: OTELİN TAMAMI tek bir çıkış IP'sinin arkasında olabilir
// (misafir Wi-Fi'ı NAT'lı). 20'lik eski sınır yoğun bir otelde normal
// kullanımla doluyor ve DOĞRU bilgiyi giren misafirler "doğrulanamadı"
// alıyordu. Asıl kaba-kuvvet savunması hedef (tenant+soyad) sayacıdır —
// o dar kalır; IP sayacı yalnızca uçtaki suistimali keser.
const RATE_MAX_IP = 120;
const RATE_MAX_TARGET = 8;             // aynı (tenant+soyad) hedefi, pencere başına en fazla 8 deneme

function callerIp(request) {
  const req = request.rawRequest;
  if (!req) return 'unknown';
  return ((req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.ip || 'unknown';
}
async function withinRateLimit(key, max) {
  const ref = db.collection('_rateLimits').doc(key);
  const now = Date.now();
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const cur = snap.exists ? snap.data() : null;
    if (cur && cur.windowStart && (now - cur.windowStart) < RATE_WINDOW_MS) {
      if (cur.count >= max) return false;
      tx.update(ref, { count: FieldValue.increment(1) });
    } else {
      tx.set(ref, { windowStart: now, count: 1 });
    }
    return true;
  });
}
// İki misafir-arama fonksiyonu aynı bütçeyi paylaşır (aksi halde biri
// tükenince diğerine geçilip sınır iki katına çıkarılabilirdi).
async function checkGuestLookupRateLimit(request, tenant, room) {
  const ip = callerIp(request);
  const ipOk = await withinRateLimit('glookup_ip_' + ip, RATE_MAX_IP);
  if (!ipOk) return false;
  return withinRateLimit('glookup_target_' + tenant + '_' + room, RATE_MAX_TARGET);
}
// Doğrulama BAŞARILI olduğunda o hedefin sayacı sıfırlanır: sayaç kaba-kuvvet
// denemelerini saymak için var, meşru misafirin kendi soyadını cezalandırmak
// için değil. (Aynı soyadı taşıyan birden fazla misafir tek anahtarı
// paylaştığından bu, "doğru bilgiyle reddedilme" durumunu belirgin azaltır.)
async function clearGuestLookupTarget(tenant, key) {
  try { await db.collection('_rateLimits').doc('glookup_target_' + tenant + '_' + key).delete(); }
  catch (e) { /* sayaç temizliği best-effort */ }
}

// ── F&B girişi hız sınırlama ─────────────────────────────────────────
// F&B personeli yalnızca 5 haneli bir kod giriyor; türetilen Firebase Auth
// şifresi sabit bir önekle ('FB' + kod) yalnızca 100.000 kombinasyon —
// uygulama seviyesinde bir deneme sınırı olmadan brute-force edilebilir
// (bkz. auth denetimi). Client, gerçek signInWithEmailAndPassword
// çağrısından ÖNCE bu kapıyı çağırır; yukarıdaki _rateLimits mekanizmasını
// (aynı withinRateLimit/callerIp yardımcıları) paylaşır, kendi anahtar
// alanını kullanır. Kodun doğru olup olmadığını YANSITMAZ — yalnızca
// deneme hızını sınırlar.
const FNB_RATE_MAX_TARGET = 6;  // aynı (tenant+kod) hedefi, pencere başına en fazla 6 deneme
const FNB_RATE_MAX_IP = 15;     // bir IP, pencere başına en fazla 15 deneme (farklı kodlar dahil)
exports.fnbLoginGate = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const tenant = String(d.tenant || '').trim().toLowerCase().slice(0, 40);
  const code = String(d.code || '').trim().slice(0, 10);
  if (!tenant || !/^\d{5}$/.test(code)) return { allowed: false };
  const ip = callerIp(request);
  const ipOk = await withinRateLimit('fnb_ip_' + ip, FNB_RATE_MAX_IP);
  if (!ipOk) return { allowed: false };
  const targetOk = await withinRateLimit('fnb_target_' + tenant + '_' + code, FNB_RATE_MAX_TARGET);
  return { allowed: targetOk };
});

// ── Şifremi Unuttum ───────────────────────────────────────────────────
// Personel sentetik bir e-postayla (kullanici@oteladi.com) giriş yapıyor —
// bu gerçek bir kutuya gitmediğinden standart e-posta bazlı sıfırlama linki
// burada işe yaramaz. Bunun yerine: kullanıcı adı + otel bulunur, o otelin
// admin'lerine MEVCUT bildirim sistemiyle (notifications → onNotificationCreate
// push tetikler) bir bildirim gönderilir; admin panelden resetUserPassword
// ile gerçek bir sıfırlama yapıp yeni şifreyi çalışana iletir. Kimlik
// doğrulaması gerektirmez (login ekranında henüz giriş yapılmamış); kullanıcı
// adının var/yok olduğu bilgisini SIZDIRMAMAK için HER ZAMAN aynı jenerik
// yanıtı döner. Hız sınırlı — aksi halde biri var olan kullanıcı adlarını
// deneyerek adminleri bildirim spam'ine boğabilirdi.
const FORGOT_RATE_MAX_TARGET = 3;  // aynı (tenant+kullanıcı adı), pencere başına en fazla 3 istek
const FORGOT_RATE_MAX_IP = 10;     // bir IP, pencere başına en fazla 10 istek
exports.forgotPasswordRequest = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const tenant = String(d.tenant || '').trim().toLowerCase().slice(0, 40);
  const username = String(d.username || '').trim().toLowerCase().slice(0, 60);
  const generic = { ok: true }; // her koşulda aynı yanıt — kullanıcı adı sızdırma yok
  if (!tenant || !username) return generic;

  try {
    const ip = callerIp(request);
    if (!(await withinRateLimit('forgot_ip_' + ip, FORGOT_RATE_MAX_IP))) return generic;
    if (!(await withinRateLimit('forgot_target_' + tenant + '_' + username, FORGOT_RATE_MAX_TARGET))) return generic;

    const userQ = await db.collection('systemUsers')
      .where('tenantId', '==', tenant).where('username', '==', username).limit(1).get();
    if (userQ.empty) return generic;
    const targetId = userQ.docs[0].id;

    // Rol büyük/küçük harf karışık saklanıyor: superadmin 'admin', otel
    // admin paneli 'Admin' yazar. Yalnızca 'admin' aramak panelden açılmış
    // adminleri atlıyordu (bildirim hiç gitmiyordu).
    const adminsQ = await db.collection('systemUsers')
      .where('tenantId', '==', tenant).where('role', 'in', ['admin', 'Admin', 'ADMIN']).get();
    if (adminsQ.empty) return generic; // gönderecek admin yok (ör. tek admin kendisi unuttu)

    const batch = db.batch();
    let any = false;
    adminsQ.forEach((adminDoc) => {
      if (adminDoc.id === targetId) return; // kendine bildirim yok
      any = true;
      const ref = db.collection('notifications').doc();
      batch.set(ref, {
        toUid: adminDoc.id,
        toUsername: (adminDoc.data() || {}).username || '',
        title: '🔑 Şifre sıfırlama isteği',
        body: username + ' giriş yapamıyor, şifresini sıfırlamanız gerekiyor.',
        recordId: targetId,
        type: 'passwordReset',
        fromUid: 'system',
        fromUsername: 'Sistem',
        tenantId: tenant,
        read: false,
        createdAt: FieldValue.serverTimestamp()
      });
    });
    if (any) await batch.commit();
  } catch (e) {
    console.error('forgotPasswordRequest error', e);
  }
  return generic;
});

exports.getGuestName = onCall({ region: REGION }, async (request) => {
  const d = request.data || {};
  const tenant = String(d.tenant || '').trim().toLowerCase().slice(0, 40);
  const room = String(d.room || '').trim().slice(0, 40);
  const surname = String(d.surname || '').trim().slice(0, 60);
  if (!tenant || !room || !surname) return { ok: false };
  if (!(await checkGuestLookupRateLimit(request, tenant, room))) return { ok: false };

  // Tek alan (room) sorgusu → bileşik index gerektirmez; tenant kodda süzülür.
  let snap;
  try {
    snap = await db.collection('guestDirectory').where('room', '==', room).limit(25).get();
  } catch (e) {
    return { ok: false };
  }
  const today = _istanbulToday();
  const sTokens = _nameTokens(surname);
  // Birden fazla misafir eşleşirse (ör. checkout hatası nedeniyle aynı odada
  // kalan eski bir kayıt) ilk bulunanı seçmek YANLIŞ misafiri döndürebilirdi.
  // Aynı isimdeki tekrarlar zararsızdır; FARKLI isimlerde çoklu eşleşme
  // belirsizdir ve güvenli tarafta kalmak için reddedilir (fail-closed).
  const matchedNames = new Set();
  snap.forEach((doc) => {
    const g = doc.data() || {};
    const gTenant = String(g.tenantId || '').toLowerCase();
    if (!gTenant || gTenant !== tenant) return; // etiketsiz misafir kaydı hiçbir tenant'a eşleşmez (fail-closed)
    if (g.status && g.status !== 'in_house') return;
    if (g.checkOut && String(g.checkOut) < today) return; // çıkış yapmış
    const gTokens = _nameTokens(g.name);
    if (sTokens.some((t) => gTokens.indexOf(t) !== -1)) matchedNames.add(String(g.name || '').trim());
  });

  if (matchedNames.size !== 1) return { ok: false };
  return { ok: true, name: Array.from(matchedNames)[0] };
});

// QR sign-in uses the full civil date, without UTC conversion of birthdays.
// Complete missing Mews identity only after in-person verification by hotel admin.
exports.pmsCompleteMewsIdentity = onCall({region:REGION},async request=>{
  if(!request.auth)throw new HttpsError('unauthenticated','Giriş gerekli.');
  const uid=request.auth.uid;
  if(!(await withinRateLimit('mews_identity_'+uid,20)))throw new HttpsError('resource-exhausted','İşlem sınırı aşıldı.');
  try{
    return await require('./pms-mews-identity').completeIdentity(db,FieldValue,uid,request.data);
  }catch(e){
    const messages={'invalid-argument':'Kimlik bilgilerini ve doğrulama onayını kontrol edin.','permission-denied':'Bu işlem için otel yöneticisi yetkisi gerekli.','failed-precondition':'Konaklama veya mevcut kimlik bilgileri değişmiş. Kaydı yenileyin.'};
    if(Object.hasOwn(messages,e?.code))throw new HttpsError(e.code,messages[e.code]);
    throw new HttpsError('internal','Kimlik bilgisi kaydedilemedi.');
  }
});

function guestBirthDate(value) {
  const raw = String(value || '').trim();
  const local = raw.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  const iso = local ? [local[3], local[2].padStart(2, '0'), local[1].padStart(2, '0')].join('-')
    : raw.split('T')[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso < '1900-01-01' || iso > _istanbulToday()) return '';
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : '';
}

function normalizedGuestName(value) {
  return _normTr(value).replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
}

function matchesSurname(guest, surname) {
  const recorded = normalizedGuestName(guest.surname);
  if (recorded) return recorded === surname;
  if (guest.provider === 'mews') return false;
  const name = normalizedGuestName(guest.name);
  return name === surname || name.endsWith(' ' + surname);
}

exports.verifyGuestIdentity = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const surname = normalizedGuestName(d.surname);
  const birthDate = guestBirthDate(d.birthDate);
  if (typeof d.surname !== 'string' || !surname || surname.length > 60 || !birthDate || birthDate !== d.birthDate) {
    return { ok: false, reason: 'bad_input' };
  }

  const claimTenant = request.auth.token && request.auth.token.tenantId;
  const tenant = String(claimTenant || d.tenant || '').trim().toLowerCase().slice(0, 40);
  if (!tenant) return { ok: false, reason: 'bad_input' };

  // Aynı paylaşılan hız sınırlama bütçesi (getGuestName/getGuestStay ile) —
  // hedef anahtar burada "oda" değil, normalize edilmiş soyad.
  if (!(await checkGuestLookupRateLimit(request, tenant, _normTr(surname)))) {
    // Ayırt edilebilir sebep: eskiden hız sınırı da "bilgiler eşleşmedi" ile
    // AYNI yanıtı veriyordu; doğru bilgiyi giren misafir neden reddedildiğini
    // anlayamıyor, tekrar deneyerek durumu daha da kötüleştiriyordu.
    console.warn('verifyGuestIdentity rate limited', { tenant });
    return { ok: false, reason: 'rate_limited' };
  }

  let snap;
  try {
    snap = await db.collection('guestDirectory').where('tenantId', '==', tenant).get();
    if (snap.empty) snap = await db.collection('guestDirectory').get();  // harf farkı olasılığı
  } catch (e) {
    console.error('verifyGuestIdentity directory read failed', { tenant, message: e && e.message });
    return { ok: false, reason: 'unavailable' };
  }
  const matches = [];
  snap.forEach(doc => {
    const guest = doc.data();
    if (String(guest.tenantId || '').trim().toLowerCase() !== tenant || !inHouse(guest)) return;
    if (guestBirthDate(guest.birthDate) === birthDate && matchesSurname(guest, surname)) {
      matches.push({ id: doc.id, data: guest });
    }
  });
  if (!matches.length) return { ok: false, reason: 'no_match' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous' };
  const guest = matches[0];
  const room = String(guest.data.room || '').trim();
  if (!room) return { ok: false, reason: 'no_room' }; // ör. pre-arrival — henüz oda atanmamış

  let session;
  try {
    session = await db.runTransaction(async tx => {
      const ref = db.collection('guestDirectory').doc(guest.id);
      const current = (await tx.get(ref)).data();
      if (!current || current.tenantId !== guest.data.tenantId ||
          current.name !== guest.data.name || !matchesSurname(current, surname) ||
          guestBirthDate(current.birthDate) !== birthDate || (guest.data.activeStayId && current.activeStayId !== guest.data.activeStayId) ||
          !inHouse(current) || String(current.room || '').trim() !== room) return null;

      let stayId = current.activeStayId;
      if (!stayId) {
        // Older properties may have guests without a stay record.
        const stay = db.collection('stays').doc();
        stayId = stay.id;
        tx.set(stay, {
          tenantId: current.tenantId, guestId: guest.id, guestName: current.name || '',
          room, checkIn: current.checkIn || '', checkOut: current.checkOut || '',
          status: 'in_house', createdAt: FieldValue.serverTimestamp()
        });
        tx.update(ref, { activeStayId: stayId });
      }
      const checkout = current.checkOut || '';
      const end = /^\d{4}-\d{2}-\d{2}$/.test(checkout)
        ? Date.parse(checkout + 'T00:00:00+03:00') + 86400000 : Infinity;
      const expires = Math.min(Date.now() + 12 * 3600000, end);
      if (expires <= Date.now()) return null;
      tx.set(db.collection('verifiedGuestSessions').doc(request.auth.uid), {
        tenantId: tenant, guestId: guest.id, stayId, room, checkout, verifiedBy: 'birthDate',
        qrIdentityRevision: current.qrIdentityRevision || '',
        expiresAt: Timestamp.fromMillis(expires),
        verifiedAt: FieldValue.serverTimestamp()
      });
      return { guestId: guest.id, stayId, expires };
    });
  } catch (e) {
    console.error('verifiedGuestSessions write failed', e);
    return { ok: false };
  }
  if (!session) return { ok: false, reason: 'no_match' };
  await clearGuestLookupTarget(tenant, _normTr(surname));
  return { ok: true, room, guestName: String(guest.data.name || '').trim(), ...session };
});

function inHouse(guest) {
  return (!guest.status || guest.status === 'in_house') &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(guest.checkOut) || guest.checkOut >= _istanbulToday());
}

function matchesCurrentStay(guest, session) {
  return guest && inHouse(guest) && String(guest.tenantId).trim().toLowerCase() === session.tenantId &&
    guest.activeStayId === session.stayId && (guest.checkOut || '') === session.checkout &&
    (guest.qrIdentityRevision || '') === (session.qrIdentityRevision || '') &&
    String(guest.room || '').trim() === session.room;
}

// An open order list may receive no more snapshots after checkout.
// Notify every verified phone, rechecking current state for delayed events.
exports.refreshGuestOrderSessions = onDocumentWritten(
  { document: 'guestDirectory/{guestId}', region: REGION, retry: true },
  async event => {
    const before = event.data.before.data();
    const after = event.data.after.data();
    const identityChanged = after && ['name', 'surname', 'birthDate'].some(key => before?.[key] !== after[key]);
    const fields = ['status', 'room', 'activeStayId', 'checkOut', 'tenantId'];
    if (!before || (after && !identityChanged && fields.every(key => before[key] === after[key]))) return;
    const guestId = event.params.guestId;
    const sessions = await db.collection('verifiedGuestSessions').where('guestId', '==', guestId).get();
    for (const doc of sessions.docs) {
      await db.runTransaction(async tx => {
        const session = (await tx.get(doc.ref)).data();
        if (!session || session.guestId !== guestId) return;
        const guest = (await tx.get(db.collection('guestDirectory').doc(guestId))).data();
        const outdated = identityChanged && session.verifiedAt?.toMillis() < event.data.after.updateTime.toMillis();
        if (outdated || !matchesCurrentStay(guest, session)) tx.delete(doc.ref);
      });
    }
  }
);

async function verifiedStay(tx, uid, tenant) {
  const denied = new HttpsError('permission-denied', 'Aktif konaklamanızı doğrulayın.');
  const session = (await tx.get(db.collection('verifiedGuestSessions').doc(uid))).data();
  if (!session || session.verifiedBy !== 'birthDate' || !session.stayId || !session.guestId ||
      session.tenantId !== tenant || !(session.expiresAt?.toMillis() > Date.now())) throw denied;
  const guest = (await tx.get(db.collection('guestDirectory').doc(session.guestId))).data();
  if (!matchesCurrentStay(guest, session)) throw denied;
  return { session, guest };
}

// Ordinary service appointments use the same Istanbul calendar as CRM stays.
function resolveServiceSchedule(item, now, checkout) {
  const time = String(item.preferredTime || '');
  const explicit = String(item.preferredDate || '');
  if (!time && !explicit) return {};
  const fail = () => { throw new HttpsError('invalid-argument', 'Planlanan hizmet tarihi veya saati geçersiz.'); };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail();
  // Concierge has its own date/time fields; do not reinterpret them.
  if (item.transferDate && !explicit) return {};
  const today = new Date(now + 3 * 3600000).toISOString().slice(0, 10);
  let day = explicit || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail();
  let ms = Date.parse(day + 'T' + time + ':00+03:00');
  if (!Number.isFinite(ms) || new Date(ms + 3 * 3600000).toISOString().slice(0, 10) !== day) fail();
  if (!explicit && ms <= now) {
    ms += 86400000;
    day = new Date(ms + 3 * 3600000).toISOString().slice(0, 10);
  }
  if (ms <= now || (checkout && day > checkout)) fail();
  return { preferredDate: day, scheduledAtMs: ms, scheduleTimeZone: 'Europe/Istanbul' };
}

// Validate the complete basket against the live catalog in one transaction.
// Firestore rules cannot iterate over 20 items and their modifiers within
// the expression budget. Only legacy single-item writes use the direct path.
exports.createGuestRequest = onCall({ region: REGION }, async request => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const { tenant, stayId, orderId, items, currency, showPrices } = request.data || {};
  const invalid = () => { throw new HttpsError('invalid-argument', 'Sepeti kontrol edin.'); };
  const claim = request.auth.token?.tenantId;
  if (claim != null && claim !== tenant) throw new HttpsError('permission-denied', 'Otel eşleşmedi.');
  if (typeof orderId !== 'string' || !/^[a-zA-Z0-9]{20}$/.test(orderId) ||
      !Array.isArray(items) || !items.length || items.length > 20) invalid();
  const clip = (value, max) => String(value || '').slice(0, max);
  const ref = db.collection('guestOrders').doc(orderId);
  return db.runTransaction(async tx => {
    const { session, guest } = await verifiedStay(tx, uid, tenant);
    if (session.stayId !== stayId || session.room.includes('/')) invalid();
    const previous = (await tx.get(ref)).data();
    if (previous) {
      if (previous.sessionUid !== uid || previous.stayId !== stayId || previous.tenantId !== tenant) invalid();
      return { id: ref.id };
    }
    const access = await tx.get(db.collection('roomAccess').doc(tenant + '__' + session.room));
    if (access.data()?.open === false) throw new HttpsError('failed-precondition', 'Oda kapalı.');
    const scheduleNow = Date.now();
    const lines = [];
    for (const item of items) {
      const id = item?.catalogId;
      if (typeof id !== 'string' || !id || id.includes('/')) invalid();
      const product = (await tx.get(db.collection('requestCatalog').doc(id))).data();
      if (!product || product.tenantId !== tenant || product.active === false || !product.name) invalid();
      const category = clip(product.category, 60);
      const department = clip(String(product.department || '').trim() || orderBridge.deptByCat(category) || category, 60);
      if (lines.length && !orderBridge.sameDept(lines[0].department, department)) invalid();
      const maxQty = Math.min(10, Math.max(0, Number(product.maxQty) || 0));
      if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > (maxQty || 10)) invalid();
      const option = clip(item.option, 60);
      const choice = (product.options || []).find(o => clip(String(o?.name || o).trim(), 60) === option);
      if (product.options?.length && !choice) invalid();
      if (!Array.isArray(item.modifiers) || item.modifiers.length > 10) invalid();
      const seen = new Set();
      const modifiers = item.modifiers.map(m => {
        const mod = (product.modifiers || []).find(x => clip(String(x.name || '').trim(), 60) === m?.name);
        if (!mod || seen.has(m.name)) invalid();
        seen.add(m.name);
        const type = mod.type === 'extra' ? 'extra' : 'remove';
        const limit = type === 'extra' ? Math.min(10, Number(mod.maxQty) || 1) : 1;
        if (!Number.isInteger(m.qty) || m.qty < 1 || m.qty > limit) invalid();
        return { name: m.name, type, qty: m.qty, priceDelta: Number(mod.priceDelta) || 0 };
      });
      const extras = modifiers.reduce((sum, m) => sum + m.qty * m.priceDelta, 0);
      const price = Math.max(0, (Number(product.price) || 0) + (Number(choice?.priceDelta) || 0) + extras);
      if (!Number.isFinite(item.price) || price > 1000000 || Math.abs(price - item.price) > 0.001) invalid();
      lines.push({
        id: 'i' + lines.length + '_' + ref.id, catalogId: id, name: clip(product.name, 120),
        category, department, icon: clip(product.icon || '🛎️', 8), status: 'pending',
        price, qty: item.qty, maxQty, option, modifiers, note: clip(item.note, 160),
        ...resolveServiceSchedule(item, scheduleNow, guest.checkOut),
        preferredTime: clip(item.preferredTime, 10), transferFrom: clip(item.transferFrom, 80),
        transferTo: clip(item.transferTo, 80), transferDate: clip(item.transferDate, 10),
        transferTime: clip(item.transferTime, 5),
        etaMin: Math.max(0, Math.min(1440, Number(item.etaMin) || 0)),
        etaMax: Math.max(0, Math.min(1440, Number(item.etaMax) || 0))
      });
    }
    const now = Date.now();
    const timestamp = FieldValue.serverTimestamp();
    tx.set(ref, {
      tenantId: tenant, room: session.room, guestId: session.guestId, stayId,
      guestName: guest.name || '', sessionUid: uid, status: 'pending',
      items: lines, itemCount: lines.length, currency: clip(currency, 12) || '₺',
      showPrices: showPrices === true, total: lines.reduce((sum, line) => sum + line.price * line.qty, 0),
      statusLog: [{ status: 'pending', at: now, by: 'guest' }],
      createdAt: timestamp, createdAtMs: now, updatedAt: timestamp
    });
    return { id: ref.id };
  });
});

// Roommates can follow requests. Keep personal details, notes, folios and
// mutation rights on the original verified stay.
exports.getRoommateOrders = onCall({ region: REGION }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const tenant = request.data?.tenant;
  return db.runTransaction(async tx => {
    const { session } = await verifiedStay(tx, request.auth.uid, tenant);
    if (session.stayId !== request.data.stayId) {
      throw new HttpsError('permission-denied', 'Konaklama değişti.');
    }
    const rooms = [session.room];
    if (String(Number(session.room)) === session.room) rooms.push(Number(session.room));
    const directory = db.collection('guestDirectory').where('tenantId', '==', tenant);
    const occupants = [];
    for (const room of rooms) {
      const snapshot = await tx.get(directory.where('room', '==', room));
      occupants.push(...snapshot.docs);
    }
    const orders = [];
    for (const occupant of occupants) {
      const peer = occupant.data();
      if (occupant.id === session.guestId || !peer.activeStayId || !inHouse(peer)) continue;
      const matches = await tx.get(db.collection('guestOrders')
        .where('tenantId', '==', tenant).where('stayId', '==', peer.activeStayId));
      for (const doc of matches.docs) {
        const order = doc.data();
        if (order.guestId !== occupant.id || String(order.room) !== session.room) continue;
        orders.push({
          id: doc.id, shared: true, status: order.status || 'pending',
          createdAtMs: order.createdAt?.toMillis?.() || order.createdAtMs || 0,
          items: (order.items || []).map(item => ({
            name: item.name || '', qty: item.qty || 1, status: item.status || order.status || 'pending',
            department: item.department || '', category: item.category || '',
            icon: item.icon || '', etaMin: item.etaMin || 0, etaMax: item.etaMax || 0
          }))
        });
      }
    }
    return { orders };
  });
});

async function requireOrderStay(tx, uid, order) {
  const { session } = await verifiedStay(tx, uid, order.tenantId);
  if (session.guestId !== order.guestId || session.stayId !== order.stayId) {
    throw new HttpsError('permission-denied', 'Aktif konaklamanızı doğrulayın.');
  }
}

function guestOrderItemPatch(raw) {
  const d = raw || {};
  const patch = {};
  if (d.qty !== undefined) {
    const qty = Number(d.qty);
    if (!isFinite(qty) || qty < 1 || qty > 10) return null;
    patch.qty = qty;
  }
  if (d.note !== undefined) {
    patch.note = String(d.note || '').slice(0, 300);
  }
  return Object.keys(patch).length ? patch : null;
}

function findOrderItemIndex(items, itemId) {
  return items.findIndex((it, i) => String((it && it.id) || ('i' + i)) === itemId);
}

// ── Misafir↔personel çift-yönlü senkron — paylaşılan yardımcılar ───────
// Personel→misafir yönü zaten onReservationUpdate ile vardı; bu yardımcılar
// EKSİK olan misafir→personel yönünü (kalem iptal/düzenle + tüm sipariş
// iptali) kapatan üç çağrı noktasında (updateGuestOrderItem,
// cancelGuestOrderItem, cancelGuestOrder) tekrarı önler.
//
// Bir kalem YA guestLogs (cur.logId) YA DA reservations (cur.resId) aynası
// taşır, asla ikisini birden (order-bridge.js her kalemi ikisinden yalnızca
// birine yönlendirir) — guestLogs'ta 'Cancelled' durumu yok (yalnızca
// Following/InProgress/Solved, hâlâ dokunulmamışsa doğrudan SİLİNİR);
// reservations'ta normal bir terminal 'Cancelled' durumu VAR (Concierge
// panelinde her yerde kullanılıyor, silmek denetim izini kaybettirir —
// yalnızca status çevrilir).
// Misafirin bir kalemi hâlâ değiştirebileceği DURUMLAR. Personel işi
// üstlenmediği sürece (guestLogs 'Following' / reservations 'Pending')
// 'pending' VE 'confirmed' aşamalarında düzenleme/iptal açıktır — otel
// talebi onaylamış olabilir ama daha hazırlamaya başlamamıştır. 'in_progress'
// ile birlikte kapanır: mutfak/kat hazırlığa başladıktan sonra sipariş
// altından değişmemeli.
const GUEST_EDITABLE_ITEM_STATUSES = ['pending', 'confirmed'];
function itemStatusEditable(cur) {
  return GUEST_EDITABLE_ITEM_STATUSES.indexOf((cur && cur.status) || 'pending') !== -1;
}
function canCancelItem(cur, linkedData) {
  if (cur.logId) return !linkedData || linkedData.status === 'Following';
  if (cur.resId) return !linkedData || linkedData.status === 'Pending';
  return true;
}
// Bağlı kayıt (guestLogs/reservations) GERÇEKTEN bu siparişin mi? Kalemin
// logId/resId alanı eskiden misafirin kendi yazdığı sipariş dokümanından
// geldiği için güvenilir değildi (firestore.rules artık bu alanları
// oluşturmada reddediyor; bu kontrol mevcut veri ve derinlemesine savunma
// içindir): eşleşmiyorsa kayıt YOK sayılır — silinmez, değiştirilmez.
function linkedBelongs(linkedData, order, orderId) {
  if (!linkedData) return false;
  return String(linkedData.orderId || '') === String(orderId || '')
    && String(linkedData.tenantId || '') === String((order && order.tenantId) || '');
}
function computeOrderTotal(items) {
  return items.reduce((s, it) =>
    s + ((it.status || 'pending') === 'cancelled' ? 0 : (Number(it.price) || 0) * (Number(it.qty) || 0)), 0);
}
// panel.js'in syncOrderItem'ıyla AYNI rollup mantığı: tüm kalemler iptal
// edildiyse sipariş de iptal olur; tümü bitti/iptal ise tamamlandı sayılır;
// aksi halde mevcut sipariş durumu korunur (yalnızca yükselir, asla geri
// inmez — bkz. onReservationUpdate'teki AYNI bilinçli sınırlama).
function rollupOrderStatus(items, currentStatus) {
  const allCancelled = items.every((it) => (it.status || 'pending') === 'cancelled');
  const allDone = items.length > 0 && items.every((it) =>
    (it.status || 'pending') === 'completed' || (it.status || 'pending') === 'cancelled');
  return allCancelled ? 'cancelled' : (allDone ? 'completed' : currentStatus);
}
// Misafir bir Concierge/Transfer kalemini iptal ettiğinde personele
// bildirim — onGuestOrderCreate'in "yeni Concierge talebi" bildirimiyle
// AYNI departman-fallback deseni (Concierge yoksa Ön Büro/Front/Resepsiyon)
// ve AYNI deterministik-ID idempotency kuralı ('qr_cancel_...', merge:true).
async function notifyConciergeCancel(tenantId, room, guestName, resName, orderId, itemId) {
  try {
    const staffAll = await db.collection('systemUsers').where('tenantId', '==', tenantId).get();
    const deptOf = (d) => String((d.data() || {}).department || '').toLocaleLowerCase('tr-TR');
    let recips = staffAll.docs.filter((d) => /concierge|konsiyerj/.test(deptOf(d)));
    if (!recips.length) recips = staffAll.docs.filter((d) => /ön ?büro|onburo|front|resepsiyon/.test(deptOf(d)));
    if (!recips.length) return;
    const title = '✖️ Misafir talebi iptal etti' + (room ? ' · Oda ' + room : '');
    const body = (resName || 'Concierge talebi') + (guestName ? ' — ' + guestName : '');
    const nb = db.batch();
    recips.forEach((d) => {
      nb.set(db.collection('notifications').doc('qr_cancel_' + orderId + '_' + itemId + '_' + d.id), {
        tenantId, toUid: d.id, toUsername: (d.data() || {}).username || '',
        fromUid: 'system', fromUsername: 'QR-Misafir',
        title, body, recordId: orderId, type: 'guestOrder', read: false,
        createdAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await nb.commit();
  } catch (e) { console.error('notifyConciergeCancel failed', e); }
}

// Resolve note-change recipients inside the same transaction as the edit.
async function guestNoteRecipients(tx, order, item, linked) {
  const cfg = await tx.get(db.collection('notifyConfig').doc(order.tenantId));
  if (cfg.data()?.guestOrderEnabled === false) return [];
  const staff = await tx.get(db.collection('systemUsers').where('tenantId', '==', order.tenantId));
  const active = staff.docs.filter(d => d.data().active !== false && d.data().disabled !== true);
  const owner = String(linked?.acknowledgedBy || '').trim().toLocaleLowerCase('tr-TR');
  const assigned = linked?.assignedTo || order.assignedTo;
  const direct = active.filter(d => owner
    ? String(d.data().username || '').trim().toLocaleLowerCase('tr-TR') === owner
    : assigned && d.id === assigned);
  if (direct.length) return direct.slice(0, 1);
  const dept = linked?.department || item.department || orderBridge.deptByCat(item.category);
  let targets = active.filter(d => dept && orderBridge.sameDept(d.data().department, dept));
  if (!targets.length && item.resId) {
    targets = active.filter(d => /concierge|konsiyerj/.test(String(d.data().department || '').toLocaleLowerCase('tr-TR')));
  }
  if (!targets.length) targets = active.filter(d => orderBridge.sameDept(d.data().department, 'Ön Büro') || ['admin','manager'].includes(String(d.data().role || '').toLowerCase()));
  return targets.slice(0, 200);
}
// Durable per-item reminder. Transaction rechecks the current stay and both
// workflow records, and commits the reminder marker with recipient notices.
async function runServiceReminders(now = Date.now()) {
  const due = await db.collection('guestLogs')
    .where('reminderDueAtMs', '<=', now).orderBy('reminderDueAtMs').limit(100).get();
  const result = { scanned: due.size, sent: 0, skipped: 0, deferred: 0, errors: 0 };
  for (const doc of due.docs) {
    try {
      const outcome = await db.runTransaction(async tx => {
        const log = (await tx.get(doc.ref)).data();
        if (!log || !Number.isFinite(log.reminderDueAtMs) || log.reminderDueAtMs > now) return 'skipped';
        const finish = reason => {
          tx.update(doc.ref, { reminderDueAtMs: FieldValue.delete(), reminderOutcome: reason, reminderProcessedAt: FieldValue.serverTimestamp() });
          return 'skipped';
        };
        if (log.source !== 'guest-order' || !log.orderId || !log.itemId ||
            !['Following', 'InProgress'].includes(log.status) || !Number.isFinite(log.scheduledAtMs)) return finish('inactive');
        const order = (await tx.get(db.collection('guestOrders').doc(log.orderId))).data();
        const item = order?.items?.find(i => i.id === log.itemId && i.logId === doc.id);
        if (!order || order.tenantId !== log.tenantId || !item ||
            ['cancelled', 'completed'].includes(order.status) ||
            !['pending', 'confirmed', 'in_progress'].includes(item.status || 'pending') ||
            item.scheduledAtMs !== log.scheduledAtMs || !order.guestId) return finish('order_inactive');
        const guest = (await tx.get(db.collection('guestDirectory').doc(order.guestId))).data();
        if (!guest || !inHouse(guest) || guest.tenantId !== order.tenantId ||
            guest.activeStayId !== order.stayId || String(guest.room) !== String(order.room)) return finish('stay_inactive');
        const config = (await tx.get(db.collection('notifyConfig').doc(order.tenantId))).data() || {};
        if (config.guestOrderEnabled === false) return finish('notifications_disabled');
        const recipients = await guestNoteRecipients(tx, order, item, log);
        if (!recipients.length) {
          tx.update(doc.ref, { reminderDueAtMs: now + 5 * 60000, reminderOutcome: 'no_recipient' });
          return 'deferred';
        }
        for (const recipient of recipients) {
          const id = 'qr_reminder_' + crypto.createHash('sha256').update(JSON.stringify([doc.id, item.scheduledAtMs, recipient.id])).digest('hex');
          tx.set(db.collection('notifications').doc(id), {
            tenantId: order.tenantId, toUid: recipient.id, toUsername: recipient.data().username || '',
            fromUid: 'system', fromUsername: 'Hotizy',
            title: 'Planlanan hizmet hatırlatması · Oda ' + String(order.room || ''),
            body: String(item.name || '') + ' — ' + item.preferredDate + ' ' + item.preferredTime,
            recordId: doc.id, type: 'request', read: false, createdAt: FieldValue.serverTimestamp()
          });
        }
        tx.update(doc.ref, { reminderDueAtMs: FieldValue.delete(), reminderOutcome: 'sent', reminderSentAt: FieldValue.serverTimestamp() });
        return 'sent';
      });
      result[outcome]++;
    } catch (e) { result.errors++; console.error('service reminder failed', doc.id, e); }
  }
  return result;
}
exports.scheduledServiceReminders = require('firebase-functions/v2/scheduler').onSchedule({
  region: REGION, schedule: 'every 1 minutes', timeoutSeconds: 120, maxInstances: 1
}, async () => { console.log('service reminders', await runServiceReminders()); });

// Only the local emulator exposes the deterministic test entry point.
if (process.env.FUNCTIONS_EMULATOR === 'true') {
  exports.testServiceReminders = onCall({ region: REGION }, async request => {
    if (process.env.FUNCTIONS_EMULATOR !== 'true' || !request.auth) throw new HttpsError('permission-denied', 'Test only.');
    return runServiceReminders();
  });
}

function writeGuestNoteNotifications(tx, recipients, order, orderId, item, revision, note) {
  for (const recipient of recipients) {
    const id = 'qr_note_' + crypto.createHash('sha256').update(JSON.stringify([orderId, item.id, revision, recipient.id])).digest('hex');
    tx.set(db.collection('notifications').doc(id), {
      tenantId: order.tenantId, toUid: recipient.id, toUsername: recipient.data().username || '',
      fromUid: 'system', fromUsername: 'QR-Misafir',
      title: 'Misafir notu güncellendi · Oda ' + String(order.room || ''),
      body: String(item.name || '').slice(0, 120) + ' — ' + (note || 'Not kaldırıldı.'),
      recordId: item.logId || orderId, type: item.logId ? 'request' : 'guestOrder',
      read: false, createdAt: FieldValue.serverTimestamp()
    });
  }
}

exports.updateGuestOrderItem = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const orderId = String(d.orderId || '').trim().slice(0, 200);
  const itemId = String(d.itemId || '').trim().slice(0, 200);
  if (!orderId || !itemId) throw new HttpsError('invalid-argument', 'orderId/itemId gerekli.');
  const patch = guestOrderItemPatch(d.patch);
  const noteOnly = d.patch && Object.keys(d.patch).length === 1 && typeof d.patch.note === 'string';
  if (!patch) throw new HttpsError('invalid-argument', 'Geçersiz değişiklik.');

  const orderRef = db.collection('guestOrders').doc(orderId);
  try {
    await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw new HttpsError('not-found', 'Sipariş bulunamadı.');
      const order = orderSnap.data() || {};
      await requireOrderStay(tx, request.auth.uid, order);
      if (['cancelled', 'completed'].includes(order.status)) throw new HttpsError('failed-precondition', 'Bu sipariş iptal edilmiş.');
      const items = Array.isArray(order.items) ? order.items.slice() : [];
      const idx = findOrderItemIndex(items, itemId);
      if (idx === -1) throw new HttpsError('not-found', 'Kalem bulunamadı.');
      const cur = items[idx];
      if (!itemStatusEditable(cur) && !(noteOnly && cur.status === 'in_progress')) {
        throw new HttpsError('failed-precondition', 'Bu kalem artık düzenlenemez (personel üstlendi).');
      }

      let logRef = null, logExists = false, logSnapData = null;
      if (cur.logId) {
        logRef = db.collection('guestLogs').doc(cur.logId);
        const logSnap = await tx.get(logRef);
        logExists = logSnap.exists && linkedBelongs(logSnap.data(), order, orderId);
        logSnapData = logExists ? logSnap.data() : null;
        if (!logExists || logSnapData.itemId !== itemId || (!canCancelItem(cur, logSnapData) && !(noteOnly && logSnapData.status === 'InProgress'))) {
          throw new HttpsError('failed-precondition', 'Bu kalem artık düzenlenemez (personel üstlendi).');
        }
      }
      let resRef = null, resExists = false, resSnapData = null;
      if (cur.resId) {
        resRef = db.collection('reservations').doc(cur.resId);
        const resSnap = await tx.get(resRef);
        resExists = resSnap.exists && linkedBelongs(resSnap.data(), order, orderId);
        resSnapData = resExists ? resSnap.data() : null;
        if (!resExists || resSnapData.itemId !== itemId || (!canCancelItem(cur, resSnapData) && !(noteOnly && resSnapData.status === 'Confirmed'))) {
          throw new HttpsError('failed-precondition', 'Bu kalem artık düzenlenemez (personel üstlendi).');
        }
      }

      if (!itemStatusEditable(cur) && !logExists && !resExists) {
        throw new HttpsError('failed-precondition', 'Personel kaydı bulunamadı.');
      }
      const updated = Object.assign({}, cur, patch);
      const noteChanged = Object.prototype.hasOwnProperty.call(patch, 'note') &&
        String(cur.note || '') !== String(updated.note || '');
      if (noteOnly && !noteChanged) return;
      const recipients = noteChanged ? await guestNoteRecipients(tx, order, cur, logSnapData || resSnapData) : [];
      if (noteChanged) {
        updated.noteRevision = (Number(cur.noteRevision) || 0) + 1;
        writeGuestNoteNotifications(tx, recipients, order, orderId, updated, updated.noteRevision, updated.note);
      }
      items[idx] = updated;
      // order.total gönderim anında dondurulmuş bir toplamdı — qty burada
      // değiştiğinde yeniden hesaplanmazsa misafirin takip ekranındaki
      // "Toplam" eski (yanlış) değerde donup kalırdı. İptal edilmiş kalemler
      // toplamdan hariç tutulur (cancelGuestOrderItem ile AYNI formül).
      const total = computeOrderTotal(items);
      tx.update(orderRef, { items, total, updatedAt: FieldValue.serverTimestamp() });
      // tx.update() var OLMAYAN bir dokümanda çağrılırsa Firestore transaction
      // NOT_FOUND ile TÜMÜNÜ geri alır (yukarıdaki guestOrders yazımı dahil) —
      // bağlı log/rezervasyon kaydı silinmiş olabilir (bkz. çift-yönlü senkron
      // denetimi: canCancelItem zaten bu durumu tolere edecek şekilde
      // yazılmıştı ama buradaki yazım .exists kontrolünü unutmuştu).
      if (logRef && logExists) {
        tx.update(logRef, {
          complaint: orderBridge.itemComplaintText(updated),
          updates: FieldValue.arrayUnion({
            user: 'QR-Misafir', text: 'Misafir talebi güncelledi.',
            time: hhmmIstanbul(), timestamp: Date.now(), isSystem: true
          })
        });
      }
      // Concierge/Transfer kalemleri: misafirin düzenlediği not/adet
      // Concierge panelindeki notes alanına da yansıtılmazsa misafir
      // "başarıyla düzenledim" görür ama personel eski notu görmeye devam
      // ederdi (bkz. çift-yönlü senkron denetimi).
      // mergeGuestNote: personelin `notes` alanına yazdığı satırları KORUR.
      // Eskiden reservationNotesText'in çıktısı alanın TAMAMINI eziyordu —
      // misafir adet/not düzenlediğinde personelin yazdığı (ör. "Sürücü
      // Ahmet atandı") bilgi sessizce siliniyordu.
      if (resRef && resExists) {
        tx.update(resRef, { notes: orderBridge.mergeGuestNote(resSnapData && resSnapData.notes, updated) });
      }
    });
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error('updateGuestOrderItem failed', e);
    throw new HttpsError('internal', 'Güncelleme başarısız.');
  }
  return { ok: true };
});

exports.cancelGuestOrderItem = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const orderId = String(d.orderId || '').trim().slice(0, 200);
  const itemId = String(d.itemId || '').trim().slice(0, 200);
  if (!orderId || !itemId) throw new HttpsError('invalid-argument', 'orderId/itemId gerekli.');

  const orderRef = db.collection('guestOrders').doc(orderId);
  let notify = null; // yalnızca bir reservations kaydı gerçekten iptal edildiyse doldurulur
  try {
    await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw new HttpsError('not-found', 'Sipariş bulunamadı.');
      const order = orderSnap.data() || {};
      await requireOrderStay(tx, request.auth.uid, order);
      if (order.status === 'cancelled') throw new HttpsError('failed-precondition', 'Bu sipariş zaten iptal edilmiş.');
      const items = Array.isArray(order.items) ? order.items.slice() : [];
      const idx = findOrderItemIndex(items, itemId);
      if (idx === -1) throw new HttpsError('not-found', 'Kalem bulunamadı.');
      const cur = items[idx];
      if (!itemStatusEditable(cur)) {
        throw new HttpsError('failed-precondition', 'Bu kalem artık iptal edilemez (personel üstlendi).');
      }

      let logRef = null;
      let deleteLog = false;
      if (cur.logId) {
        logRef = db.collection('guestLogs').doc(cur.logId);
        const logSnap = await tx.get(logRef);
        const logOurs = logSnap.exists && linkedBelongs(logSnap.data(), order, orderId);
        if (!canCancelItem(cur, logOurs ? logSnap.data() : null)) {
          throw new HttpsError('failed-precondition', 'Bu kalem artık iptal edilemez (personel üstlendi).');
        }
        if (logOurs) deleteLog = true;
      }
      let resRef = null;
      let resExists = false;
      if (cur.resId) {
        resRef = db.collection('reservations').doc(cur.resId);
        const resSnap = await tx.get(resRef);
        resExists = resSnap.exists && linkedBelongs(resSnap.data(), order, orderId);
        if (!canCancelItem(cur, resExists ? resSnap.data() : null)) {
          throw new HttpsError('failed-precondition', 'Bu kalem artık iptal edilemez (personel üstlendi).');
        }
        if (resExists) {
          notify = { tenantId: order.tenantId, room: order.room, guestName: order.guestName, resName: (resSnap.data() || {}).resName, orderId, itemId: cur.id || itemId };
        }
      }

      items[idx] = Object.assign({}, cur, { status: 'cancelled' });
      const newStatus = rollupOrderStatus(items, order.status);
      // updateGuestOrderItem ile AYNI formül — iptal edilen kalem artık
      // toplamdan düşer, misafir takip ekranında güncel tutarı görür.
      const total = computeOrderTotal(items);
      tx.update(orderRef, { items, status: newStatus, total, updatedAt: FieldValue.serverTimestamp() });
      if (logRef && deleteLog) tx.delete(logRef);
      // resExists guard'ı YOKTU — silinmiş bir rezervasyona tx.update() TÜM
      // transaction'ı (yukarıdaki guestOrders yazımı dahil) NOT_FOUND ile geri
      // alıyordu; guestLogs dalı (deleteLog) zaten aynı korumayı yapıyordu.
      if (resRef && resExists) tx.update(resRef, { status: 'Cancelled', cancelledBy: 'guest', cancelledAt: FieldValue.serverTimestamp() });
    });
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error('cancelGuestOrderItem failed', e);
    throw new HttpsError('internal', 'İptal başarısız.');
  }
  if (notify) await notifyConciergeCancel(notify.tenantId, notify.room, notify.guestName, notify.resName, notify.orderId, notify.itemId);
  return { ok: true };
});

// ── Tüm siparişi iptal et (misafir) ─────────────────────────────────────
// Eskiden guest-order.js'in cancelOrder() fonksiyonu doğrudan bir client
// `.update({status:'cancelled'})` yazıyordu — hiçbir bağlı guestLogs/
// reservations dokümanına dokunmuyordu (bkz. çift-yönlü senkron denetimi).
// Bu callable, cancelGuestOrderItem'in AYNI mantığını TÜM hâlâ 'pending'
// kalemlere tek bir transaction'da uygular; personel tarafından zaten ele
// alınmış/alınmakta olan kalemler dokunulmadan bırakılır (hata fırlatılmaz
// — "make it so" davranışı: sipariş zaten (kısmen) iptal edilebilir olduğu
// kadar iptal edilir).
exports.cancelGuestOrder = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const orderId = String(d.orderId || '').trim().slice(0, 200);
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId gerekli.');

  const orderRef = db.collection('guestOrders').doc(orderId);
  const notifications = [];
  try {
    await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw new HttpsError('not-found', 'Sipariş bulunamadı.');
      const order = orderSnap.data() || {};
      await requireOrderStay(tx, request.auth.uid, order);
      if (order.status === 'cancelled') return; // zaten iptal — idempotent no-op

      const items = Array.isArray(order.items) ? order.items.slice() : [];
      // Firestore transaction kuralı: TÜM okumalar TÜM yazımlardan önce —
      // önce ilgili tüm guestLogs/reservations dokümanlarını oku.
      // 'confirmed' kalemler de dahil: otel talebi onaylamış olabilir ama
      // hazırlığa başlamadıysa (bağlı kayıt hâlâ 'Following'/'Pending')
      // misafir iptal edebilir — canCancelItem asıl kapıyı çizmeye devam
      // ediyor (bkz. itemStatusEditable).
      const pendingIdx = items
        .map((it, i) => ({ it, i }))
        .filter(({ it }) => itemStatusEditable(it) && (it.logId || it.resId));
      const linkedSnaps = await Promise.all(pendingIdx.map(({ it }) => {
        const ref = it.logId ? db.collection('guestLogs').doc(it.logId) : db.collection('reservations').doc(it.resId);
        return tx.get(ref);
      }));

      pendingIdx.forEach(({ it, i }, k) => {
        const snap = linkedSnaps[k];
        const ours = snap.exists && linkedBelongs(snap.data(), order, orderId);
        const linkedData = ours ? snap.data() : null;
        if (!canCancelItem(it, linkedData)) return; // personel zaten üstlenmiş — dokunma
        items[i] = Object.assign({}, it, { status: 'cancelled' });
        if (it.logId) {
          if (ours) tx.delete(snap.ref);
        } else if (it.resId) {
          // snap.exists guard'ı YOKTU — silinmiş bir rezervasyona tx.update()
          // TÜM transaction'ı NOT_FOUND ile geri alıyordu (bkz. logId dalındaki
          // AYNI koruma deseni hemen yukarıda).
          if (ours) {
            tx.update(snap.ref, { status: 'Cancelled', cancelledBy: 'guest', cancelledAt: FieldValue.serverTimestamp() });
            notifications.push({ tenantId: order.tenantId, room: order.room, guestName: order.guestName, resName: (linkedData || {}).resName, orderId, itemId: it.id || String(i) });
          }
        }
      });

      const newStatus = rollupOrderStatus(items, order.status);
      const total = computeOrderTotal(items);
      tx.update(orderRef, { items, status: newStatus, total, updatedAt: FieldValue.serverTimestamp() });
    });
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error('cancelGuestOrder failed', e);
    throw new HttpsError('internal', 'İptal başarısız.');
  }
  await Promise.all(notifications.map((n) => notifyConciergeCancel(n.tenantId, n.room, n.guestName, n.resName, n.orderId, n.itemId)));
  return { ok: true };
});

// ── QR talep değerlendirmesi (1-5 yıldız) ──────────────────────────────
// ŞU AN ÇAĞRILMIYOR: misafire tamamlanan talep sonrası çıkan değerlendirme
// modalı kullanıcı isteğiyle kaldırıldı (bkz. js/modules/guest-order.js).
// Callable ve serviceRatings koleksiyonu BİLİNÇLİ olarak yerinde bırakıldı —
// halihazırda toplanmış puanlar Raporlar'da okunabilir kalsın ve özellik
// istenirse istemci tarafı tek dosyayla geri açılabilsin diye.
// Misafir, tamamlanmış bir sipariş kalemini değerlendirir — yalnızca
// guestLogs-bağlı (F&B/Housekeeping/Teknik Servis) kalemler için: Concierge/
// Transfer (resId) kalemleri bugün hiç 'completed'e ulaşamıyor (bkz.
// onReservationUpdate'teki 'Done' ölü kodu), bu yüzden cur.resId kontrolü
// aşağıda salt savunma amaçlı. serviceRatings koleksiyonu tamamen client'a
// kapalı (firestore.rules) — tek yazım yolu bu callable; idempotency
// order-bridge.js'nin logId/resId damgalama deseniyle AYNI: deterministik ID
// + kalemin kendi ratedAt alanına damgalanan "zaten değerlendirildi" bayrağı.
exports.submitItemRating = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const orderId = String(d.orderId || '').trim().slice(0, 200);
  const itemId = String(d.itemId || '').trim().slice(0, 200);
  const stars = Math.round(Number(d.stars));
  if (!orderId || !itemId) throw new HttpsError('invalid-argument', 'orderId/itemId gerekli.');
  if (!(stars >= 1 && stars <= 5)) throw new HttpsError('invalid-argument', 'Geçersiz puan.');

  const orderRef = db.collection('guestOrders').doc(orderId);
  const ratingRef = db.collection('serviceRatings').doc('qr_rating_' + orderBridge.safeId(orderId) + '_' + orderBridge.safeId(itemId));
  try {
    await db.runTransaction(async (tx) => {
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw new HttpsError('not-found', 'Sipariş bulunamadı.');
      const order = orderSnap.data() || {};
      await requireOrderStay(tx, request.auth.uid, order);
      const items = Array.isArray(order.items) ? order.items.slice() : [];
      const idx = findOrderItemIndex(items, itemId);
      if (idx === -1) throw new HttpsError('not-found', 'Kalem bulunamadı.');
      const cur = items[idx];
      if ((cur.status || 'pending') !== 'completed') throw new HttpsError('failed-precondition', 'Bu kalem henüz tamamlanmadı.');
      // (Eskiden burada Concierge/Transfer kalemleri REDDEDİLİYORDU: o zaman
      //  panelde "Tamamlandı" aksiyonu yoktu, dolayısıyla bu kalemler hiç
      //  'completed' olamıyor ve puanlama anlamsız kalıyordu. Artık
      //  concierge.js'te Tamamlandı var, Concierge hizmetleri de
      //  değerlendirilebilir — yukarıdaki 'completed' ön koşulu zaten
      //  hizmetin fiilen verildiğini garanti ediyor.)
      if (cur.ratedAt) throw new HttpsError('failed-precondition', 'Bu kalem zaten değerlendirildi.');

      // Firestore does not allow serverTimestamp transforms inside array elements.
      items[idx] = Object.assign({}, cur, { rating: stars, ratedAt: Timestamp.now() });
      tx.update(orderRef, { items, updatedAt: FieldValue.serverTimestamp() });
      tx.set(ratingRef, {
        tenantId: order.tenantId, orderId, itemId, room: order.room || '',
        department: cur.department || '', category: cur.category || '', name: cur.name || '',
        stars, createdAt: FieldValue.serverTimestamp()
      });
    });
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error('submitItemRating failed', e);
    throw new HttpsError('internal', 'Değerlendirme kaydedilemedi.');
  }
  return { ok: true };
});

// The profile and the order list share the same verified stay.
const guestStay = require('./guest-stay');
exports.getGuestStay = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const tenant = String(request.data?.tenant || '').trim().toLowerCase();
  const { guest, session } = await db.runTransaction(tx => verifiedStay(tx, request.auth.uid, tenant));
  if (request.data.stayId !== session.stayId || request.data.guestId !== session.guestId) {
    throw new HttpsError('permission-denied', 'Aktif konaklamanızı doğrulayın.');
  }
  if (!(await checkGuestLookupRateLimit(request, tenant, session.room))) return { ok: false };
  const forStay = collection => db.collection(collection)
    .where('tenantId', '==', tenant)
    .where('guestId', '==', session.guestId)
    .where('stayId', '==', session.stayId);

  const [chargesSnap, resSnap] = await Promise.all([
    forStay('folioCharges').where('status', '==', 'open').limit(100).get(),
    forStay('reservations').limit(50).get()
  ]);
  // Para birimleri ASLA karıştırılmadan gruplanır (ör. Concierge'in EUR
  // rezervasyonu ile restoranın ₺ adisyonu tek bir sayıda toplanamaz — bu,
  // misafirin oda hesabında yanlış tutar/birim görmesine yol açan hataydı).
  // Eski (bu düzeltmeden önce yazılmış) kayıtlarda `currency` alanı yoktur;
  // kaynağa göre o zamanki gerçek varsayılana düşülür (concierge→EUR,
  // restaurant→TRY) — yeni yazımların hepsi artık currency taşıyor.
  const folioGroups = {}; // { EUR: {total,count,items}, TRY: {...} }
  if (!chargesSnap.empty) {
    const charges = chargesSnap.docs.map(doc => doc.data());
    // Ekstre ayrıntısı: restoran harcamasının ADİSYONU (kalemler, KDV,
    // indirim) ve concierge harcamasının REZERVASYONU tek getAll ile okunur.
    // Okunamazsa ekstre ayrıntısız (yalnızca tutar/kaynak) döner — misafir
    // yine de oda hesabını görür. Hangi alanların misafire gittiği
    // functions/guest-stay.js'te AÇIKÇA seçilir (personel notu vb. gitmez).
    const checksById = {}, resById = {};
    try {
      const ids = guestStay.linkedIds(charges, 40);
      const refs = ids.checkIds.map((id) => db.collection('restChecks').doc(id))
        .concat(ids.resIds.map((id) => db.collection('reservations').doc(id)));
      if (refs.length) {
        const snaps = await db.getAll(...refs);
        snaps.forEach((sn) => {
          if (!sn.exists) return;
          if (sn.ref.parent.id === 'restChecks') checksById[sn.id] = sn.data();
          else resById[sn.id] = sn.data();
        });
      }
    } catch (e) {
      console.warn('getGuestStay detail read failed', e && e.message);
    }
    charges.forEach((c) => {
      const amount = Number(c.amount) || 0;
      const currency = c.currency || (c.source === 'restaurant' ? 'TRY' : 'EUR');
      const g = folioGroups[currency] || (folioGroups[currency] = { currency, total: 0, count: 0, items: [] });
      g.total += amount;
      g.count += 1;
      g.items.push(guestStay.folioItemView(c, tenant, checksById, resById));
    });
    Object.values(folioGroups).forEach((g) => { g.total = guestStay.round2(g.total); g.items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); });
  }
  const folioByCurrency = Object.values(folioGroups).sort((a, b) => b.total - a.total);

  const reservations = resSnap.docs.map(doc => guestStay.reservationView(doc.data()))
    .sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));

  return {
    ok: true,
    checkIn: String(guest.checkIn || ''),
    checkOut: String(guest.checkOut || ''),
    // Para birimi başına ayrı grup — bkz. yukarıdaki not. Her grup en fazla
    // 30 kalem taşır.
    folio: folioByCurrency.map((g) => Object.assign({}, g, { items: g.items.slice(0, 30) })),
    reservations: reservations.slice(0, 30)
  };
});

// ── Tek seferlik göç: tenantId'siz (etiketsiz) eski dokümanları kurucu otele
//    ('mgallery') etiketle. Fail-closed kurallara/koda geçmeden ÖNCE superadmin
//    bunu çalıştırmalı; aksi halde çok-kiracılık öncesi etiketsiz veriler ve
//    kullanıcılar fail-closed sonrası erişilemez kalır. İdempotent: zaten
//    etiketli dokümanlara dokunmaz. İstenirse {tenant, collections} verilebilir.
const BACKFILL_COLLECTIONS = [
  'systemUsers', 'reservations', 'guestLogs', 'guestDirectory',
  'guestOrders', 'restChecks', 'tickets', 'notifications', 'presence', 'issueTopics'
];
exports.backfillTenantTags = onCall({ region: REGION, timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');

  const d = request.data || {};
  const tenant = (typeof d.tenant === 'string' && /^[a-z0-9-]{2,24}$/.test(d.tenant)) ? d.tenant : 'mgallery';
  const cols = (Array.isArray(d.collections) && d.collections.length)
    ? d.collections.filter((c) => BACKFILL_COLLECTIONS.includes(c))
    : BACKFILL_COLLECTIONS;

  const result = {};
  for (const col of cols) {
    let scanned = 0; let tagged = 0; let last = null;
    // Doküman-id sırasıyla sayfalayarak tüm koleksiyonu tara (Firestore'da
    // "alan yok" sorgusu olmadığından istemci-tarafı kontrol gerekir).
    // eslint-disable-next-line no-constant-condition
    while (true) {
      let q = db.collection(col).orderBy(FieldPath.documentId()).limit(400);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      if (snap.empty) break;
      const batch = db.batch();
      let n = 0;
      snap.forEach((doc) => {
        scanned++;
        const dd = doc.data() || {};
        if (dd.tenantId === undefined || dd.tenantId === null || dd.tenantId === '') {
          batch.set(doc.ref, { tenantId: tenant }, { merge: true });
          n++;
        }
      });
      if (n) { await batch.commit(); tagged += n; }
      last = snap.docs[snap.docs.length - 1];
      if (snap.size < 400) break;
    }
    result[col] = { scanned, tagged };
  }
  return { ok: true, tenant, result };
});

// ── Kimlik migrasyonu backfill'i: eski kayıtlara guestId/stayId damgala ──
// Misafir adı + oda numarası kimlik OLARAK kullanılmayı bırakıyor (bkz.
// js/core/guest-directory.js): guestId kişiyi, stayId tek bir konaklamayı
// tanımlar; isim/oda yalnızca gösterim snapshot'ı. Bu fonksiyon (superadmin,
// tenant başına çalıştırılır):
//   1) guestDirectory'den stays açar: in_house/pre_arrival → aktif stay
//      (activeStayId işaretlenir); checked_out → kapalı tarihçe stay'i
//      (guest dokümanına stayBackfilled konur — idempotens).
//   2) guestLogs/reservations/guestOrders/folioCharges/restChecks içinde
//      guestId'siz kayıtları normalize edilmiş İSİM eşleşmesiyle damgalar.
//      stayId yalnızca kayıt tarihi konaklamanın checkIn/checkOut penceresine
//      düşüyorsa (veya konaklama hâlâ açıksa) eklenir.
//   3) Eşleşmeyen veya BİRDEN FAZLA misafire eşleşen kayıtlar ASLA tahmin
//      edilmez — migrationReview kuyruğuna yazılır (deterministik doc id:
//      tekrar çalıştırma mükerrer kuyruk kaydı üretmez). İsimsiz ve odasız
//      kayıtlar (ör. walk-in adisyonlar) misafire bağlı değildir, atlanır.
// İdempotent: guestId'si zaten olan dokümanlara dokunmaz. İsim-bazlı
// geri-düşüş, bu backfill + kuyruk temizliği bitene KADAR istemcilerde kalır.
const IDENTITY_COLS = [
  { col: 'guestLogs', nameField: 'guestName' },
  { col: 'reservations', nameField: 'guestName' },
  { col: 'guestOrders', nameField: 'guestName' },
  { col: 'folioCharges', nameField: 'guestName' },
  { col: 'restChecks', nameField: 'name' }
];
function trLower(s) { return String(s || '').trim().toLocaleLowerCase('tr-TR'); }
async function backfillGuestIdentityForTenant(tenant) {
  // 1) Misafirler + stays
  const guestSnap = await db.collection('guestDirectory').where('tenantId', '==', tenant).get();
  const guests = guestSnap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  let staysCreated = 0;
  for (const g of guests) {
    const active = g.status === 'in_house' || g.status === 'pre_arrival';
    if (active && !g.activeStayId) {
      const ref = await db.collection('stays').add({
        tenantId: tenant, guestId: g.id, guestName: g.name || '',
        room: g.room || '', checkIn: g.checkIn || '', checkOut: g.checkOut || '',
        status: g.status, createdAt: FieldValue.serverTimestamp()
      });
      await db.collection('guestDirectory').doc(g.id).update({ activeStayId: ref.id });
      g.activeStayId = ref.id; staysCreated++;
    } else if (!active && !g.stayBackfilled) {
      const ref = await db.collection('stays').add({
        tenantId: tenant, guestId: g.id, guestName: g.name || '',
        room: g.room || '', checkIn: g.checkIn || '', checkOut: g.checkOut || '',
        status: 'checked_out', createdAt: FieldValue.serverTimestamp(),
        checkedOutAt: FieldValue.serverTimestamp(), checkedOutBy: 'backfill'
      });
      await db.collection('guestDirectory').doc(g.id).update({ stayBackfilled: true });
      g._backfillStayId = ref.id; staysCreated++;
    }
  }
  // Guest başına bilinen stay (backfill en fazla bir tane açar/işaretler).
  const stayOf = {};
  guests.forEach((g) => {
    const sid = g.activeStayId || g._backfillStayId || null;
    if (sid) stayOf[g.id] = { stayId: sid, checkIn: g.checkIn || '', checkOut: g.checkOut || '', open: !!g.activeStayId };
  });
  // İsim indeksi — aynı normalize isim birden çok profile denk geliyorsa belirsizdir.
  const nameIndex = {};
  guests.forEach((g) => {
    const k = trLower(g.name); if (!k) return;
    (nameIndex[k] = nameIndex[k] || []).push(g);
  });

  function stayIdFor(guest, createdAt) {
    const s = stayOf[guest.id];
    if (!s) return null;
    if (s.open && !s.checkIn && !s.checkOut) return s.stayId; // açık, penceresiz — kabul
    const t = createdAt && createdAt.toDate ? createdAt.toDate() : null;
    if (!t) return s.open ? s.stayId : null;
    const day = t.toISOString().slice(0, 10);
    if (s.checkIn && day < s.checkIn) return null;
    if (s.checkOut && day > s.checkOut) return null;
    return s.stayId;
  }

  // 2) Koleksiyonları damgala
  const result = { staysCreated };
  for (const { col, nameField } of IDENTITY_COLS) {
    let scanned = 0, stamped = 0, queued = 0, skipped = 0, last = null;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      let q = db.collection(col).where('tenantId', '==', tenant)
        .orderBy(FieldPath.documentId()).limit(400);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      if (snap.empty) break;
      const batch = db.batch();
      let n = 0;
      snap.forEach((doc) => {
        scanned++;
        const dd = doc.data() || {};
        if (dd.guestId) return; // zaten damgalı — idempotens
        const key = trLower(dd[nameField]);
        const room = String(dd.room || '').trim();
        if (!key) {
          // İsimsiz: odası da yoksa misafire bağlı bir kayıt değil (walk-in) — atla.
          // Odası varsa isimsiz eşleştirme tahmin olur — inceleme kuyruğuna.
          if (!room) { skipped++; return; }
          batch.set(db.collection('migrationReview').doc(col + '_' + doc.id), {
            tenantId: tenant, collection: col, docId: doc.id,
            guestName: '', room, reason: 'no-name', candidates: [],
            status: 'open', createdAt: FieldValue.serverTimestamp()
          }, { merge: true });
          queued++; n++;
          return;
        }
        const matches = nameIndex[key] || [];
        if (matches.length === 1) {
          const g = matches[0];
          const upd = { guestId: g.id };
          const sid = stayIdFor(g, dd.createdAt);
          if (sid) upd.stayId = sid;
          batch.update(doc.ref, upd);
          stamped++; n++;
        } else {
          batch.set(db.collection('migrationReview').doc(col + '_' + doc.id), {
            tenantId: tenant, collection: col, docId: doc.id,
            guestName: dd[nameField] || '', room,
            reason: matches.length ? 'ambiguous' : 'no-match',
            candidates: matches.map((g) => g.id),
            status: 'open', createdAt: FieldValue.serverTimestamp()
          }, { merge: true });
          queued++; n++;
        }
      });
      if (n) await batch.commit();
      last = snap.docs[snap.docs.length - 1];
      if (snap.size < 400) break;
    }
    result[col] = { scanned, stamped, queued, skipped };
  }
  return { tenant, result };
}
// Tenant belirtilmezse tenants koleksiyonundaki TÜM oteller sırayla işlenir
// (idempotent olduğundan tekrar çalıştırmak güvenli). Tek otel için
// {tenant: '<slug>'} hâlâ geçerli.
exports.backfillGuestIdentity = onCall({ region: REGION, timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');
  const one = (request.data && typeof request.data.tenant === 'string' && /^[a-z0-9-]{2,24}$/.test(request.data.tenant))
    ? request.data.tenant : null;
  const tenants = one ? [one] : (await db.collection('tenants').get()).docs.map((d) => d.id);
  if (!tenants.length) throw new HttpsError('failed-precondition', 'Hiç otel (tenant) bulunamadı.');
  const results = [];
  for (const t of tenants) results.push(await backfillGuestIdentityForTenant(t));
  return { ok: true, tenants: tenants.length, results };
});

// ── İnceleme kuyruğu çözümü ──────────────────────────────────────────
// migrationReview'deki bir kaydı süperadmin panelinden çözer:
//   action 'assign'  → hedef doküman seçilen misafirin guestId'siyle
//     damgalanır (stayId, misafirin konaklamalarından tarih penceresi
//     TEK bir stay'e oturuyorsa eklenir — yine tahmin yok); kuyruk kaydı
//     'resolved' olur.
//   action 'dismiss' → kayıt misafire bağlı değildir (ör. walk-in);
//     kuyruk kaydı 'dismissed' olur, hedef dokümana dokunulmaz.
// Sunucu tarafında (Admin SDK) yazılır — guestOrders gibi istemci
// kurallarının süperadmine izin vermediği koleksiyonlar da kapsanır.
exports.resolveMigrationReview = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  if (!su.exists) throw new HttpsError('permission-denied', 'Yalnızca platform operatörü.');
  const d = request.data || {};
  const reviewId = String(d.reviewId || '');
  const action = d.action === 'dismiss' ? 'dismiss' : 'assign';
  if (!reviewId) throw new HttpsError('invalid-argument', 'reviewId gerekli.');

  const revRef = db.collection('migrationReview').doc(reviewId);
  const revSnap = await revRef.get();
  if (!revSnap.exists) throw new HttpsError('not-found', 'Kuyruk kaydı bulunamadı.');
  const rev = revSnap.data();
  if (rev.status !== 'open') throw new HttpsError('failed-precondition', 'Bu kayıt zaten çözülmüş.');

  if (action === 'dismiss') {
    await revRef.update({
      status: 'dismissed',
      resolvedBy: request.auth.uid,
      resolvedAt: FieldValue.serverTimestamp()
    });
    return { ok: true, action: 'dismiss' };
  }

  const guestId = String(d.guestId || '');
  if (!guestId) throw new HttpsError('invalid-argument', 'assign için guestId gerekli.');
  const guestSnap = await db.collection('guestDirectory').doc(guestId).get();
  if (!guestSnap.exists) throw new HttpsError('not-found', 'Misafir bulunamadı.');
  const guest = guestSnap.data();
  if (guest.tenantId !== rev.tenantId) throw new HttpsError('invalid-argument', 'Misafir farklı bir otele ait.');

  const targetRef = db.collection(rev.collection).doc(rev.docId);
  const targetSnap = await targetRef.get();
  if (!targetSnap.exists) {
    // Hedef silinmiş — kuyruğu kapat, yapılacak iş yok.
    await revRef.update({ status: 'dismissed', resolvedBy: request.auth.uid, resolvedAt: FieldValue.serverTimestamp(), note: 'hedef doküman silinmiş' });
    return { ok: true, action: 'target-gone' };
  }

  const upd = { guestId };
  // stayId: misafirin konaklamaları içinde hedefin oluşturulma tarihi TEK
  // bir stay'in penceresine düşüyorsa bağla — birden fazlaysa bağlama.
  try {
    const staysSnap = await db.collection('stays')
      .where('tenantId', '==', rev.tenantId).where('guestId', '==', guestId).get();
    const created = targetSnap.data().createdAt;
    const day = (created && created.toDate) ? created.toDate().toISOString().slice(0, 10) : null;
    const fits = staysSnap.docs.filter((s) => {
      const sd = s.data();
      if (!day) return sd.status !== 'checked_out'; // tarihsiz hedef → yalnızca açık stay
      if (sd.checkIn && day < sd.checkIn) return false;
      if (sd.checkOut && day > sd.checkOut) return false;
      return true;
    });
    if (fits.length === 1) upd.stayId = fits[0].id;
  } catch (e) { /* stay bağlanamadı — guestId yeterli */ }

  await targetRef.update(upd);
  await revRef.update({
    status: 'resolved',
    resolvedGuestId: guestId,
    resolvedStayId: upd.stayId || null,
    resolvedBy: request.auth.uid,
    resolvedAt: FieldValue.serverTimestamp()
  });
  return { ok: true, action: 'assign', stayId: upd.stayId || null };
});

// ═══════════════════════════════════════════════════════════════════
//  RESTORAN ÇEKİRDEĞİ — sunucu tarafı adisyon işlemleri
//  İş kuralları functions/rest-core.js'te (emülatörde test edilir);
//  buradaki sarmalayıcılar yalnızca kimlik/rol çözümü + hata çevirisi.
//  Plan + rol matrisi + hata kataloğu: docs/restoran-uretim-plani.md
// ═══════════════════════════════════════════════════════════════════
const restCore = require('./rest-core');
const orderBridge = require('./order-bridge');

// RestError.errCode → HttpsError durum kodu
const REST_HTTPS_CODE = {
  'REST/INVALID_INPUT': 'invalid-argument',
  'REST/TABLE_OCCUPIED': 'failed-precondition',
  'REST/CHECK_NOT_FOUND': 'not-found',
  'REST/CHECK_IMMUTABLE': 'failed-precondition',
  'REST/INVALID_TRANSITION': 'failed-precondition',
  'REST/OVERPAY_NONCASH': 'invalid-argument',
  'REST/NO_PAYMENT': 'invalid-argument',
  'REST/ROLE_DENIED': 'permission-denied',
  'REST/REASON_REQUIRED': 'invalid-argument',
  'REST/TENANT_MISMATCH': 'permission-denied'
};
function throwRest(e) {
  if (e instanceof restCore.RestError) {
    throw new HttpsError(REST_HTTPS_CODE[e.errCode] || 'internal', e.message,
      Object.assign({ errCode: e.errCode }, e.details));
  }
  throw e;
}

// Çağıranın personel kimliğini çözer: {uid, tenantId, role, username}.
// Anonim oturumlar systemUsers kaydı taşımadığından otomatik reddedilir.
async function requireStaffUser(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const uid = request.auth.uid;
  const snap = await db.collection('systemUsers').doc(uid).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Personel kaydı bulunamadı.');
  const u = snap.data();
  if (!u.tenantId) throw new HttpsError('failed-precondition', 'Kullanıcının oteli tanımlı değil.');
  return { uid, tenantId: u.tenantId, role: String(u.role || 'staff').toLowerCase(), username: u.username || uid };
}

// Adisyon aç — TEK sunucu transaction'ı (checkNo + masa kilidi + doküman),
// operationId ile idempotent. Bkz. rest-core.openCheckCore + testleri.
exports.restOpenCheck = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.openCheckCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username,
      operationId,
      tableName: d.tableName, pax: d.pax, section: d.section,
      room: d.room, name: d.name, guestId: d.guestId, stayId: d.stayId,
      force: !!d.force
    });
  } catch (e) { throwRest(e); }
});

// Ödeme (Faz 4): due/applied/tendered/change ayrımı, kart/oda fazla
// ödeme reddi, folio + stok + audit AYNI transaction'da; operationId ile
// çift ödeme koruması. İstemci artık paid YAZAMAZ (rules).
exports.restSettleCheck = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.settleCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, checkId: String(d.checkId || ''),
      payments: d.payments, discount: d.discount || null
    });
  } catch (e) { throwRest(e); }
});

// İptal (Faz 4): gönderilmiş kalemli iptal manager/admin + SEBEP zorunlu;
// yetkili UID + rol + sebep audit'e yazılır. Düz metin cancelCode kalktı.
exports.restVoidCheck = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.voidCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, checkId: String(d.checkId || ''), reason: d.reason
    });
  } catch (e) { throwRest(e); }
});

// Oda hesabı tahsil & kapat (Faz 4): manager/admin; audit'li; idempotent.
exports.restSettleFolio = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.folioSettleCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, chargeIds: d.chargeIds
    });
  } catch (e) { throwRest(e); }
});

// Masaya taşıma / birleştirme / eşit bölme (F4.5): kilit tutarlılığı +
// audit sunucuda garanti; operationId idempotent. İstemci fonksiyon yoksa
// (deploy öncesi) kendi transaction'lı legacy yoluna düşebilir — kurallar
// bu yolları zaten version+durum makinesiyle sınırlıyor.
exports.restTransferCheck = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.transferCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, checkId: String(d.checkId || ''), newTable: d.newTable, newSection: d.newSection
    });
  } catch (e) { throwRest(e); }
});
exports.restMergeChecks = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.mergeCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, checkId: String(d.checkId || ''), otherId: String(d.otherId || '')
    });
  } catch (e) { throwRest(e); }
});
exports.restSplitCheck = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.splitCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, checkId: String(d.checkId || ''), parts: d.parts
    });
  } catch (e) { throwRest(e); }
});

// Rezervasyon bakiyesini oda hesabına yansıt (concierge — F4.5): folio
// CREATE istemciye kapandığından sunucuya taşındı; bakiye sunucuda
// hesaplanır, folioApplied + operationId çift yansıtmayı engeller.
exports.applyReservationFolio = onCall({ region: REGION }, async (request) => {
  const u = await requireStaffUser(request);
  const d = request.data || {};
  const operationId = String(d.operationId || '').slice(0, 64);
  if (!operationId) throw new HttpsError('invalid-argument', 'operationId gerekli.', { errCode: restCore.ERR.INVALID_INPUT });
  try {
    return await restCore.applyReservationFolioCore(db, {
      tenantId: u.tenantId, uid: u.uid, username: u.username, role: u.role,
      operationId, reservationId: String(d.reservationId || '')
    });
  } catch (e) { throwRest(e); }
});

// Masa kilidi onarımı (migration — geri döndürülebilir; rapor döner).
// Otel admini kendi tenant'ında, süperadmin herhangi bir tenant'ta.
exports.restRepairTableLocks = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const su = await db.collection('superAdmins').doc(request.auth.uid).get();
  let tenantId = (request.data && request.data.tenantId) || null;
  if (!su.exists) {
    const u = await requireStaffUser(request);
    if (u.role !== 'admin') throw new HttpsError('permission-denied', 'Yalnızca otel yöneticisi.', { errCode: restCore.ERR.ROLE_DENIED });
    tenantId = u.tenantId; // admin yalnız kendi otelini onarabilir
  }
  if (!tenantId) throw new HttpsError('invalid-argument', 'tenantId gerekli.');
  const report = await restCore.repairTableLocksCore(db, tenantId);
  return { ok: true, tenantId, report };
});

// ═══════════════════════════════════════════════════════════════════
//  Süperadmin "Stres" sekmesi: dış servis izleme + kendi sağlık kontrolü
//  + izole yük testi. Hiçbiri kiracı (otel) verisine dokunmaz.
// ═══════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════
// FACE ID / TOUCH ID İLE GİRİŞ (passkey · WebAuthn)
// Yönetici kullanıcı bazında açar (systemUsers.faceIdAllowed) — kişisel
// telefon kullanan personel için; ortak kullanılan hesaplarda kapalı kalır.
// Kriptografi ve doğrulama functions/passkey-core.js'te. Kayıtlar
// webauthnCredentials, tek kullanımlık doğrulama dizeleri webauthnChallenges
// koleksiyonunda (firestore.rules: istemciye tamamen kapalı).
// Başarılı girişte Firebase özel token'ı üretilir → istemci normal giriş
// akışına (otel, modüller, abonelik, zorunlu şifre değişimi) aynen devam eder.
// KURULUM: özel token imzalamak için Cloud Functions servis hesabına
// "Service Account Token Creator" rolü gerekir (docs/face-id-kurulum.md).
// ═══════════════════════════════════════════════════════════════════
const passkeyCore = require('./passkey-core');
const PK_CRED = 'webauthnCredentials';
const PK_CHAL = 'webauthnChallenges';
const PK_REG_TTL_MS = 5 * 60 * 1000;
const PK_AUTH_TTL_MS = 5 * 60 * 1000;
// IP başına, 10 dakikalık pencerede. Bir oteldeki tüm cihazlar çoğu zaman
// tek bir internet çıkışını (IP) paylaşır → sınırlar buna göre geniş; imza
// doğrulaması kaba kuvvetle aşılamaz, sınır maliyet/kötüye kullanım içindir.
const PK_OPT_MAX_PER_IP = 300;
const PK_VER_MAX_PER_IP = 120;

function pkRp(request) {
  const h = (request.rawRequest && request.rawRequest.headers) || {};
  const rp = passkeyCore.rpFromOrigin(h.origin || '', process.env.GCLOUD_PROJECT || '');
  if (!rp) throw new HttpsError('failed-precondition', 'Face ID bu adreste kullanılamaz.');
  return rp;
}
function pkHttpsError(e, fallback) {
  if (e instanceof HttpsError) return e;
  if (e && e.isPasskeyError) {
    if (e.detail) console.warn('[passkey]', e.code, e.detail);
    return new HttpsError(e.code, e.message);
  }
  console.error('[passkey]', fallback, e);
  return new HttpsError('internal', fallback);
}
async function pkDeleteForUser(uid) {
  if (!uid) return 0;
  const snap = await db.collection(PK_CRED).where('uid', '==', uid).get();
  if (snap.empty) return 0;
  const batch = db.batch();
  snap.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
  return snap.size;
}

// 1) Kayıt seçenekleri — oturum açmış personel, YALNIZCA yönetici izin verdiyse.
exports.passkeyRegisterOptions = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const uid = request.auth.uid;
  const userSnap = await db.collection('systemUsers').doc(uid).get();
  if (!userSnap.exists) throw new HttpsError('permission-denied', 'Kullanıcı bulunamadı.');
  const user = userSnap.data() || {};
  if (user.faceIdAllowed !== true) throw new HttpsError('permission-denied', 'Bu hesap için Face ID ile giriş yöneticiniz tarafından açılmamış.');
  const rp = pkRp(request);
  try {
    const existing = (await db.collection(PK_CRED).where('uid', '==', uid).get()).docs.map((d) => d.data());
    const opts = await passkeyCore.registrationOptions(rp, { uid, username: user.username || uid }, existing);
    await db.collection(PK_CHAL).doc('reg_' + uid).set({
      type: 'reg', uid, challenge: opts.challenge, rpID: rp.rpID, origin: rp.origin, expiresAt: Date.now() + PK_REG_TTL_MS
    });
    return opts;
  } catch (e) { throw pkHttpsError(e, 'Face ID kaydı başlatılamadı.'); }
});

// 2) Kaydı doğrula ve sakla.
exports.passkeyRegisterVerify = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const uid = request.auth.uid;
  const userSnap = await db.collection('systemUsers').doc(uid).get();
  const user = userSnap.exists ? (userSnap.data() || {}) : null;
  if (!user || user.faceIdAllowed !== true) throw new HttpsError('permission-denied', 'Bu hesap için Face ID ile giriş açık değil.');
  const rp = pkRp(request);
  const chRef = db.collection(PK_CHAL).doc('reg_' + uid);
  const ch = await db.runTransaction(async (tx) => { const s = await tx.get(chRef); if (!s.exists) return null; tx.delete(chRef); return s.data(); });
  if (!ch || ch.type !== 'reg' || ch.expiresAt < Date.now() || ch.rpID !== rp.rpID) {
    throw new HttpsError('failed-precondition', 'Kayıt süresi doldu, lütfen tekrar deneyin.');
  }
  try {
    const info = await passkeyCore.verifyRegistration(rp, request.data && request.data.response, ch.challenge);
    const ua = (request.rawRequest && request.rawRequest.headers && request.rawRequest.headers['user-agent']) || '';
    const label = passkeyCore.deviceLabel(ua);
    await db.collection(PK_CRED).doc(passkeyCore.credDocId(info.credId)).set(Object.assign({}, info, {
      uid, tenantId: user.tenantId || '', username: user.username || '', rpID: rp.rpID, deviceLabel: label,
      createdAt: FieldValue.serverTimestamp(), lastUsedAt: null
    }));
    return { ok: true, deviceLabel: label };
  } catch (e) { throw pkHttpsError(e, 'Face ID kaydı tamamlanamadı.'); }
});

// 3) Giriş seçenekleri — oturum gerektirmez (giriş ekranı), IP başına sınırlı.
exports.passkeyLoginOptions = onCall({ region: REGION }, async (request) => {
  const rp = pkRp(request);
  if (!(await withinRateLimit('pk_opt_' + callerIp(request).replace(/[^\w.:-]/g, '_'), PK_OPT_MAX_PER_IP))) {
    throw new HttpsError('resource-exhausted', 'Çok fazla deneme. Lütfen birkaç dakika sonra tekrar deneyin.');
  }
  try {
    const opts = await passkeyCore.authenticationOptions(rp);
    const ref = db.collection(PK_CHAL).doc();
    await ref.set({ type: 'auth', challenge: opts.challenge, rpID: rp.rpID, origin: rp.origin, expiresAt: Date.now() + PK_AUTH_TTL_MS });
    // Kullanılmadan süresi dolan doğrulama dizelerini fırsat buldukça temizle
    // (giriş ekranı açık bırakılırsa birikmesinler). Best-effort.
    try {
      const old = await db.collection(PK_CHAL).where('expiresAt', '<', Date.now() - 60 * 1000).limit(50).get();
      if (!old.empty) { const b = db.batch(); old.docs.forEach((d) => b.delete(d.ref)); await b.commit(); }
    } catch (e) { /* temizlik başarısızsa girişi etkilemez */ }
    return { challengeId: ref.id, options: opts };
  } catch (e) { throw pkHttpsError(e, 'Face ID girişi başlatılamadı.'); }
});

// 4) Girişi doğrula → Firebase özel token'ı.
exports.passkeyLoginVerify = onCall({ region: REGION }, async (request) => {
  const rp = pkRp(request);
  if (!(await withinRateLimit('pk_ver_' + callerIp(request).replace(/[^\w.:-]/g, '_'), PK_VER_MAX_PER_IP))) {
    throw new HttpsError('resource-exhausted', 'Çok fazla deneme. Lütfen birkaç dakika sonra tekrar deneyin.');
  }
  const d = request.data || {};
  const challengeId = String(d.challengeId || '').slice(0, 64);
  const response = d.response;
  if (!challengeId || !response || typeof response.id !== 'string') throw new HttpsError('invalid-argument', 'Eksik bilgi.');
  // Tek kullanımlık: okunur ve aynı işlemde silinir (yeniden oynatılamaz).
  const chRef = db.collection(PK_CHAL).doc(challengeId);
  const ch = await db.runTransaction(async (tx) => { const s = await tx.get(chRef); if (!s.exists) return null; tx.delete(chRef); return s.data(); });
  if (!ch || ch.type !== 'auth' || ch.expiresAt < Date.now() || ch.rpID !== rp.rpID) {
    throw new HttpsError('failed-precondition', 'Süre doldu, lütfen tekrar deneyin.');
  }
  const credRef = db.collection(PK_CRED).doc(passkeyCore.credDocId(response.id));
  const credSnap = await credRef.get();
  if (!credSnap.exists) throw new HttpsError('not-found', 'Bu cihazın Face ID kaydı bulunamadı (kaldırılmış olabilir). Şifrenizle giriş yapın.');
  const stored = credSnap.data();
  const userSnap = await db.collection('systemUsers').doc(stored.uid).get();
  const user = userSnap.exists ? (userSnap.data() || {}) : null;
  if (!user) throw new HttpsError('permission-denied', 'Hesap bulunamadı.');
  if (user.faceIdAllowed !== true) throw new HttpsError('permission-denied', 'Bu hesap için Face ID ile giriş kapatılmış. Şifrenizle giriş yapın.');
  let res;
  try { res = await passkeyCore.verifyAuthentication(rp, response, ch.challenge, stored); }
  catch (e) { throw pkHttpsError(e, 'Face ID doğrulanamadı.'); }
  try {
    const au = await admin.auth().getUser(stored.uid);
    if (au.disabled) throw new HttpsError('permission-denied', 'Hesap devre dışı.');
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    throw new HttpsError('permission-denied', 'Hesap bulunamadı.');
  }
  await credRef.update({ counter: res.newCounter, lastUsedAt: FieldValue.serverTimestamp() });
  try {
    const token = await admin.auth().createCustomToken(stored.uid);
    return { token };
  } catch (e) {
    // En olası neden: servis hesabında "Service Account Token Creator" rolü yok.
    console.error('[passkey] createCustomToken failed', e && e.message);
    throw new HttpsError('failed-precondition', 'Face ID girişi sunucuda henüz etkin değil (kurulum eksik). Şifrenizle giriş yapın.');
  }
});

// 5) Kayıtlı cihazları listele / kaldır. Kişi kendi kayıtlarını; otel
//    yöneticisi (veya platform operatörü) kendi otelindeki bir kullanıcınınkileri.
exports.passkeyManage = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const d = request.data || {};
  const targetUid = String(d.uid || request.auth.uid);
  if (targetUid !== request.auth.uid) await requireTenantAdminFor(request, targetUid);
  const action = String(d.action || 'list');
  if (action === 'list') {
    const snap = await db.collection(PK_CRED).where('uid', '==', targetUid).get();
    const ms = (t) => (t && t.toMillis ? t.toMillis() : null);
    return {
      devices: snap.docs.map((x) => {
        const c = x.data();
        return { id: x.id, deviceLabel: c.deviceLabel || 'Cihaz', rpID: c.rpID || '', createdAt: ms(c.createdAt), lastUsedAt: ms(c.lastUsedAt) };
      }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    };
  }
  if (action === 'revokeAll') return { removed: await pkDeleteForUser(targetUid) };
  if (action === 'revoke') {
    const id = String(d.id || '').slice(0, 80);
    const ref = db.collection(PK_CRED).doc(id);
    const s = await ref.get();
    if (!s.exists || s.data().uid !== targetUid) throw new HttpsError('not-found', 'Cihaz kaydı bulunamadı.');
    await ref.delete();
    return { removed: 1 };
  }
  throw new HttpsError('invalid-argument', 'Geçersiz işlem.');
});

// Herkese açık, kimliksiz, minimal canlılık ucu — yalnız Cloud Functions'ın
// kendi gecikmesini/soğuk başlangıcını ölçmek için. Gizli bilgi döndürmez.
exports.healthCheck = onRequest({ region: REGION }, (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, ts: Date.now(), region: REGION });
});

// _stressTest koleksiyonu tenant verisinden tamamen ayrık; Admin SDK burada
// Firestore kurallarını atladığı için istemciye ayrı bir kural açmaya gerek
// yok — yalnızca bu fonksiyon (superadmin-gated) dokunabilir.
//
// Çoklu-otel KAPASİTE testi (kademeli rampa): sanal otel sayısını
// 2→5→10→20→40→… şeklinde artırarak her kademede TÜM modüllerin gerçek
// operasyon şekillerini (şikayet/talep + iş akışı, QR sipariş köprüsü,
// restoran adisyon/kilit/kapama, concierge rezervasyon+folio, CRM profil,
// rapor okumaları) eş zamanlı çalıştırır. Bir kademe
// sağlık eşiklerini (hata oranı / p95 gecikme) aşınca durur ve son
// sağlıklı kademeyi "maksimum sürdürülebilir kapasite" olarak raporlar.
// Motor: ./stress-core.js. Artakalan belgeler için `_stressTest.expiresAt`
// alanına 1 saatlik TTL politikası önerilir (konsoldan tanımlanır).
const stressCore = require('./stress-core');

exports.stressTestRun = onCall({ region: REGION, timeoutSeconds: 540, memory: '1GiB' }, async (request) => {
  await requireSuperAdmin(request);
  const d = request.data || {};
  const maxHotels = Math.min(80, Math.max(1, parseInt(d.maxHotels, 10) || 40));
  const stageSeconds = Math.min(20, Math.max(5, parseInt(d.stageSeconds, 10) || 10));

  // Modül ağırlıkları: istemci profil/özel değer gönderebilir; eksik alanlar
  // varsayılan ("Dengeli") profilden tamamlanır. Restoran 0 ise adisyon
  // işlemleri tamamen devre dışı kalır (moduleWeightsToOps bunu garanti eder).
  const weights = Object.assign({}, stressCore.MODULE_WEIGHTS);
  if (d.weights && typeof d.weights === 'object') {
    Object.keys(weights).forEach((k) => {
      if (d.weights[k] != null) weights[k] = Math.min(100, Math.max(0, parseInt(d.weights[k], 10) || 0));
    });
  }
  const mix = stressCore.buildMix(stressCore.moduleWeightsToOps(weights), 40);
  if (!mix.length) throw new HttpsError('invalid-argument', 'En az bir modüle sıfırdan büyük ağırlık verin.');

  const runId = 'cap' + Date.now();
  const expiresAt = Timestamp.fromMillis(Date.now() + 60 * 60 * 1000);
  // Fonksiyon zaman aşımından önce temizliğe pay bırak: kademe + 45 sn tampon.
  const globalDeadline = Date.now() + 480000;

  const stages = [];
  const created = [];
  let stoppedBy = 'ladder-complete';
  for (const hotels of stressCore.ladder(maxHotels)) {
    if (Date.now() + stageSeconds * 1000 + 45000 > globalDeadline) { stoppedBy = 'time-budget'; break; }
    const st = await stressCore.runStage(db, {
      runId: runId + '_s' + hotels, hotels, seconds: stageSeconds, expiresAt, mix
    });
    for (const id of st.created) created.push(id);
    delete st.created;
    st.healthy = stressCore.isHealthy(st);
    stages.push(st);
    if (!st.healthy) { stoppedBy = 'threshold'; break; }
  }

  const healthy = stages.filter((s) => s.healthy);
  const last = healthy.length ? healthy[healthy.length - 1] : null;
  const cleaned = await stressCore.cleanup(db, created, Math.min(globalDeadline, Date.now() + 60000));

  return {
    runId, stageSeconds, weights,
    workersPerHotel: stressCore.WORKERS_PER_HOTEL,
    thresholds: stressCore.HEALTH,
    stages, stoppedBy,
    verdict: last ? { hotels: last.hotels, opsPerSec: last.opsPerSec, p50: last.p50, p95: last.p95 } : null,
    cleanup: cleaned
  };
});


/**
 * Staff-only QR item transition. The client supplies intent, never an item
 * replacement. Both linked records are read and updated in one transaction.
 * Initially opt-in: existing clients are migrated before rules are tightened.
 */
exports.staffAdvanceGuestOrderItem = onCall({ region: REGION }, async request => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Giriş gerekli.');
  const { orderId, itemId, expectedStatus } = request.data || {};
  if (typeof orderId !== 'string' || !orderId || orderId.length > 128 || orderId.includes('/') ||
      typeof itemId !== 'string' || !itemId || itemId.length > 128 ||
      !['pending', 'confirmed', 'in_progress'].includes(expectedStatus)) {
    throw new HttpsError('invalid-argument', 'Geçersiz talep.');
  }
  const uid = request.auth.uid;
  const deptKey = value => {
    const d = String(value || '').trim().toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
    if (['kat hizmetleri','housekeeping'].includes(d)) return 'housekeeping';
    if (['on buro','front desk','front office','resepsiyon'].includes(d)) return 'front';
    if (['teknik','engineering','teknik servis'].includes(d)) return 'engineering';
    if (['yiyecek & icecek','food & beverage','mutfak'].includes(d)) return 'fnb';
    return d;
  };
  return db.runTransaction(async tx => {
    const staff = (await tx.get(db.collection('systemUsers').doc(uid))).data();
    if (!staff || !staff.tenantId || !staff.username || staff.active === false || staff.disabled === true ||
        !['staff','manager','admin'].includes(String(staff.role || '').toLowerCase())) {
      throw new HttpsError('permission-denied', 'Personel yetkisi gerekli.');
    }
    const elevated = ['manager','admin'].includes(String(staff.role).toLowerCase());
    const ref = db.collection('guestOrders').doc(orderId);
    const order = (await tx.get(ref)).data();
    if (!order || order.tenantId !== staff.tenantId) throw new HttpsError('permission-denied', 'Talep erişilemez.');
    const items = Array.isArray(order.items) ? order.items : [];
    const matches = items.filter(it => it && it.id === itemId);
    if (matches.length !== 1 || order.status === 'cancelled') throw new HttpsError('failed-precondition', 'Talep geçersiz.');
    const it = matches[0];
    if (it.resId || !it.logId || typeof it.logId !== 'string' || it.logId.includes('/')) throw new HttpsError('failed-precondition', 'Bağlı kayıt gerekli.');
    const logRef = db.collection('guestLogs').doc(it.logId);
    const log = (await tx.get(logRef)).data();
    if (!linkedBelongs(log, order, orderId) || log.itemId !== itemId || log.source !== 'guest-order')
      throw new HttpsError('failed-precondition', 'Bağlı kayıt eşleşmiyor.');
    if (!elevated && (!deptKey(staff.department) || deptKey(staff.department) !== deptKey(log.department) ||
        deptKey(staff.department) !== deptKey(it.department) ||
        (log.acknowledgedBy && log.acknowledgedBy !== staff.username)))
      throw new HttpsError('permission-denied', 'Departman veya iş sahibi uyuşmuyor.');
    const current = it.status || 'pending';
    if (current !== expectedStatus) throw new HttpsError('aborted', 'Talep durumu değişti.');
    if ((current === 'in_progress' && log.status !== 'InProgress') ||
        (current !== 'in_progress' && log.status !== 'Following'))
      throw new HttpsError('failed-precondition', 'Bağlı kayıt durumu uyuşmuyor.');
    const next = {pending:'confirmed', confirmed:'in_progress', in_progress:'completed'}[current];
    const changed = items.map(x => x.id === itemId ? {...x, status:next} : x);
    const status = changed.every(x => x.status === 'cancelled') ? 'cancelled' :
      changed.every(x => ['completed','cancelled'].includes(x.status)) ? 'completed' :
      changed.some(x => ['in_progress','completed'].includes(x.status)) ? 'in_progress' :
      changed.some(x => x.status === 'confirmed') ? 'confirmed' : 'pending';
    const update = next === 'confirmed' ? {status:'Following'} :
      next === 'in_progress' ? {status:'InProgress', acknowledgedBy:staff.username,
        acknowledgedDept:staff.department || '', acknowledgedAt:FieldValue.serverTimestamp()} :
      {status:'Solved', completedBy:staff.username, completedAt:FieldValue.serverTimestamp()};
    tx.update(logRef, update);
    tx.update(ref, {items:changed, status, updatedAt:FieldValue.serverTimestamp(),
      statusLog:[...(Array.isArray(order.statusLog) ? order.statusLog : []), {status, at:Date.now(), by:staff.username}]});
    return {status, itemStatus:next};
  });
});
