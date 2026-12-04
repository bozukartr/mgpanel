// Misafir dizini (guestDirectory) + konaklama (stays) senkronizasyonu.
//
// KİMLİK MODELİ (bkz. kimlik migrasyonu):
//   guestId = guestDirectory doküman ID'si — KİŞİYİ tanımlar
//   stayId  = stays doküman ID'si — TEK BİR KONAKLAMAYI tanımlar
// İş kayıtları (guestLogs, reservations, guestOrders, folioCharges,
// restChecks) artık bu ID'leri taşır; guestName/room alanları yalnızca
// GÖSTERİM amaçlı snapshot'tır, ilişkilendirme ID'lerle yapılır.
// guestDirectory dokümanındaki `activeStayId`, misafirin o anki açık
// konaklamasına denormalize bir işaretçidir — oda→misafir bulan her akış
// (restoran, QR sipariş) ek sorgu yapmadan her iki ID'ye ulaşır.
//
// "Bu misafir zaten var mı" kontrolü her çağrıda taze bir sunucu
// okumasından yapılır (yerel önbellek değil). Bu, eşzamanlı iki sekmenin
// mükerrer kayıt oluşturma riskini küçültür ama TAMAMEN kaldırmaz:
// Firebase 8.x compat SDK transaction içinde sorgu desteklemediğinden
// gerçek atomik "oku-sonra-yaz" burada mümkün değil. İsim eşleştirmesi
// zaten yalnızca LEGACY bir geri-düşüş — kayıtlar ID taşıdıkça bu yol
// önemsizleşir ve backfill sonrası kaldırılabilir.
window.GuestDirectory = (function () {
    function nowIso() { return new Date().toISOString(); }

    // A delayed checkout must never clear the pointer of a subsequent visit.
    async function closeStay(guestLike, by) {
        const stayId = guestLike && guestLike.activeStayId;
        if (!stayId) return;
        const guestRef = db.collection('guestDirectory').doc(guestLike.id);
        const stayRef = db.collection('stays').doc(stayId);
        try {
            await db.runTransaction(async tx => {
                const guest = await tx.get(guestRef);
                if (guest.exists && guest.data().activeStayId === stayId) {
                    tx.update(guestRef, { activeStayId: firebase.firestore.FieldValue.delete() });
                }
                tx.update(stayRef, {
                    status: 'checked_out',
                    checkedOutAt: firebase.firestore.FieldValue.serverTimestamp(),
                    checkedOutBy: by || ''
                });
            });
        } catch (e) { console.error('closeStay', e); }
    }

    async function syncGuestStatus(name, opts) {
        opts = opts || {};
        const normalized = String(name || '').trim();
        if (!normalized) return null;
        const key = normalized.toLocaleLowerCase('tr-TR');
        const room = opts.room || '';
        const isPreArrival = !!opts.isPreArrival;
        const forceStatus = opts.status || null; // panel.js: durumu doğrudan zorla
        const checkIn = opts.checkIn || '';
        const checkOut = opts.checkOut || '';

        // Hedefli arama (hız denetimi): önceden HER çağrıda tüm dizin
        // okunuyordu. Sıra: (1) opts.guestId → doğrudan doküman okuması;
        // (2) normalize isim anahtarı (nameKey) sunucu sorgusu; (3) LEGACY
        // geri-düşüş: nameKey'i henüz damgalanmamış eski dokümanlar için
        // tam tarama — eşleşen doküman bulunursa nameKey damgalanır, yani
        // aynı misafir için tam tarama bir daha yaşanmaz (kendi kendine
        // yakınsar).
        let existing = null;
        if (opts.guestId) {
            const ds = await db.collection('guestDirectory').doc(opts.guestId).get();
            if (ds.exists) existing = Object.assign({ id: ds.id }, ds.data());
        }
        if (!existing) {
            const q = await db.collection('guestDirectory')
                .where('tenantId', '==', TENANT_ID).where('nameKey', '==', key).limit(1).get();
            if (!q.empty) existing = Object.assign({ id: q.docs[0].id }, q.docs[0].data());
        }
        if (!existing) {
            const snap = await db.collection('guestDirectory').where('tenantId', '==', TENANT_ID).get();
            const docs = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
            existing = docs.find(function (g) { return (g.name || '').toLocaleLowerCase('tr-TR') === key; }) || null;
            if (existing && !existing.nameKey) {
                try { await db.collection('guestDirectory').doc(existing.id).update({ nameKey: key }); existing.nameKey = key; } catch (e) { /* damga başarısız — sonraki çağrı tekrar dener */ }
            }
        }
        const statusToSet = forceStatus || (isPreArrival ? 'pre_arrival' : 'in_house');

        const guestRef = existing ? db.collection('guestDirectory').doc(existing.id)
            : db.collection('guestDirectory').doc();
        return db.runTransaction(async tx => {
            const previous = existing ? (await tx.get(guestRef)).data() : null;
            if (existing && !previous) throw new Error('Misafir kaydı bulunamadı.');
            const guest = previous || { tenantId: TENANT_ID, name: normalized, nameKey: key };
            const returning = guest.status === 'checked_out' && statusToSet !== 'checked_out';
            const status = forceStatus || (guest.status === 'pre_arrival' && !room
                ? 'pre_arrival' : statusToSet);
            const updates = {
                status, lastUpdated: nowIso(),
                room: room || guest.room || '',
                checkIn: checkIn || (returning ? '' : guest.checkIn || ''),
                checkOut: checkOut || (returning ? '' : guest.checkOut || '')
            };
            let stayId = null;
            if (status === 'in_house' || status === 'pre_arrival') {
                const existingId = returning ? null : guest.activeStayId;
                const stayRef = existingId ? db.collection('stays').doc(existingId)
                    : db.collection('stays').doc();
                stayId = stayRef.id;
                const stay = {
                    tenantId: TENANT_ID, guestId: guestRef.id, guestName: guest.name || '',
                    room: updates.room, checkIn: updates.checkIn, checkOut: updates.checkOut, status
                };
                if (!existingId) stay.createdAt = firebase.firestore.FieldValue.serverTimestamp();
                tx.set(stayRef, stay, { merge: true });
                updates.activeStayId = stayId;
            }
            if (previous) tx.update(guestRef, updates);
            else tx.set(guestRef, Object.assign({}, guest, updates));
            return Object.assign({}, guest, updates, { id: guestRef.id, stayId });
        });
    }

    return { syncGuestStatus: syncGuestStatus, closeStay: closeStay };
})();
