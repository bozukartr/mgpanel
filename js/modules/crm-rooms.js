// A room groups current occupants. Each person keeps their own guest and stay IDs.
const CrmRooms = (() => {
    const sort = new Intl.Collator('tr', { numeric: true, sensitivity: 'base' });
    const clean = value => String(value ?? '').trim();
    const key = value => clean(value).toUpperCase();
    function roomOf(guest) {
        return key(guest.room) === 'PRE-ARRIVAL' ? '' : clean(guest.room);
    }

    function parse(text) {
        const rooms = new Map();
        function add(name) {
            if (name.length > 40 || name.includes('/') || key(name) === 'PRE-ARRIVAL') {
                throw new Error('Geçersiz oda adı: ' + name);
            }
            rooms.set(key(name), name);
            if (rooms.size > 5000) throw new Error('En fazla 5.000 oda tanımlanabilir.');
        }
        for (const item of text.split(/[,;\n]/).map(clean).filter(Boolean)) {
            const range = item.match(/^(\d+)\s*[-–]\s*(\d+)$/);
            if (!range) {
                add(item);
                continue;
            }
            const first = Number(range[1]), last = Number(range[2]);
            if (!Number.isSafeInteger(last) || first > last || last - first >= 5000) {
                throw new Error('Oda aralığını kontrol edin: ' + item);
            }
            const width = range[1].startsWith('0') ? range[1].length : 0;
            for (let n = first; n <= last; n++) add(String(n).padStart(width, '0'));
        }
        return [...rooms.values()].sort(sort.compare);
    }

    function group(inventory, guests) {
        const rooms = new Map();
        function ensure(name) {
            const id = key(name);
            if (!rooms.has(id)) rooms.set(id, { id, name, guests: [] });
            return rooms.get(id);
        }
        inventory.forEach(ensure);
        for (const guest of guests) {
            if (guest.status === 'in_house') ensure(roomOf(guest)).guests.push(guest);
        }
        return [...rooms.values()].sort((a, b) => sort.compare(a.name, b.name));
    }

    function belongsTo(record, guest, directory) {
        if (record.guestId) return record.guestId === guest.id;
        const name = key(record.guestName);
        return !!name && name === key(guest.name) &&
            !directory.some(other => other.id !== guest.id && key(other.name) === name);
    }

    return { key, roomOf, parse, group, belongsTo };
})();
