// The first-party PMS is independent of the external pmsLookup adapter.
'use strict';


function allowed(hotel, staff, uid, tenantId) {
  const product = hotel?.hotizyPms;
  return Boolean(staff && (staff.tenantId || 'mgallery') === tenantId &&
    !staff.disabled && !staff.mustChangePassword && hotel && !hotel.archived &&
    !hotel.suspended && product?.enabled === true && product.users?.includes(uid));
}

function nightsBetween(start, end) {
  const parse = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
    const n = Date.parse(value + 'T00:00:00Z');
    return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === value ? n : NaN;
  };
  const a = parse(start), b = parse(end), count = (b - a) / 86400000;
  if (!Number.isInteger(count) || count < 1 || count > 31)
    return [];
  return Array.from({length: count}, (_, i) => new Date(a + i * 86400000).toISOString().slice(0, 10));
}

async function desk(db, request, HttpsError, FieldValue) {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Personel girişi gerekli.');
  const {tenantId, action, booking = {}} = request.data || {};
  if (!/^[a-z0-9-]{2,24}$/.test(String(tenantId)) || typeof tenantId !== 'string')
    throw new HttpsError('invalid-argument', 'Otel kodu geçersiz.');
  const hotelRef = db.collection('tenants').doc(tenantId);
  const staffRef = db.collection('systemUsers').doc(uid);
  const reservations = db.collection('hotizyPmsBookings');
  return db.runTransaction(async tx => {
    const [h, s] = await tx.getAll(hotelRef, staffRef);
    const hotel = h.data();
    if (!allowed(hotel, s.data(), uid, tenantId))
      throw new HttpsError('permission-denied', 'Bu otel için PMS erişiminiz kapalı. İlk giriş parolanız varsa önce personel girişinden değiştirin.');
    const types = hotel.hotizyPms.types || [];
    if (action === 'list') {
      const snapshot = await tx.get(reservations.where('tenantId', '==', tenantId));
      return {hotel: hotel.name, types, bookings: snapshot.docs.map(d => d.data())};
    }
    if (action !== 'book') throw new HttpsError('invalid-argument', 'Geçersiz işlem.');
    const {id, start, end, type} = booking;
    const name = typeof booking.name === 'string' ? booking.name.trim() : '';
    const nights = nightsBetween(start, end);
    if (!nights.length || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !name || name.length > 80 || !['classic','deluxe','suite'].includes(type))
      throw new HttpsError('invalid-argument', 'Rezervasyon bilgilerini kontrol edin.');
    const ref = reservations.doc(tenantId + '_' + id);
    const prior = await tx.get(ref);
    if (prior.exists) {
      const previous = prior.data();
      if (previous.start !== start || previous.end !== end || previous.type !== type || previous.name !== name)
        throw new HttpsError('already-exists', 'İşlem numarası kullanımda.');
      return {booking: previous};
    }
    const now = new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const room = types.find(t => t.id === type);
    if (start < now || !room || !Number.isInteger(room.capacity) || room.capacity < 1 || !Number.isSafeInteger(room.rate) || room.rate < 1)
      throw new HttpsError('failed-precondition', 'Tarih veya oda tarifesi satışa uygun değil.');
    if (booking.rate !== room.rate)
      throw new HttpsError('failed-precondition', 'Gecelik tarife değişti. Güncel fiyatı kontrol edin.');
    const refs = nights.map(day => db.collection('hotizyPmsNights').doc([tenantId,type,day].join('_')));
    const snapshots = await tx.getAll(...refs);
    if (snapshots.some(d => (d.data()?.sold || 0) >= room.capacity))
      throw new HttpsError('failed-precondition', 'Seçilen tarihlerde son oda satıldı.');
    for (const r of refs) tx.set(r, {tenantId, sold: FieldValue.increment(1)}, {merge:true});
    const data = {id, tenantId, name, type, start, end, rate:room.rate, total:room.rate * nights.length};
    tx.create(ref, data);
    return {booking:data};
  });
}
module.exports = {desk, allowed, nightsBetween};
