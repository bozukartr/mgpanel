const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const firebase = require('firebase/compat/app');
require('firebase/compat/firestore');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// Run the deployed handler bodies against the emulator. Only the callable
// transport, clock, lookup throttling and event delivery are simulated.
function handlers(db) {
    const source = read('functions/index.js');
    const body = source.slice(source.indexOf('function guestBirthDate('),
        source.indexOf('function guestOrderItemPatch'));
    function handler(name) {
        const start = source.indexOf('exports.' + name + ' = onCall(');
        assert.ok(start >= 0, name);
        return source.slice(start, source.indexOf('\n});', start) + 4);
    }
    const profile = handler('getGuestStay');
    const rating = handler('submitItemRating');
    const start = source.indexOf('function findOrderItemIndex');
    const itemIndex = source.slice(start, source.indexOf('\n}', start) + 2);
    const register = (_, handler) => handler;
    const normalize = name => String(name || '').toLowerCase();
    return new Function('db', 'admin', 'FieldValue', 'Timestamp', 'FieldPath', 'onCall', 'onDocumentWritten', 'REGION',
        '_istanbulToday', '_normTr', 'checkGuestLookupRateLimit', 'clearGuestLookupTarget',
        'HttpsError', 'guestStay', 'orderBridge',
        'const exports = {};\n' + body + itemIndex + rating + profile + '\nreturn { ...exports, requireOrderStay };')(
        db, firebase, firebase.firestore.FieldValue, firebase.firestore.Timestamp, firebase.firestore.FieldPath, register, register, 'test', () => '2026-12-04', normalize,
        () => true, () => {}, Error, require('../functions/guest-stay'), require('../functions/order-bridge'));
}

test('QR orders follow a verified guest across devices and rooms until checkout', async t => {
    const env = await initializeTestEnvironment({
        projectId: 'demo-hotizy-stay',
        firestore: { rules: read('firestore.rules') }
    });
    t.after(() => env.cleanup());
    await env.clearFirestore();
    const phone = env.authenticatedContext('first').firestore();
    const other = env.authenticatedContext('second').firestore();
    const client = read('js/modules/guest-order.js');
    const query = new Function('return ' + client.slice(client.indexOf('function stayOrders('),
        client.indexOf('function listenOrders(')))();

    await env.withSecurityRulesDisabled(async context => {
        const db = context.firestore();
        const api = handlers(db);
        const window = {};
        new Function('db', 'window', 'TENANT_ID', 'firebase', read('js/core/guest-directory.js'))(
            db, window, 'hotel', firebase);
        const directory = window.GuestDirectory;
        async function verify(uid, surname) {
            const result = await api.verifyGuestIdentity({
                auth: { uid }, data: { tenant: 'hotel', surname, birthDate: '1990-06-23' }
            });
            assert.equal(result.ok, true);
            return result;
        }
        const guest = await directory.syncGuestStatus('Test Guest', { room: '101' });
        const ref = db.doc('guestDirectory/' + guest.id);
        await ref.update({ birthYear: 1990 });
        const attempt = data => api.verifyGuestIdentity({
            auth: { uid: 'first' }, data: { tenant: 'hotel', surname: 'Guest', ...data }
        });
        assert.equal((await attempt({ birthDate: '1990-06-23' })).ok, false);
        await ref.update({ birthDate: '23/06/1990' });
        assert.equal((await attempt({ birthYear: 1990 })).ok, false);
        for (const birthDate of ['1990-06-24', '1990-07-23', '1990-02-30', '2099-01-01']) {
            assert.equal((await attempt({ birthDate })).ok, false);
        }
        assert.equal((await attempt({ surname: 'Test', birthDate: '1990-06-23' })).ok, false);
        const twin = await db.collection('guestDirectory').add((await ref.get()).data());
        assert.equal((await attempt({ birthDate: '1990-06-23' })).reason, 'ambiguous');
        await twin.delete();
        const first = await verify('first', 'Guest');
        const order = {
            tenantId: 'hotel', guestId: guest.id, stayId: first.stayId, room: '101',
            sessionUid: 'first', status: 'pending', items: [{ name: 'Water' }]
        };
        const orderRef = await phone.collection('guestOrders').add(order);
        // The browser SDK only supports document reads in transactions.
        // Route Admin query reads to the same emulator for this sequential fixture.
        const roomApi = handlers({
            collection: name => db.collection(name),
            runTransaction: work => db.runTransaction(tx => work({
                get: ref => ref.where ? ref.get() : tx.get(ref)
            }))
        });
        const peer = await directory.syncGuestStatus('Room Mate', { room: '101' });
        await db.doc('guestDirectory/' + peer.id).update({ birthDate: '1990-06-23' });
        await db.doc('roomAccess/hotel__101').set({ open: false });
        const second = await verify('second', 'Mate');
        const shared = async () => (await roomApi.getRoommateOrders({
            auth: { uid: 'second' }, data: { tenant: 'hotel', stayId: second.stayId }
        })).orders;
        assert.equal((await shared())[0].id, orderRef.id);
        assert.equal((await shared())[0].sessionUid, undefined);
        await assert.rejects(db.runTransaction(tx => api.requireOrderStay(tx, 'second', order)));
        const peerOrder = { ...order, guestId: peer.id, stayId: second.stayId, sessionUid: 'second' };
        const towel = { name: 'Towel', department: 'Housekeeping' };
        const repair = { name: 'AC', department: 'Engineering' };
        await assert.rejects(other.collection('guestOrders').add({ ...peerOrder, items: [towel, repair] }));
        const products = [towel, { ...towel, name: 'Pillow' }, repair];
        const lines = [];
        for (const product of products) {
            const ref = await db.collection('requestCatalog').add({ tenantId: 'hotel', ...product });
            lines.push({ catalogId: ref.id, qty: 1, price: 0, modifiers: [], department: 'Housekeeping' });
        }
        const orderId = db.collection('guestOrders').doc().id;
        const send = items => api.createGuestRequest({
            auth: { uid: 'second' }, data: { tenant: 'hotel', stayId: second.stayId, orderId, items }
        });
        await assert.rejects(send(lines.slice(0, 2)), /failed-precondition/);
        await db.doc('roomAccess/hotel__101').update({ open: true });
        await assert.rejects(send([lines[0], lines[2]]), /invalid-argument/);
        const sent = await send(lines.slice(0, 2));
        assert.equal((await send(lines.slice(0, 2))).id, sent.id);
        const saved = await other.doc('guestOrders/' + sent.id).get();
        assert.equal(saved.data().guestId, peer.id);
        assert.equal(saved.data().items.length, 2);
        await db.doc(saved.ref.path).delete();
        await db.doc(orderRef.path).update({ status: 'completed' });
        assert.equal((await shared())[0].status, 'completed');
        await db.doc(orderRef.path).update({ status: 'pending' });
        await assert.rejects(other.doc('verifiedGuestSessions/first').delete());
        await other.doc('verifiedGuestSessions/second').delete();
        await assert.rejects(shared());
        await verify('second', 'Mate');
        const count = async (device, stay) => (await query(device, 'hotel', stay).get()).size;
        assert.equal(await count(phone, first), 1);
        await directory.syncGuestStatus('Test Guest', { guestId: guest.id, room: '205' });
        assert.deepEqual(await shared(), []);
        const moved = await verify('second', 'Guest');
        assert.equal(moved.room, '205');
        assert.equal(await count(other, moved), 1);
        await db.runTransaction(tx => api.requireOrderStay(tx, 'second', order));

        const profile = (uid, stay = moved) => api.getGuestStay({
            auth: { uid }, data: { tenant: 'hotel', guestId: stay.guestId, stayId: stay.stayId }
        });
        for (const stayId of [first.stayId, 'previous']) {
            const identity = { tenantId: 'hotel', guestId: guest.id, stayId, room: '101' };
            await db.collection('folioCharges').add({ ...identity, amount: 25, status: 'open', currency: 'TRY' });
            await db.collection('reservations').add({ ...identity, guestName: 'Test Guest', date: '2026-12-05' });
        }
        const summary = await profile('second');
        assert.equal(summary.folio[0].total, 25);
        assert.equal(summary.reservations.length, 1);
        await db.doc(orderRef.path).update({ items: [{ name: 'Water', status: 'completed' }] });
        await api.submitItemRating({ auth: { uid: 'second' },
            data: { orderId: orderRef.id, itemId: 'i0', stars: 5 } });
        assert.equal((await db.doc(orderRef.path).get()).data().items[0].rating, 5);

        const session = other.doc('verifiedGuestSessions/second');
        const before = await ref.get();
        const ended = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Session still visible')), 5000);
            const stop = session.onSnapshot(snapshot => {
                if (!snapshot.exists && !snapshot.metadata.fromCache) {
                    clearTimeout(timer);
                    stop();
                    resolve();
                }
            }, reject);
        });
        await ref.update({ status: 'checked_out' });
        const checkout = { params: { guestId: guest.id }, data: { before, after: await ref.get() } };
        await api.refreshGuestOrderSessions(checkout);
        await ended;

        const next = await directory.syncGuestStatus('Test Guest', { guestId: guest.id, room: '305' });
        const returning = await verify('first', 'Guest');
        assert.notEqual(returning.stayId, first.stayId);
        await directory.closeStay(guest, 'delayed checkout');
        await api.refreshGuestOrderSessions(checkout);
        assert.equal((await ref.get()).data().activeStayId, next.stayId);
        assert.equal(await count(phone, returning), 0);
        await assert.rejects(profile('first', first));
        assert.deepEqual((await profile('first', returning)).folio, []);
        assert.deepEqual((await profile('first', returning)).reservations, []);
        await assert.rejects(db.runTransaction(tx => api.requireOrderStay(tx, 'first', order)));

        const replacement = await directory.syncGuestStatus('New Visitor', { room: '205' });
        await db.doc('guestDirectory/' + replacement.id).update({ birthDate: '1990-06-23' });
        assert.equal(await count(other, await verify('second', 'Visitor')), 0);
        assert.equal((await db.collection('guestOrders').get()).size, 1);

        const oldGuest = await ref.get();
        await ref.update({ birthDate: '1990-06-24' });
        const corrected = await ref.get();
        await api.refreshGuestOrderSessions({
            params: { guestId: guest.id },
            data: {
                before: oldGuest,
                after: { data: () => corrected.data(), updateTime: firebase.firestore.Timestamp.now() }
            }
        });
        assert.equal((await db.doc('verifiedGuestSessions/first').get()).exists, false);
    });
});

test('legacy mixed baskets split by department and submitting one preserves the other', () => {
    const source = read('js/modules/guest-order.js');
    const start = source.indexOf('    const CAT_DEPT_GUESS');
    const end = source.indexOf('    const cartCount', start);
    const storage = new Map();
    const towel = { name: 'Towel', category: 'Konfor' };
    const repair = { name: 'AC', category: 'Teknik' };
    const pillow = { name: 'Pillow', department: 'Housekeeping' };
    storage.set('cart', JSON.stringify([towel, repair, pillow]));
    const baskets = new Function('localStorage', 'I18n', 'toast', `
        let cart = [], CART_KEY = 'cart';
        ${source.slice(start, end)}
        return {
            loadCart, selectBasket, get active() { return cart; },
            submit() { cart = []; saveCart(); }
        };
    `)({ getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
        { lang: () => 'tr' }, () => {});
    baskets.loadCart();
    assert.deepEqual(baskets.active, [towel, pillow]);
    baskets.selectBasket(repair);
    assert.deepEqual(baskets.active, [repair]);
    baskets.submit();
    baskets.loadCart();
    assert.deepEqual(baskets.active, [towel, pillow]);
});
