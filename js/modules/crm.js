function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Maintenance enforcement — also runs here so it works even if a cached page
// didn't load the guard script.
(function () {
    if (typeof db === 'undefined') return;
    db.collection('maintenance').doc(guardTenant()).onSnapshot((doc) => {
        if (!doc.exists) return;
        const d = doc.data();
        const ends = d.endsAt && d.endsAt.toDate ? d.endsAt.toDate() : null;
        if (d.enabled && ends && ends > new Date()) window.location.replace('maintenance');
    }, function () {});
})();

document.addEventListener('DOMContentLoaded', () => {
    // ── AUTH & INIT ───────────────────────────────────────────
    const userNameDisplay = document.getElementById('userNameDisplay');
    const loggedUsername = localStorage.getItem('hotelUsername') || 'Admin';
    const loggedRole = (localStorage.getItem('hotelRole') || '').toLowerCase();
    let canManageRooms = false;
    let canCompleteMewsIdentity = false;
    let isAdminUser = loggedRole === 'admin' || loggedUsername.toLowerCase() === 'admin';
    if (userNameDisplay) userNameDisplay.textContent = loggedUsername;

    auth.onAuthStateChanged(async (user) => {
        canCompleteMewsIdentity = false;
        if (!user) { window.location.href = 'login'; return; }
        // Confirm admin from Firestore (source of truth) and reveal the Admin link.
        try {
            const doc = await db.collection('systemUsers').doc(user.uid).get();
            if (doc.exists) {
                const data = doc.data();
                if (data.role) localStorage.setItem('hotelRole', data.role);
                const role = (data.role || '').toLowerCase();
                canManageRooms = role === 'admin' || role === 'manager';
                canCompleteMewsIdentity = data.role === 'admin' && data.tenantId === TENANT_ID && data.disabled !== true && data.active !== false;
                const uname = (data.username || '').toLowerCase();
                if (role === 'admin' || uname === 'admin') isAdminUser = true;
            }
        } catch (e) { console.error('Auth check failed', e); }

        watchDirectory();
        if (isAdminUser) {
            const adminLink = document.getElementById('adminLink');
            if (adminLink) adminLink.style.display = 'inline-block';
            const adminNavMobile = document.getElementById('crmAdminNavMobile');
            if (adminNavMobile) adminNavMobile.style.display = 'flex';
        }
    });

    document.getElementById('logoutBtn')?.addEventListener('click', () => hotelSignOut('login'));

    // ── DATA STATE ─────────────────────────────────────────────
    let guestDirectory = [];
    let guestLogs = [];
    let reservations = [];
    let currentGuestId = null;
    let filterStatus = 'in_house';
    let timelineFilter = 'all';

    // ── CORE FUNCTIONS ─────────────────────────────────────────
    // Misafir aktivitesi (guestLogs + reservations) yalnızca bir misafir detayı
    // ya da birleştirme/uzlaştırma açıldığında gerekir. Bu iki koleksiyon zamanla
    // sınırsız büyüdüğünden, her CRM açılışında/işleminde değil yalnızca talep
    // üzerine bir kez yüklenir. İsim eşleştirmesi büyük/küçük harf duyarsız
    // olduğundan (hedefli sunucu sorgusu kayıtları atlayabilir) tam yükleme korunur.
    let activityLoaded = false;
    let activityLoadedAt = 0;
    // "Bir kez yükle" önbelleği süresiz kalırsa (activityLoaded hiç sıfırlanmaz),
    // CRM açık bırakılan bir vardiyada başka bir modülün (panel.js/concierge.js)
    // eklediği yeni log/rezervasyon hiç görünmez — bayat veri kalıcı olur. TTL
    // ile periyodik tazeleme, tam canlı streaming maliyetine girmeden bunu giderir.
    const ACTIVITY_TTL_MS = 3 * 60 * 1000;
    const ensureGuestActivity = async () => {
        if (activityLoaded && (Date.now() - activityLoadedAt) < ACTIVITY_TTL_MS) return;
        const logsSnap = await db.collection('guestLogs').where('tenantId', '==', TENANT_ID).get();
        guestLogs = logsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        const resSnap = await db.collection('reservations').where('tenantId', '==', TENANT_ID).get();
        reservations = resSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        activityLoaded = true;
        activityLoadedAt = Date.now();
    };

    // Yalnızca misafir rehberini (liste için yeterli) yükler.
    const directoryQuery = db.collection('guestDirectory').where('tenantId', '==', TENANT_ID);
    let stopDirectory, stopRooms;
    const closing = new Set();

    async function checkOut(guest, automatic = false) {
        const ref = db.collection('guestDirectory').doc(guest.id);
        await db.runTransaction(async tx => {
            const snap = await tx.get(ref);
            const current = snap.data();
            if (!current || current.status !== 'in_house' || current.activeStayId !== guest.activeStayId) return;
            if (automatic && (current.provider === 'mews' || !current.checkOut || current.checkOut >= today())) return;
            if (current.activeStayId) {
                const stay = db.collection('stays').doc(current.activeStayId);
                if ((await tx.get(stay)).exists) {
                    tx.update(stay, {
                        status: 'checked_out', checkedOutBy: automatic ? 'auto-checkout' : loggedUsername,
                        checkedOutAt: firebase.firestore.FieldValue.serverTimestamp()
                    });
                }
            }
            tx.update(ref, {
                status: 'checked_out', activeStayId: firebase.firestore.FieldValue.delete(),
                lastUpdated: new Date().toISOString()
            });
        });
    }

    function applyDirectory(snapshot) {
        const previous = guestDirectory.find(g => g.id === currentGuestId);
        guestDirectory = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
        for (const [id, pending] of noteTimers) {
            const guest = guestDirectory.find(g => g.id === id);
            if (guest) guest.notes = pending.value;
        }
        const day = today();
        for (const guest of guestDirectory) {
            if (guest.provider === 'mews' || guest.status !== 'in_house' || !guest.checkOut || guest.checkOut >= day || closing.has(guest.id)) continue;
            closing.add(guest.id);
            checkOut(guest, true).catch(() => showToast('Otomatik çıkış kaydedilemedi.', true))
                .finally(() => closing.delete(guest.id));
        }
        renderGuestList();
        if (byId('roomPage').hidden) return;
        const selected = guestDirectory.find(g => g.id === currentGuestId);
        if (selected && statusKey(selected) === filterStatus) {
            if (previous?.lastUpdated !== selected.lastUpdated) viewGuestDetail(selected.id);
            else showRoster();
        } else if (rooms.some(room => room.id === selectedRoom)) {
            currentGuestId = null;
            showRoster();
        } else showBoard();
    }

    async function loadDirectory() {
        applyDirectory(await directoryQuery.get());
    }

    function watchDirectory() {
        if (stopDirectory) stopDirectory();
        if (stopRooms) stopRooms();
        stopDirectory = directoryQuery.onSnapshot(applyDirectory, error => {
            console.error('CRM directory', error);
            byId('guestList').textContent = 'Misafirler yüklenemedi. Bağlantınızı kontrol edin.';
        });
        stopRooms = roomsRef.onSnapshot(doc => {
            inventory = doc.exists ? doc.data().rooms : [];
            byId('manageRooms').hidden = !canManageRooms;
            byId('manageRooms').innerHTML = crmIc('gear') + (inventory.length ? ' Odaları yönet' : ' Odaları tanımla');
            renderGuestList();
        }, error => {
            console.error('CRM rooms', error);
            showToast('Oda tanımları yüklenemedi.', true);
        });
    }

    const generateTags = (logs, res) => {
        const tags = [];
        if (res.length > 2) tags.push('Sadık Misafir');
        if (logs.length > 3) tags.push('Sık Talep');
        if (res.some(r => r.serviceType === 'VIP')) tags.push('VIP');
        if (logs.some(l => l.complaint?.toLowerCase().includes('birthday'))) tags.push('Özel Gün');
        return tags;
    };

    // ── Görünüm yardımcıları ──────────────────────────────────
    const crmIc = (n) => (typeof window.UIcon === 'function' ? window.UIcon(n) : '');
    const CRM_TYPE_TR = { Restaurant: 'Restoran', Beach: 'Plaj', Transfer: 'Transfer', Flower: 'Çiçek', Cake: 'Pasta', Boat: 'Tekne', Tour: 'Tur', Other: 'Diğer' };
    const CRM_STATUS_TR = { Pending: 'Bekliyor', Confirmed: 'Onaylı', Done: 'Tamamlandı', Cancelled: 'İptal' };
    // "2026-11-09" → "9 Kas 2026"
    function fmtDayTR(iso) {
        const p = String(iso || '').slice(0, 10).split('-');
        if (p.length !== 3) return String(iso || '');
        const d = new Date(+p[0], +p[1] - 1, +p[2]);
        return isNaN(d) ? String(iso) : d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' });
    }
    // lastUpdated eksikse "Güncellendi Invalid Date" yazıyordu — boş döner.
    function updatedTxt(v) {
        if (!v) return '';
        const d = (v && v.toDate) ? v.toDate() : new Date(v);
        return isNaN(d) ? '' : d.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' });
    }

    const byId = id => document.getElementById(id);
    const roomsRef = db.collection('crmRooms').doc(TENANT_ID);
    let inventory = [], rooms = [], selectedRoom = null;
    let editingInventory = [], boardScroll = 0;
    const statusKey = guest => guest.status === 'pre_arrival' ? 'arrival' : guest.status;
    const roomTitle = room => room.name ? 'Oda ' + room.name : 'Oda atanmamış';
    const shortDate = iso => {
        if (!iso) return 'Tarih eksik';
        const date = new Date(iso + 'T12:00:00');
        return Number.isFinite(date.getTime()) ? date.toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' }) : iso;
    };
    const isMewsManaged = guest => !!guest && (guest.provider === 'mews' || String(guest.id || '').startsWith('mews_'));
    const missingMewsIdentity = guest => guest?.provider === 'mews' && (!guest.surname || !guest.birthDate);
    const canCompleteIdentity = guest => canCompleteMewsIdentity && guest?.tenantId === TENANT_ID && guest.status === 'in_house' && /^mews_[a-f0-9]{64}$/.test(guest.id) && /^mews_[a-f0-9]{64}$/.test(guest.activeStayId || '') && missingMewsIdentity(guest);
    const missingInfo = guest => !CrmRooms.roomOf(guest) || !guest.checkIn || !guest.checkOut || !hasBirthDate(guest);
    const avatar = guest => {
        const parts = String(guest.name || '?').trim().split(/\s+/);
        const initials = parts[0].slice(0, 1) + (parts.length > 1 ? parts.at(-1).slice(0, 1) : '');
        return `<span class="person-avatar" aria-hidden="true">${esc(initials.toLocaleUpperCase('tr-TR'))}</span>`;
    };

    let identityTarget = null;
    let identitySaving = false;
    const identityDialog = byId('mewsIdentityDialog');
    function openIdentityDialog(guest) {
        if (!canCompleteIdentity(guest) || identitySaving) return;
        identityTarget = {guestId:guest.id,stayId:guest.activeStayId};
        byId('mewsIdentityGuest').textContent = guest.name || '';
        const surname = byId('mewsIdentitySurname'), birth = byId('mewsIdentityBirth');
        surname.value = guest.surname || ''; surname.disabled = !!guest.surname; surname.required = !surname.disabled;
        birth.value = guest.birthDate || ''; birth.disabled = !!guest.birthDate; birth.required = !birth.disabled;
        birth.max = today();
        byId('mewsIdentityConfirmed').checked = false;
        byId('mewsIdentityError').textContent = '';
        identityDialog.showModal();
    }
    byId('guestDetail').addEventListener('click', event => {
        if (event.target.closest('#openMewsIdentity')) openIdentityDialog(guestDirectory.find(g=>g.id===currentGuestId));
    });
    byId('mewsIdentityCancel').onclick = () => { if (!identitySaving) identityDialog.close(); };
    identityDialog.addEventListener('cancel', event => { if(identitySaving) event.preventDefault(); });
    identityDialog.addEventListener('close', () => {
        identityTarget=null;
        byId('mewsIdentityForm').reset();
        byId('mewsIdentityGuest').textContent='';
        byId('mewsIdentityError').textContent='';
    });
    byId('mewsIdentityForm').onsubmit = async event => {
        event.preventDefault();
        if (identitySaving || !identityTarget) return;
        const g=guestDirectory.find(g=>g.id===identityTarget.guestId);
        if (!canCompleteIdentity(g) || g.activeStayId!==identityTarget.stayId) {
            byId('mewsIdentityError').textContent='Konaklama değişti. Pencereyi yeniden açın.';return;
        }
        const surname=byId('mewsIdentitySurname'), birth=byId('mewsIdentityBirth');
        const payload={...identityTarget,confirmed:byId('mewsIdentityConfirmed').checked};
        if(!surname.disabled)payload.surname=surname.value.trim();
        if(!birth.disabled)payload.birthDate=birth.value;
        identitySaving=true;
        byId('mewsIdentitySave').disabled=true;
        byId('mewsIdentityCancel').disabled=true;
        byId('mewsIdentityError').textContent='';
        try{
            await firebase.app().functions('us-central1').httpsCallable('pmsCompleteMewsIdentity')(payload);
            identityDialog.close();
            showToast('Kimlik bilgileri kaydedildi.');
        }catch(error){
            byId('mewsIdentityError').textContent=error.code==='functions/failed-precondition'?'Kayıt değişti. Pencereyi yeniden açın.':error.code==='functions/permission-denied'?'Bu işlem için yönetici yetkisi gerekli.':'Kimlik bilgileri kaydedilemedi. Bilgileri kontrol edin.';
        }finally{
            identitySaving=false;
            byId('mewsIdentitySave').disabled=false;
            byId('mewsIdentityCancel').disabled=false;
        }
    };

    function previewInventory() {
        try {
            const parsed = CrmRooms.parse(byId('roomNumbers').value);
            byId('roomPreview').textContent = parsed.length + ' oda';
            byId('saveRooms').disabled = false;
            return parsed;
        } catch (error) {
            byId('roomPreview').textContent = error.message;
            byId('saveRooms').disabled = true;
            return null;
        }
    }
    byId('manageRooms').onclick = () => {
        editingInventory = inventory.slice();
        const names = inventory.length ? inventory : rooms.map(room => room.name).filter(Boolean);
        byId('roomNumbers').value = names.join(', ');
        previewInventory();
        byId('roomSetup').showModal();
    };
    byId('roomNumbers').oninput = previewInventory;
    byId('cancelRooms').onclick = () => byId('roomSetup').close();
    byId('setupForm').onsubmit = async event => {
        event.preventDefault();
        const names = previewInventory();
        if (!names) return;
        byId('saveRooms').disabled = true;
        try {
            await db.runTransaction(async tx => {
                const doc = await tx.get(roomsRef);
                const current = doc.exists ? doc.data().rooms : [];
                if (JSON.stringify(current) !== JSON.stringify(editingInventory)) {
                    throw new Error('Oda listesi değişti. Pencereyi kapatıp yeniden açın.');
                }
                tx.set(roomsRef, { rooms: names });
            });
            byId('roomSetup').close();
            showToast('Oda listesi kaydedildi.');
        } catch (error) {
            byId('roomPreview').textContent = error.message;
        } finally {
            byId('saveRooms').disabled = false;
        }
    };

    function personRow(guest, archive = false) {
        const dates = [shortDate(guest.checkIn), shortDate(guest.checkOut)].join(' – ');
        const room = CrmRooms.roomOf(guest);
        const subtitle = archive ? (room ? 'Oda ' + room : 'Oda atanmamış') + ' · ' + dates : dates;
        return `<button class="person-row" data-person="${esc(guest.id)}" aria-pressed="${guest.id === currentGuestId}">
            ${avatar(guest)}<span class="person-copy"><strong>${esc(guest.name)}${guest.vip ? ' · VIP' : ''}</strong>
            <small>${esc(subtitle)}</small>
            ${guest.status === 'in_house' && (missingMewsIdentity(guest) || !hasBirthDate(guest)) ? '<small class="room-warning">QR kimlik bilgisi eksik</small>' : ''}
            </span>${crmIc('chevronRight')}</button>`;
    }

    function roomCard(room, day) {
        const guests = room.guests;
        const departures = guests.map(g => g.checkOut).filter(Boolean).sort();
        const due = departures.includes(day);
        const state = !room.name ? 'Oda gerekli' : !guests.length ? 'Boş' : due ? 'Bugün çıkış' : 'Konaklıyor';
        const tone = !room.name || due ? 'due' : guests.length ? 'occupied' : 'vacant';
        const next = departures.length ? (guests.length > 1 ? 'İlk çıkış · ' : 'Çıkış · ') + shortDate(departures[0]) : 'Çıkış tarihi eksik';
        return `<button class="room-card" data-room="${esc(room.id)}">
            <span class="room-top"><strong>${esc(room.name || 'Atamasız')}</strong><span class="room-state ${tone}">${state}</span></span>
            <span class="room-people">${guests.slice(0, 2).map(g => `<span>${avatar(g)}<span>${esc(g.name)}</span>${g.vip ? '<b class="room-vip">VIP</b>' : ''}</span>`).join('')}
            ${guests.length > 2 ? '<small>+' + (guests.length - 2) + ' misafir daha</small>' : ''}
            ${!guests.length ? 'Misafir ekle' : ''}</span>
            <span class="room-foot">${crmIc('users')}${guests.length} kişi <span>${guests.length ? esc(next) : ''}</span>${crmIc('chevronRight')}</span>
        </button>`;
    }

    function renderGuestList() {
        const day = today();
        rooms = CrmRooms.group(inventory, guestDirectory);
        const active = guestDirectory.filter(g => g.status === 'in_house');
        const occupied = rooms.filter(r => r.name && r.guests.length).length;
        const vacant = rooms.filter(r => !r.guests.length).length;
        const leaving = active.filter(g => g.checkOut === day).length;
        const live = filterStatus === 'in_house';
        byId('boardDate').textContent = new Date().toLocaleDateString('tr-TR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Istanbul' });
        byId('arrivalCount').textContent = guestDirectory.filter(g => g.status === 'pre_arrival').length;
        byId('pastCount').textContent = guestDirectory.filter(g => g.status === 'checked_out').length;
        byId('roomStats').hidden = !live;
        byId('roomFilter').hidden = !live;
        byId('roomStats').innerHTML = [
            ['home', 'Dolu oda', occupied, 'occupied'], ['users', 'Konaklayan kişi', active.length, 'occupied'],
            ['grid', 'Boş oda', inventory.length ? vacant : '—', 'vacant'], ['logout', 'Bugün çıkacak kişi', leaving, 'departure']
        ].map(([icon, label, count, filter]) => `<button class="room-stat" data-show="${filter}"><span>${crmIc(icon)}</span><span>${label}<strong>${count}</strong></span></button>`).join('');
        const optionList = rooms.filter(r => r.name).map(r => `<option value="${esc(r.name)}">${r.guests.length ? r.guests.length + ' kişi' : 'Boş'}</option>`).join('');
        byId('roomOptions').innerHTML = optionList;
        const search = CrmRooms.key(byId('guestSearch').value);
        const matches = g => [g.name, g.room, g.phone, g.email].some(value => CrmRooms.key(value).includes(search));
        const list = byId('guestList');
        list.classList.toggle('archive-list', !live);
        document.querySelectorAll('.board-tabs button').forEach(btn => {
            const selected = btn.dataset.filter === filterStatus;
            btn.classList.toggle('active', selected);
            btn.setAttribute('aria-pressed', String(selected));
        });
        if (live) {
            const filter = byId('roomFilter').value;
            const visible = rooms.filter(room => {
                if (!CrmRooms.key(room.name).includes(search) && !room.guests.some(matches)) return false;
                if (filter === 'all') return true;
                if (filter === 'vacant') return !room.guests.length;
                if (filter === 'departure') return room.guests.some(g => g.checkOut === day);
                if (filter === 'missing') return room.guests.some(missingInfo);
                return room.guests.length > 0;
            });
            list.innerHTML = visible.map(room => roomCard(room, day)).join('');
        } else {
            const dateKey = filterStatus === 'arrival' ? 'checkIn' : 'checkOut';
            const direction = filterStatus === 'arrival' ? 1 : -1;
            list.innerHTML = guestDirectory.filter(g => statusKey(g) === filterStatus && matches(g))
                .sort((a, b) => direction * String(a[dateKey] || '').localeCompare(String(b[dateKey] || '')))
                .map(g => personRow(g, true)).join('');
        }
        if (!list.children.length) {
            const empty = live && !search && !active.length && byId('roomFilter').value === 'occupied';
            list.innerHTML = `<div class="room-empty">${crmIc(live ? 'home' : 'users')}<strong>${empty ? 'Şu anda konaklayan misafir yok' : 'Eşleşen kayıt yok'}</strong>
                ${empty ? '<button class="room-button" data-empty-add>Misafir ekle</button>' : ''}
                ${live && !inventory.length && !byId('manageRooms').hidden ? '<button class="room-button" data-setup>Odaları tanımla</button>' : ''}</div>`;
        }
    }

    function showBoard() {
        selectedRoom = null;
        currentGuestId = null;
        byId('roomPage').hidden = true;
        byId('roomBoard').hidden = false;
        byId('guestDetail').replaceChildren();
        renderGuestList();
        byId('workspace').scrollTop = boardScroll;
    }
    function showRoster() {
        if (!byId('roomBoard').hidden) boardScroll = byId('workspace').scrollTop;
        byId('roomBoard').hidden = true;
        byId('roomPage').hidden = false;
        const room = rooms.find(r => r.id === selectedRoom);
        const panel = byId('occupants');
        panel.hidden = !room;
        byId('roomPage').classList.toggle('archive-profile', !room);
        byId('backLabel').textContent = room ? 'Odalara dön' : 'Listeye dön';
        if (room) {
            panel.innerHTML = `<div class="roster-heading"><h2>${esc(roomTitle(room))}</h2><span>${room.guests.length} kişi</span></div>
                ${room.guests.map(g => personRow(g)).join('')}
                ${room.name ? '<button class="room-button primary" id="addOccupant">' + crmIc('plus') + ' Odaya misafir ekle</button>' : ''}`;
        }
        if (!currentGuestId) {
            byId('guestDetail').innerHTML = '<div class="room-empty">' + crmIc('user') +
                (room?.guests.length ? 'Profilini açmak için bir misafir seçin.' : 'Bu odada konaklayan misafir yok.') + '</div>';
        }
    }

    byId('backToBoard').onclick = showBoard;
    byId('roomFilter').onchange = renderGuestList;
    byId('roomStats').onclick = event => {
        const button = event.target.closest('[data-show]');
        if (!button) return;
        byId('guestSearch').value = '';
        byId('roomFilter').value = button.dataset.show;
        renderGuestList();
    };
    byId('workspace').addEventListener('click', event => {
        const button = event.target.closest('button');
        if (!button) return;
        if (button.hasAttribute('data-setup')) byId('manageRooms').click();
        if (button.hasAttribute('data-empty-add')) openAddGuest();
        if (button.hasAttribute('data-room')) {
            selectedRoom = button.dataset.room;
            currentGuestId = null;
            showRoster();
            byId('workspace').scrollTop = 0;
            byId('backToBoard').focus();
        }
        if (button.dataset.person) viewGuestDetail(button.dataset.person);
        if (button.id === 'addOccupant') {
            const room = rooms.find(r => r.id === selectedRoom);
            if (!room?.name) return;
            openGuestForm(null);
            field('Room').value = room.name;
            field('Title').textContent = roomTitle(room) + ' · Misafir ekle';
            const dates = new Set(room.guests.map(g => g.checkOut || ''));
            field('CheckIn').value = today();
            if (dates.size === 1 && room.guests[0].checkOut > today()) field('CheckOut').value = room.guests[0].checkOut;
            updateDates();
        }
    });

    window.viewGuestDetail = async guestId => {
        const guest = guestDirectory.find(g => g.id === guestId);
        if (!guest) return;
        const changedPerson = currentGuestId !== guestId;
        if (changedPerson) timelineFilter = 'all';
        currentGuestId = guestId;
        selectedRoom = guest.status === 'in_house' ? CrmRooms.key(CrmRooms.roomOf(guest)) : null;
        showRoster();
        const detailEl = byId('guestDetail');
        detailEl.textContent = 'Profil yükleniyor…';
        try { await ensureGuestActivity(); }
        catch (error) { showToast('Misafir geçmişi yüklenemedi.', true); }
        if (currentGuestId !== guestId) return;
        const belongs = record => CrmRooms.belongsTo(record, guest, guestDirectory);
        const gLogs = guestLogs.filter(belongs);
        const gRes = reservations.filter(belongs);

        const tags = generateTags(gLogs, gRes);
        if (guest.vip && !tags.includes('VIP')) tags.push('VIP');
        const facts = Object.entries(contactFields).filter(([key]) => guest[key]);

        const interactions = [
            ...gLogs.map(l => ({ ...l, interactionType: 'issue', sortDate: l.createdAt ? (l.createdAt.toDate ? l.createdAt.toDate() : new Date(l.createdAt)) : new Date(l.date) })),
            ...gRes.map(r => ({ ...r, interactionType: 'concierge', sortDate: r.createdAt ? (r.createdAt.toDate ? r.createdAt.toDate() : new Date(r.createdAt)) : new Date(r.date) }))
        ];

        interactions.sort((a,b) => b.sortDate - a.sortDate);

        const filteredInteractions = interactions.filter(i => {
            if (timelineFilter === 'all') return true;
            if (timelineFilter === 'issues') return i.interactionType === 'issue';
            if (timelineFilter === 'concierge') return i.interactionType === 'concierge';
            return true;
        });

        detailEl.innerHTML = `
            <div class="profile-header">
                <div class="profile-main-info">
                    <h1>${esc(guest.name)}</h1>
                    <div class="guest-tags" style="margin: 8px 0;">
                        ${tags.map(t => `<span class="tag">${esc(t)}</span>`).join('')}
                    </div>
                    <div class="profile-room-badge">
                        <span>Oda ${esc(guest.room && guest.room !== 'Pre-Arrival' ? guest.room : '—')}</span>
                        ${updatedTxt(guest.lastUpdated) ? `<span>Güncellendi ${esc(updatedTxt(guest.lastUpdated))}</span>` : ''}
                    </div>
                    <div class="profile-facts">
                        ${guest.checkIn ? `<span class="pf"><b>Giriş</b>${esc(fmtDayTR(guest.checkIn))}</span>` : ''}
                        ${guest.checkOut ? `<span class="pf"><b>Çıkış</b>${esc(fmtDayTR(guest.checkOut))}</span>` : ''}
                        ${guest.birthDate ? `<span class="pf"><b>Doğum tarihi</b>${esc(fmtDayTR(guest.birthDate))}</span>`
                            : guest.birthYear ? `<span class="pf"><b>Doğum yılı</b>${esc(guest.birthYear)}</span>` : ''}
                    </div>
                    <div class="guest-contact">
                        ${facts.map(([key, label]) => `<div><b>${label}</b> ${esc(guest[key])}</div>`).join('')}
                    </div>
                    ${((missingMewsIdentity(guest) || !hasBirthDate(guest)) && guest.status === 'in_house') ? `<div class="profile-warn">${crmIc('alert')} ${isMewsManaged(guest) ? 'QR girişi için kimlik bilgisi eksik.' : 'QR girişi için Düzenle bölümünden tam doğum tarihini girin.'}</div>` : ''}
                </div>
                <!-- Buton hiyerarşisi: tek birincil eylem (Giriş/Çıkış), diğerleri
                     nötr; Sil yıkıcı ama sessiz. Eskiden turuncu/gri/mor/kırmızı
                     dört renkli buton yan yanaydı. -->
                <div class="profile-actions">
                    ${isMewsManaged(guest) ? `<div class="profile-warn">${crmIc('link')} Mews PMS tarafından yönetiliyor. Mevcut kimlik ve konaklama bilgilerini Mews üzerinden düzenleyin.</div>${canCompleteIdentity(guest) ? '<button class="crm-act" id="openMewsIdentity" type="button">Kimlik bilgilerini tamamla</button>' : ''}` : `
                    ${guest.status === 'pre_arrival' ? `
                    <button class="crm-act primary" onclick="toggleStatus('${guest.id}', 'in_house')">${crmIc('check')} Giriş Yap</button>
                    ` : `
                    <button class="crm-act primary" onclick="toggleStatus('${guest.id}', '${guest.status === 'in_house' ? 'checked_out' : 'in_house'}')">
                        ${crmIc(guest.status === 'in_house' ? 'logout' : 'check')} ${guest.status === 'in_house' ? 'Çıkış Yap' : 'Giriş Yap'}
                    </button>
                    `}
                    <button class="crm-act" onclick="openRoomChangeModal('${guest.id}')">${crmIc('pencil')} Düzenle</button>
                    ${isAdminUser ? `
                    <button class="crm-act" onclick="openMergeModal('${guest.id}')">${crmIc('link')} Birleştir</button>
                    <button class="crm-act danger" onclick="deleteGuest('${guest.id}')" aria-label="Misafiri sil">${crmIc('trash')} Sil</button>
                    ` : ''}
                    `}
                </div>
            </div>

            <div class="guest-notes-area">
                <div class="notes-header">
                    <span>Personel Notları & Tercihler</span>
                    <span style="opacity:0.6; font-size:10px;">Otomatik kaydediliyor...</span>
                </div>
                <div class="notes-content">
                    <textarea id="guestNotesInput" placeholder="Tercih, alerji veya özel istekleri ekleyin..."
                              oninput="updateGuestNotes('${guest.id}', this.value)">${esc(guest.notes || '')}</textarea>
                </div>
            </div>

            <div class="profile-grid">
                <div class="info-card">
                    <label>Toplam Etkileşim</label>
                    <div class="val">${interactions.length}</div>
                </div>
                <div class="info-card">
                    <label>Çözüm Oranı</label>
                    <div class="val">${gLogs.length === 0 ? '—' : '%' + Math.round((gLogs.filter(l => l.status === 'Solved').length / gLogs.length) * 100)}</div>
                </div>
                <div class="info-card">
                    <label>Durum</label>
                    <div class="val st-${esc(guest.status || 'checked_out')}">${guest.status === 'in_house' ? 'Konaklıyor' : (guest.status === 'pre_arrival' ? 'Bekleniyor' : 'Çıkış yaptı')}</div>
                </div>
            </div>

            <div class="interaction-history">
                <div class="detail-tabs">
                    <button class="tab-link ${timelineFilter === 'all' ? 'active' : ''}" onclick="setTimelineFilter('all')">Tümü</button>
                    <button class="tab-link ${timelineFilter === 'issues' ? 'active' : ''}" onclick="setTimelineFilter('issues')">Talepler</button>
                    <button class="tab-link ${timelineFilter === 'concierge' ? 'active' : ''}" onclick="setTimelineFilter('concierge')">Concierge</button>
                </div>
                
                <div class="history-timeline">
                    ${filteredInteractions.length === 0 ? '<p style="color:#888; padding:20px;">Bu kategoride kayıt yok.</p>' : filteredInteractions.map(i => {
                        const isIssue = i.interactionType === 'issue';
                        const resDetail = i.type === 'Transfer' ? [i.from, i.to].filter(Boolean).join(' → ') : (i.resName || i.vessel || i.otherType || '');
                        const title = isIssue ? i.complaint : `${CRM_TYPE_TR[i.type] || i.type || 'Rezervasyon'} rezervasyonu${resDetail ? ' · ' + resDetail : ''}`;
                        const desc = isIssue ? (i.solution || '') : (i.notes || '');

                        return `
                            <div class="timeline-item ${isIssue ? 'issue' : 'concierge'}">
                                <div class="item-header">
                                    <span class="item-type type-${isIssue ? 'issue' : 'concierge'}">${isIssue ? 'Kayıt' : 'Concierge'}</span>
                                    <span class="item-date">${isNaN(new Date(i.sortDate)) ? '' : new Date(i.sortDate).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                                </div>
                                <div class="item-title">${esc(title)}</div>
                                <div class="item-desc">${esc(desc)}</div>
                                <div style="font-size:11px; color:#94a3b8; margin-top:8px;">
                                    ${isIssue ? `Departman: ${esc(i.department)} • Personel: ${esc(i.staffInitial)}` : `${i.date ? esc(fmtDayTR(i.date)) + ' ' : ''}${esc(i.time || '')} • Durum: ${esc(CRM_STATUS_TR[i.status] || i.status || 'Bekliyor')} • Personel: ${esc(i.staffInitial)}`}
                                </div>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `;
        if (changedPerson && window.matchMedia('(max-width: 900px)').matches) {
            detailEl.scrollIntoView({ block: 'start' });
        } else if (changedPerson) byId('workspace').scrollTop = 0;
    };

    window.setTimelineFilter = (filter) => {
        timelineFilter = filter;
        if (currentGuestId) viewGuestDetail(currentGuestId);
    };

    const noteTimers = new Map();
    window.updateGuestNotes = (guestId, value) => {
        clearTimeout(noteTimers.get(guestId)?.timer);
        const guest = guestDirectory.find(g => g.id === guestId);
        if (guest) guest.notes = value;
        const timer = setTimeout(async () => {
            try { await db.collection('guestDirectory').doc(guestId).update({ notes: value }); }
            catch (error) { showToast('Personel notu kaydedilemedi.', true); }
            finally { if (noteTimers.get(guestId)?.timer === timer) noteTimers.delete(guestId); }
        }, 500);
        noteTimers.set(guestId, { timer, value });
    };

    window.toggleStatus = async (guestId, newStatus) => {
        const guest = guestDirectory.find(g => g.id === guestId);
        if (!guest) return;
        if (isMewsManaged(guest)) return showToast('Konaklama Mews tarafından yönetiliyor.', true);
        if (newStatus === 'in_house') {
            openGuestForm(guest, true);
            return;
        }
        if (!confirm(guest.name + ' için çıkış yapılsın mı?')) return;
        try {
            await checkOut(guest);
            showToast('Misafirin çıkışı yapıldı.');
        } catch (error) { showToast('Çıkış kaydedilemedi.', true); }
    };

    window.deleteGuest = async (guestId) => {
        if (!isAdminUser) {
            return showToast('Misafiri yalnızca yönetici silebilir.', true);
        }
        // guestName her zaman guestDirectory'deki (zaten yüklü, güvenilir) kayıttan
        // okunur — onclick attribute'una serbest metin gömülmez (bkz. güvenlik
        // denetimi: misafir adının onclick içine ham/eksik-escape edilmiş şekilde
        // yerleştirilmesi stored XSS'e yol açıyordu).
        const guest = guestDirectory.find(g => g.id === guestId);
        if (isMewsManaged(guest) || String(guestId).startsWith('mews_')) return showToast('Mews misafiri silinemez.', true);
        const guestName = guest ? guest.name : guestId;

        if (!confirm(`${guestName} profili kalıcı olarak silinsin mi?\n\nMisafir listeden kaldırılır; geçmiş talep kayıtları korunur.`)) {
            return;
        }

        try {
            await db.collection('guestDirectory').doc(guestId).delete();
            showToast(`${guestName} silindi.`);
            showBoard();
        } catch (e) {
            console.error("Delete failed", e);
            showToast('Silinemedi. Yetkinizi kontrol edin.', true);
        }
    };

    // ── MERGE GUESTS ───────────────────────────────────────────
    let mergePrimaryId = null;

    function populateMergeOptions(search) {
        const sel = document.getElementById('mergeSelect');
        if (!sel) return;
        const s = (search || '').toLowerCase();
        const opts = guestDirectory
            .filter(g => g.id !== mergePrimaryId && !isMewsManaged(g))
            .filter(g => !s || g.name.toLowerCase().includes(s) || (g.room && g.room.toLowerCase().includes(s)))
            .sort((a, b) => a.name.localeCompare(b.name));
        const statusLabel = (st) => st === 'in_house' ? 'Konaklayan' : (st === 'pre_arrival' ? 'Bekleyen' : 'Çıkış yaptı');
        sel.innerHTML = opts.map(g =>
            `<option value="${g.id}">${esc(g.name)} — ${esc(g.room || '—')} (${statusLabel(g.status)})</option>`
        ).join('');
    }

    window.openMergeModal = (primaryId) => {
        if (!isAdminUser) return showToast('Misafir birleştirmeyi yalnızca yönetici yapabilir.', true);
        const primary = guestDirectory.find(g => g.id === primaryId);
        if (!primary) return;
        if (isMewsManaged(primary)) return showToast('Mews misafiri birleştirilemez.', true);
        mergePrimaryId = primaryId;
        document.getElementById('mergePrimaryName').textContent = primary.name;
        document.getElementById('mergeSearch').value = '';
        populateMergeOptions('');
        const modal = document.getElementById('mergeModal');
        modal.style.display = 'flex';
        modal.style.alignItems = 'center';
        modal.style.justifyContent = 'center';
    };

    window.closeMergeModal = () => {
        document.getElementById('mergeModal').style.display = 'none';
        mergePrimaryId = null;
    };

    window.submitMerge = async () => {
        if (!isAdminUser) return showToast('Misafir birleştirmeyi yalnızca yönetici yapabilir.', true);
        const secondaryId = document.getElementById('mergeSelect').value;
        if (!mergePrimaryId || !secondaryId) return showToast('Birleştirilecek mükerrer misafiri seçin.', true);
        if (secondaryId === mergePrimaryId) return showToast('Misafir kendisiyle birleştirilemez.', true);

        const primary = guestDirectory.find(g => g.id === mergePrimaryId);
        const secondary = guestDirectory.find(g => g.id === secondaryId);
        if (!primary || !secondary) return showToast('Misafir bulunamadı.', true);
        if (isMewsManaged(primary) || isMewsManaged(secondary)) return showToast('Mews misafiri birleştirilemez.', true);

        if (!confirm(`"${secondary.name}" profili "${primary.name}" ile birleştirilsin mi?\n\n"${secondary.name}" adına kayıtlı tüm rezervasyon, talep ve notlar "${primary.name}" profiline taşınır ve mükerrer profil silinir. Bu işlem geri alınamaz.`)) {
            return;
        }

        const btn = document.querySelector('#mergeModal button:last-child');
        const originalText = btn.textContent;
        btn.textContent = 'Merging...';
        btn.disabled = true;

        try {
            await ensureGuestActivity(); // birleştirilecek kayıtları okumak için aktivite gerekir


            // Reassign the duplicate's reservations + logs to the primary name.
            // Uzun süredir konaklayan/çok talepli bir misafirde bu ikisinin
            // toplamı 500 işlemlik batch limitini aşabilir — tek batch bu
            // durumda TÜMÜYLE reddedilirdi (merge "başarılı" görünüp hiçbir
            // kayıt taşınmazdı). 450'lik parçalara bölünerek sırayla commit edilir.
            const ops = [];
            // Hem legacy isim eşleşmesi hem guestId eşleşmesi taşınır — kimlik
            // migrasyonu sonrası kayıtlar isimle değil guestId ile bağlı.
            reservations
                .filter(r => CrmRooms.belongsTo(r, secondary, guestDirectory))
                .forEach(r => ops.push(b => b.update(db.collection('reservations').doc(r.id), { guestName: primary.name, guestId: primary.id })));
            guestLogs
                .filter(l => CrmRooms.belongsTo(l, secondary, guestDirectory))
                .forEach(l => ops.push(b => b.update(db.collection('guestLogs').doc(l.id), { guestName: primary.name, guestId: primary.id })));
            // Mükerrer profilin konaklamaları da birincil misafire taşınır.
            try {
                const staySnap = await db.collection('stays')
                    .where('tenantId', '==', TENANT_ID).where('guestId', '==', secondary.id).get();
                staySnap.docs.forEach(d => ops.push(b => b.update(db.collection('stays').doc(d.id), { guestId: primary.id, guestName: primary.name })));
            } catch (e) { console.error('stay merge read failed', e); }

            // Merge notes
            const primaryNotes = (primary.notes || '').trim();
            const secondaryNotes = (secondary.notes || '').trim();
            let mergedNotes = primaryNotes;
            if (secondaryNotes && !primaryNotes.includes(secondaryNotes)) {
                mergedNotes = primaryNotes
                    ? `${primaryNotes}\n\n[Merged from ${secondary.name}]\n${secondaryNotes}`
                    : secondaryNotes;
            }

            const CHUNK = 450;
            for (let i = 0; i < ops.length; i += CHUNK) {
                const b = db.batch();
                ops.slice(i, i + CHUNK).forEach(applyOp => applyOp(b));
                await b.commit();
            }

            const finalBatch = db.batch();
            const primaryUpd = {
                notes: mergedNotes,
                lastUpdated: new Date().toISOString()
            };
            // Birincil profilin aktif konaklaması yoksa mükerrer profilinki devralınır.
            if (!primary.activeStayId && secondary.activeStayId) primaryUpd.activeStayId = secondary.activeStayId;
            finalBatch.update(db.collection('guestDirectory').doc(primary.id), primaryUpd);
            // Remove the duplicate profile
            finalBatch.delete(db.collection('guestDirectory').doc(secondary.id));
            await finalBatch.commit();

            showToast(`"${secondary.name}" → "${primary.name}" birleştirildi.`);
            closeMergeModal();
            filterStatus = statusKey(primary);
            currentGuestId = primary.id;
            activityLoaded = false; // isimler değişti → aktiviteyi tazele
            await loadDirectory();
            viewGuestDetail(primary.id);
        } catch (e) {
            console.error('Merge failed', e);
            showToast('Birleştirilemedi. Yetkinizi kontrol edin.', true);
        } finally {
            btn.textContent = originalText;
            btn.disabled = false;
        }
    };

    // ── EVENT LISTENERS ────────────────────────────────────────
    document.getElementById('mergeSearch')?.addEventListener('input', (e) => populateMergeOptions(e.target.value));
    document.getElementById('guestSearch')?.addEventListener('input', renderGuestList);
    // Genel aramadan "CRM'de aç": arama kutusunu doldurup listeyi süz.
    function applySearch(q) {
        const el = document.getElementById('guestSearch');
        if (!el || !q) return;
        showBoard();
        const match = guestDirectory.find(g => [g.name, g.room].some(v => CrmRooms.key(v).includes(CrmRooms.key(q))));
        if (match) filterStatus = statusKey(match);
        el.value = q;
        renderGuestList();
        try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
    window.addEventListener('message', (e) => {
        const d = e.data;
        if (!d || !d.__mgShell || d.type !== 'deepLink' || e.source !== window.parent) return;
        const p = new URLSearchParams(d.query || '');
        if (p.get('new')) openAddGuest();   // klavye kısayolu N
        else applySearch(p.get('q'));
    });
    try { const q0 = new URLSearchParams(location.search).get('q'); if (q0) setTimeout(() => applySearch(q0), 0); } catch (e) {}

    const modal = document.getElementById('addGuestModal');
    const form = document.getElementById('guestForm');
    const field = key => document.getElementById('ag' + key);
    const contactFields = {
        phone: 'Telefon', email: 'E-posta', nationality: 'Uyruk',
        language: 'İletişim dili', company: 'Şirket', preferences: 'Tercihler'
    };
    const contactInput = key => field(key[0].toUpperCase() + key.slice(1));
    const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' });
    for (let year = Number(today().slice(0, 4)); year >= 1900; year--) {
        field('BirthYear').add(new Option(String(year), String(year)));
    }
    let editing = null;
    let returnFocus = null;
    let saving = false;

    function dateValue(value) {
        const raw = String(value || '').trim();
        const local = raw.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
        if (local) return [local[3], local[2].padStart(2, '0'), local[1].padStart(2, '0')].join('-');
        return /^\d{4}-\d\d-\d\d(?:T|$)/.test(raw) ? raw.slice(0, 10) : '';
    }

    function hasBirthDate(guest) {
        const iso = dateValue(guest.birthDate);
        if (!iso || iso < '1900-01-01' || iso > today()) return false;
        const date = new Date(iso + 'T00:00:00Z');
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso;
    }

    function addDays(iso, nights) {
        const date = new Date(iso + 'T00:00:00Z');
        date.setUTCDate(date.getUTCDate() + nights);
        return date.toISOString().slice(0, 10);
    }

    function manualDate(raw, current, birthday) {
        if (/^\d{4}-\d\d-\d\d$/.test(raw)) return raw;
        const parts = raw.match(/^(\d{1,2})(?:[./-](\d{1,2})(?:[./-](\d{4}))?)?$/)
            || raw.match(/^(\d\d)(\d\d)(\d{4})$/);
        if (!parts || (birthday && !parts[3])) return '';
        const [year, month] = current.split('-');
        return [parts[3] || year, (parts[2] || month).padStart(2, '0'), parts[1].padStart(2, '0')].join('-');
    }

    const dateEditors = ['CheckIn', 'CheckOut', 'BirthDate'].map(name => {
        const calendar = field(name);
        const birthday = name === 'BirthDate';
        const box = document.createElement('span');
        box.className = 'date-editor';
        const entry = document.createElement('input');
        entry.type = 'text';
        entry.placeholder = birthday ? 'GG.AA.YYYY' : 'Gün veya GG.AA.YYYY';
        entry.title = birthday ? 'Tam doğum tarihi' : 'Örneğin 17 bu ayın 17. gününü seçer';
        calendar.setAttribute('aria-label', calendar.parentElement.firstChild.textContent.trim() + ' takvimi');
        calendar.before(box);
        box.append(entry, calendar);
        box.insertAdjacentHTML('beforeend', '<svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18"/></svg>');
        function display() {
            entry.value = calendar.value.split('-').reverse().join('.');
        }
        entry.addEventListener('focus', () => entry.select());
        entry.addEventListener('input', () => {
            const raw = entry.value.trim();
            // Native date inputs reject impossible dates, including non-leap February 29.
            calendar.value = manualDate(raw, today(), birthday);
            entry.setCustomValidity(raw && !calendar.value ? 'Geçerli bir tarih girin (GG.AA.YYYY).' : '');
        });
        entry.addEventListener('blur', () => {
            if (calendar.value) display();
        });
        return { entry, calendar, display };
    });

    function updateDates(...sources) {
        for (const { entry, calendar, display } of dateEditors) {
            if (!sources.length || sources.includes(calendar)) {
                entry.setCustomValidity('');
                display();
            }
        }
        const start = field('CheckIn').value;
        const end = field('CheckOut').value;
        field('CheckOut').min = start ? addDays(start, 1) : '';
        const nights = start && end ? (Date.parse(end) - Date.parse(start)) / 86400000 : 0;
        field('Nights').textContent = nights > 0 ? nights + ' gece' : '';
        field('CheckOut').setCustomValidity(start && end && end <= start ? 'Çıkış, giriş tarihinden sonra olmalı.' : '');
        form.querySelectorAll('[data-nights]').forEach(button => {
            button.setAttribute('aria-pressed', Number(button.dataset.nights) === nights ? 'true' : 'false');
        });
        const birth = field('BirthDate').value;
        if (birth) field('BirthYear').value = birth.slice(0, 4);
        field('BirthYear').disabled = !!birth;
        field('Room').required = field('Status').value === 'in_house';
        field('RoomRequired').hidden = !field('Room').required;
    }

    form.addEventListener('input', event => {
        field('Error').textContent = '';
        updateDates(event.target);
    });
    form.addEventListener('invalid', event => {
        if (field('More').contains(event.target)) field('More').open = true;
    }, true);
    form.querySelectorAll('input[type=date]').forEach(input => {
        input.addEventListener('click', () => {
            try { input.showPicker?.(); } catch (_) { /* Native calendar control remains available. */ }
        });
    });
    field('Today').onclick = () => { field('CheckIn').value = today(); updateDates(field('CheckIn')); };
    form.querySelectorAll('[data-nights]').forEach(button => {
        button.onclick = () => {
            if (!field('CheckIn').value) field('CheckIn').value = today();
            field('CheckOut').value = addDays(field('CheckIn').value, Number(button.dataset.nights));
            updateDates(field('CheckIn'), field('CheckOut'));
        };
    });

    function fillProfile(guest) {
        field('Name').value = guest.name || '';
        field('Room').value = guest.room === 'Pre-Arrival' ? '' : guest.room || '';
        field('CheckIn').value = dateValue(guest.checkIn);
        field('CheckOut').value = dateValue(guest.checkOut);
        field('BirthDate').value = dateValue(guest.birthDate);
        field('BirthYear').value = guest.birthYear || '';
        field('Vip').checked = !!guest.vip;
        for (const key of Object.keys(contactFields)) contactInput(key).value = guest[key] || '';
        updateDates();
    }

    function openGuestForm(guest, checkingIn = false) {
        if (isMewsManaged(guest)) return showToast('Misafir Mews üzerinden düzenlenmelidir.', true);
        if (saving) return;
        editing = guest || null;
        returnFocus = document.activeElement;
        form.reset();
        field('Title').textContent = editing ? 'Misafiri düzenle' : 'Misafir ekle';
        field('Save').textContent = editing ? 'Kaydet' : 'Misafiri ekle';
        field('Error').textContent = '';
        field('More').open = false;
        field('NotesField').hidden = !!editing;
        field('Status').value = guest?.status || 'in_house';
        field('Status').disabled = guest?.status === 'checked_out';
        field('BirthDate').max = today();
        fillProfile(guest || {});
        if (!guest && filterStatus === 'arrival') field('Status').value = 'pre_arrival';
        if (checkingIn) {
            field('Title').textContent = 'Misafir girişi';
            field('Save').textContent = 'Giriş yap';
            field('Status').disabled = true;
            field('Status').value = 'in_house';
            if (guest.status === 'checked_out') {
                field('Room').value = '';
                field('CheckOut').value = '';
            }
            if (!field('CheckIn').value || guest.status === 'checked_out') field('CheckIn').value = today();
        }
        updateDates();
        modal.style.display = 'flex';
        form.querySelector('.modal-body').scrollTop = 0;
        field('Name').focus();
    }

    const openAddGuest = () => openGuestForm(null);
    window.openRoomChangeModal = id => {
        const guest = guestDirectory.find(item => item.id === id);
        if (guest) openGuestForm(guest);
    };
    function closeGuestForm() {
        if (saving) return;
        modal.style.display = 'none';
        editing = null;
        returnFocus?.focus();
    }
    document.getElementById('addGuestBtn').onclick = openAddGuest;
    field('Cancel').onclick = closeGuestForm;
    field('Close').onclick = closeGuestForm;
    modal.addEventListener('click', event => { if (event.target === modal) closeGuestForm(); });
    modal.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.defaultPrevented) closeGuestForm();
        if (event.key !== 'Tab') return;
        const controls = [...form.querySelectorAll('input, select, textarea, summary, button')]
            .filter(el => !el.disabled && el.getClientRects().length);
        const first = controls[0], last = controls[controls.length - 1];
        if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
        if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
    });

    if (window.PMS) {
        PMS.attach({
            nameInput: field('Name'), roomInput: field('Room'),
            enabled: () => !editing,
            onPick: guest => {
                if (editing) return;
                field('CheckIn').value = dateValue(guest.checkIn) || field('CheckIn').value;
                field('CheckOut').value = dateValue(guest.checkOut) || field('CheckOut').value;
                if (guest.birthDate || guest.birthYear) {
                    field('BirthDate').value = dateValue(guest.birthDate);
                    field('BirthYear').value = guest.birthYear || '';
                }
                if (guest.vip != null) field('Vip').checked = !!guest.vip;
                for (const key of Object.keys(contactFields)) {
                    if (guest[key]) contactInput(key).value = guest[key];
                }
                updateDates();
            }
        });
    }

    async function saveProfile(data) {
        const guestRef = editing ? db.collection('guestDirectory').doc(editing.id) : db.collection('guestDirectory').doc();
        const ops = [];
        if (data.status !== 'checked_out') {
            const stayId = editing?.status === 'checked_out' ? null : editing?.activeStayId;
            const stayRef = stayId ? db.collection('stays').doc(stayId) : db.collection('stays').doc();
            data.activeStayId = stayRef.id;
            const stay = {
                tenantId: TENANT_ID, guestId: guestRef.id, guestName: data.name,
                room: data.room, status: data.status, checkIn: data.checkIn, checkOut: data.checkOut
            };
            if (!stayId) stay.createdAt = firebase.firestore.FieldValue.serverTimestamp();
            ops.push(batch => batch.set(stayRef, stay, { merge: true }));
        }
        if (editing) {
            ops.push(batch => batch.update(guestRef, data));
            const renamed = data.name !== editing.name;
            const moved = data.room !== editing.room || data.status !== editing.status;
            if (renamed || moved) {
                await ensureGuestActivity();
                for (const [collection, records] of [['guestLogs', guestLogs], ['reservations', reservations]]) {
                    for (const record of records) {
                        if (!CrmRooms.belongsTo(record, editing, guestDirectory)) continue;
                        const changes = {};
                        if (renamed) changes.guestName = data.name;
                        if (moved && editing.status !== 'checked_out' && (!record.stayId || record.stayId === data.activeStayId)) {
                            changes.room = data.status === 'pre_arrival' ? 'Pre-Arrival' : data.room;
                        }
                        if (Object.keys(changes).length) ops.push(batch => batch.update(db.collection(collection).doc(record.id), changes));
                    }
                }
            }
        } else {
            data.notes = field('Notes').value.trim();
            ops.push(batch => batch.set(guestRef, data));
        }
        // A profile left open on a second desk must not reopen an ended stay.
        await db.runTransaction(async tx => {
            if (editing) {
                const current = (await tx.get(guestRef)).data();
                if (!current || current.activeStayId !== editing.activeStayId ||
                    current.status !== editing.status || current.room !== editing.room ||
                    current.lastUpdated !== editing.lastUpdated) {
                    throw new Error('PROFILE_CHANGED');
                }
            }
            ops.slice(0, 450).forEach(apply => apply(tx));
        });
        for (let i = 450; i < ops.length; i += 450) {
            const batch = db.batch();
            ops.slice(i, i + 450).forEach(apply => apply(batch));
            await batch.commit();
        }
        return guestRef.id;
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (isMewsManaged(editing)) return showToast('Misafir Mews üzerinden düzenlenmelidir.', true);
        if (saving) return;
        updateDates(form);
        if (!form.reportValidity()) return;
        const name = field('Name').value.trim();
        const entered = field('Room').value.trim();
        if (entered.includes('/') || CrmRooms.key(entered) === 'PRE-ARRIVAL') {
            field('Error').textContent = 'Geçerli bir oda numarası veya adı girin.';
            return;
        }
        const room = rooms.find(item => item.id === CrmRooms.key(entered))?.name || entered;
        const status = field('Status').value;
        if (!name || (status === 'in_house' && !room)) {
            field('Error').textContent = !name ? 'Misafir adını girin.' : 'Oda numarasını girin.';
            field(!name ? 'Name' : 'Room').focus();
            return;
        }
        const data = {
            tenantId: TENANT_ID, name, nameKey: name.toLocaleLowerCase('tr-TR'), room, status,
            checkIn: field('CheckIn').value, checkOut: field('CheckOut').value,
            birthDate: field('BirthDate').value, birthYear: Number(field('BirthYear').value) || null,
            vip: field('Vip').checked, lastUpdated: new Date().toISOString()
        };
        for (const key of Object.keys(contactFields)) data[key] = contactInput(key).value.trim();
        // Keep older imported date formats when the operator edits unrelated fields.
        for (const key of ['checkIn', 'checkOut', 'birthDate']) {
            if (editing?.[key] && !dateValue(editing[key]) && !data[key]) data[key] = editing[key];
        }
        const duplicate = guestDirectory.some(g => g.id !== editing?.id && g.status !== 'checked_out' &&
            (g.name || '').toLocaleLowerCase('tr-TR') === data.nameKey);
        if (duplicate && name !== editing?.name && !confirm('Bu isimle aktif bir misafir var. Devam edilsin mi?')) return;
        saving = true;
        const btn = field('Save');
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Kaydediliyor…';
        field('Error').textContent = '';
        form.querySelector('.modal-body').inert = true;
        try {
            const savedId = await saveProfile(data);
            const message = editing ? 'Misafir güncellendi.' : 'Misafir eklendi.';
            saving = false;
            form.querySelector('.modal-body').inert = false;
            closeGuestForm();
            activityLoaded = false;
            document.getElementById('guestSearch').value = '';
            filterStatus = statusKey(data);
            byId('roomFilter').value = 'occupied';
            currentGuestId = null;
            showToast(message);
            await loadDirectory();
            if (!byId('roomBoard').hidden) boardScroll = 0;
            viewGuestDetail(savedId);
        } catch (error) {
            console.error('Guest save failed', error);
            field('Error').textContent = error.message === 'PROFILE_CHANGED'
                ? 'Bu misafirin kaydı değişti. Güncel profili yeniden açın.'
                : 'Kayıt tamamlanamadı. Lütfen tekrar deneyin.';
        } finally {
            saving = false;
            form.querySelector('.modal-body').inert = false;
            btn.disabled = false;
            btn.textContent = label;
        }
    });

    document.querySelectorAll('.filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            byId('guestSearch').value = '';
            filterStatus = btn.dataset.filter;
            renderGuestList();
        });
    });

    const showToast = (msg, isError = false) => {
        const t = document.getElementById('toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.add('show');
        t.style.background = isError ? '#ef4444' : '#1a1a1a';
        setTimeout(() => t.classList.remove('show'), 3000);
    };



    // ── SMART DATE EXPANSION ──
});
