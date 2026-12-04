const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../js/modules/crm-rooms.js'), 'utf8');
const rooms = new Function(source + '\nreturn CrmRooms;')();

test('room ranges preserve leading zeros, deduplicate and support named rooms', () => {
    assert.deepEqual(rooms.parse('001-003, 002; Villa A\nVilla A'), ['001', '002', '003', 'Villa A']);
    assert.throws(() => rooms.parse('205-201'));
    assert.throws(() => rooms.parse('1-6000'));
    assert.throws(() => rooms.parse('Pre-Arrival'));
});

test('a room stays occupied until its last guest leaves or moves', () => {
    const first = { id: 'a', room: '101', status: 'in_house' };
    const second = { id: 'b', room: ' 101 ', status: 'in_house' };
    const waiting = { id: 'c', room: '102', status: 'pre_arrival' };
    const board = () => rooms.group(['101', '102'], [first, second, waiting]);
    assert.deepEqual(board().map(room => room.guests.length), [2, 0]);
    first.status = 'checked_out';
    assert.deepEqual(board()[0].guests, [second]);
    second.room = 'Villa A';
    assert.deepEqual(board().map(room => room.guests.length), [0, 0, 1]);
    second.room = '';
    assert.equal(board()[0].guests[0].id, second.id);
});

test('same-name guests retain separate histories and ambiguous legacy entries stay unassigned', () => {
    const a = { id: 'a', name: 'Ada Kaya' };
    const b = { id: 'b', name: a.name };
    assert.equal(rooms.belongsTo({ guestId: b.id, guestName: a.name }, a, [a, b]), false);
    assert.equal(rooms.belongsTo({ guestId: a.id, guestName: 'Old name' }, a, [a, b]), true);
    assert.equal(rooms.belongsTo({ guestName: a.name }, a, [a, b]), false);
    assert.equal(rooms.belongsTo({ guestName: a.name }, a, [a]), true);
});
