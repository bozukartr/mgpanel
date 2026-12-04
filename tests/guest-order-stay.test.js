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
    const body = source.slice(source.indexOf('exports.verifyGuestIdentity ='),
        source.indexOf('function guestOrderItemPatch'));
    const register = (_, handler) => handler;
    const normalize = name => name.toLowerCase();
    return new Function('db', 'admin', 'onCall', 'onDocumentWritten', 'REGION',
        '_istanbulToday', '_normTr', '_nameTokens', 'checkGuestLookupRateLimit',
        'clearGuestLookupTarget', 'HttpsError',
        'const exports = {};\n' + body + '\nreturn { ...exports, requireOrderStay };')(
        db, firebase, register, register, 'test', () => '2026-12-04', normalize,
        name => normalize(name).split(' '), () => true, () => {}, Error);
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
                auth: { uid }, data: { tenant: 'hotel', surname, birthYear: 1990 }
            });
            assert.equal(result.ok, true);
            return result;
        }
        const guest = await directory.syncGuestStatus('Test Guest', { room: '101' });
        const ref = db.doc('guestDirectory/' + guest.id);
        await ref.update({ birthYear: 1990 });
        const first = await verify('first', 'Guest');
        const order = {
            tenantId: 'hotel', guestId: guest.id, stayId: first.stayId, room: '101',
            sessionUid: 'first', status: 'pending', items: [{ name: 'Water' }]
        };
        await phone.collection('guestOrders').add(order);
        const count = async (device, stay) => (await query(device, 'hotel', stay).get()).size;
        assert.equal(await count(phone, first), 1);
        await directory.syncGuestStatus('Test Guest', { guestId: guest.id, room: '205' });
        const moved = await verify('second', 'Guest');
        assert.equal(moved.room, '205');
        assert.equal(await count(other, moved), 1);
        await db.runTransaction(tx => api.requireOrderStay(tx, 'second', order));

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
        await assert.rejects(db.runTransaction(tx => api.requireOrderStay(tx, 'first', order)));

        const replacement = await directory.syncGuestStatus('New Visitor', { room: '205' });
        await db.doc('guestDirectory/' + replacement.id).update({ birthYear: 1990 });
        assert.equal(await count(other, await verify('second', 'Visitor')), 0);
        assert.equal((await db.collection('guestOrders').get()).size, 1);
    });
});
