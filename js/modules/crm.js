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
    let isAdminUser = loggedRole === 'admin' || loggedUsername.toLowerCase() === 'admin';
    if (userNameDisplay) userNameDisplay.textContent = loggedUsername;

    auth.onAuthStateChanged(async (user) => {
        if (!user) { window.location.href = 'login'; return; }
        // Confirm admin from Firestore (source of truth) and reveal the Admin link.
        try {
            const doc = await db.collection('systemUsers').doc(user.uid).get();
            if (doc.exists) {
                const data = doc.data();
                if (data.role) localStorage.setItem('hotelRole', data.role);
                const role = (data.role || '').toLowerCase();
                const uname = (data.username || '').toLowerCase();
                if (role === 'admin' || uname === 'admin') isAdminUser = true;
            }
        } catch (e) { console.error('Auth check failed', e); }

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
    let filterStatus = 'arrival';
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
    const loadDirectory = async () => {
        try {
            const dirSnap = await db.collection('guestDirectory').where('tenantId', '==', TENANT_ID).get();
            guestDirectory = dirSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            // Auto Check-Out past guests
            const today = new Date().toISOString().split('T')[0];
            const batch = db.batch();
            let needsCommit = false;
            const staysToClose = [];

            guestDirectory.forEach(g => {
                if (g.status === 'in_house' && g.checkOut && g.checkOut < today) {
                    batch.update(db.collection('guestDirectory').doc(g.id), { status: 'checked_out' });
                    g.status = 'checked_out'; // Update local state immediately
                    if (g.activeStayId) staysToClose.push({ id: g.id, activeStayId: g.activeStayId });
                    needsCommit = true;
                }
            });

            if (needsCommit) {
                await batch.commit();
                // Konaklamayı da kapat (stays tarafı — kimlik migrasyonu).
                for (const g of staysToClose) { await GuestDirectory.closeStay(g, 'auto-checkout'); }
                console.log("Auto-checkout executed for past guests.");
            }

            renderGuestList();
            if (currentGuestId) viewGuestDetail(currentGuestId);
        } catch (e) {
            console.error("Data load failed", e);
            showToast('Veriler yüklenemedi.', true);
        }
    };
    // Geriye dönük uyum: eski çağrı adı rehberi yükler.
    const loadAllData = loadDirectory;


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

    const renderGuestList = () => {
        const listEl = document.getElementById('guestList');
        const search = document.getElementById('guestSearch').value.toLowerCase();
        
        const searching = search.trim() !== '';
        let filtered = guestDirectory.filter(g => {
            const matchesSearch = [g.name, g.room, g.phone, g.email].some(value => String(value || '').toLowerCase().includes(search));

            // Global search: while typing, match across ALL statuses (bekleyen /
            // konaklayan / çıkış yapmış) regardless of the active filter tab.
            if (searching) return matchesSearch;

            let matchesStatus = false;
            if (filterStatus === 'arrival') {
                matchesStatus = g.status === 'pre_arrival';
            } else {
                matchesStatus = g.status === filterStatus;
            }
            return matchesSearch && matchesStatus;
        });

        // Sort by lastUpdated or status
        filtered.sort((a,b) => (b.lastUpdated || '').localeCompare(a.lastUpdated || ''));

        // Boş liste: eskiden sol sütun bembeyaz kalıyordu — filtrede/aramada
        // kimse yoksa bunu açıkça söyle.
        if (!filtered.length) {
            const emptyTxt = searching ? '“' + search.trim() + '” ile eşleşen misafir yok.'
                : ({ arrival: 'Bekleyen (ön geliş) misafir yok.', in_house: 'Şu an konaklayan misafir yok.', checked_out: 'Çıkış yapmış misafir yok.' })[filterStatus] || 'Misafir yok.';
            listEl.innerHTML = '<div class="crm-list-empty">' + crmIc('users') + '<span>' + esc(emptyTxt) + '</span></div>';
            return;
        }
        listEl.innerHTML = filtered.map(g => {
            const missingDates = (g.status === 'in_house' || g.status === 'pre_arrival') && (!g.checkIn || !g.checkOut);
            const dateAlert = missingDates ? `<span style="font-size:9px; background:#ef4444; color:white; padding:2px 6px; border-radius:4px; margin-left:8px; font-weight:bold;">Tarih Eksik</span>` : '';
            // Doğum yılı olmayan bir konaklayan misafir QR self-servis sayfasında
            // kendi kimliğiyle doğrulanamaz (bkz. verifyGuestIdentity) — resepsiyonu
            // hızlıca tamamlamaya yönlendiren aynı stildeki uyarı rozeti.
            const missingBirthYear = g.status === 'in_house' && !g.birthYear;
            const birthYearAlert = missingBirthYear ? `<span style="font-size:9px; background:#f59e0b; color:white; padding:2px 6px; border-radius:4px; margin-left:8px; font-weight:bold;">Doğum Yılı Eksik</span>` : '';
            return `
            <div class="guest-card ${currentGuestId === g.id ? 'active' : ''} ${missingDates ? 'missing-dates' : ''}" onclick="viewGuestDetail('${g.id}')">
                <div class="guest-card-header">
                    <span class="guest-card-name">${esc(g.name)}${dateAlert}${birthYearAlert}</span>
                    <span class="guest-card-status ${g.status === 'in_house' ? 'status-in-house' : (g.status === 'pre_arrival' ? 'status-arrival' : 'status-checked-out')}">
                        ${g.status === 'in_house' ? 'Konaklayan' : (g.status === 'pre_arrival' ? 'Bekleyen' : 'Çıkış yaptı')}
                    </span>
                </div>
                <div class="guest-card-room">Oda: ${esc(g.room || '—')}</div>
            </div>
        `}).join('');
    };

    window.viewGuestDetail = async (guestId) => {
        currentGuestId = guestId;
        const guest = guestDirectory.find(g => g.id === guestId);
        if (!guest) return;

        await ensureGuestActivity(); // detay zaman çizelgesi/etiketleri için aktiviteyi yükle

        // Render Active Card
        const cards = document.querySelectorAll('.guest-card');
        cards.forEach(c => c.classList.remove('active'));
        const activeCard = Array.from(cards).find(c => c.querySelector('.guest-card-name')?.textContent === guest.name);
        if (activeCard) activeCard.classList.add('active');

        const detailEl = document.getElementById('guestDetail');
        
        const guestNameLower = (guest.name || '').toLocaleLowerCase('tr-TR');
        const gLogs = guestLogs.filter(l => (l.guestName || '').toLocaleLowerCase('tr-TR') === guestNameLower);
        const gRes = reservations.filter(r => (r.guestName || '').toLocaleLowerCase('tr-TR') === guestNameLower);
        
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
                    ${(!guest.birthYear && guest.status === 'in_house') ? `<div class="profile-warn">${crmIc('alert')} Doğum yılı eksik — misafir QR ekranında kimliğini doğrulayamaz.</div>` : ''}
                </div>
                <!-- Buton hiyerarşisi: tek birincil eylem (Giriş/Çıkış), diğerleri
                     nötr; Sil yıkıcı ama sessiz. Eskiden turuncu/gri/mor/kırmızı
                     dört renkli buton yan yanaydı. -->
                <div class="profile-actions">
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
    };

    window.setTimelineFilter = (filter) => {
        timelineFilter = filter;
        if (currentGuestId) viewGuestDetail(currentGuestId);
    };

    let notesTimeout;
    window.updateGuestNotes = (guestId, val) => {
        clearTimeout(notesTimeout);
        notesTimeout = setTimeout(async () => {
            try {
                await db.collection('guestDirectory').doc(guestId).update({ notes: val });
                const guest = guestDirectory.find(g => g.id === guestId);
                if (guest) guest.notes = val;
            } catch (e) { console.error("Notes save failed", e); }
        }, 1000);
    };

    window.toggleStatus = async (guestId, newStatus) => {
        try {
            await db.collection('guestDirectory').doc(guestId).update({
                status: newStatus,
                lastUpdated: new Date().toISOString()
            });
            // Konaklama (stays) tarafını tutarlı tut: checkout aktif
            // konaklamayı kapatır; in_house'a dönüş yeni bir konaklama açar
            // (önceki tarihçede kalır) — kimlik migrasyonu.
            const guest = guestDirectory.find(g => g.id === guestId);
            if (guest) {
                if (newStatus === 'checked_out') {
                    await GuestDirectory.closeStay(guest, loggedUsername);
                } else if (newStatus === 'in_house') {
                    await GuestDirectory.syncGuestStatus(guest.name, { guestId: guest.id, room: guest.room, status: 'in_house' });
                }
            }
            showToast(newStatus === 'checked_out' ? 'Çıkış yapıldı.' : (newStatus === 'in_house' ? 'Giriş yapıldı.' : 'Misafir durumu güncellendi.'));
            loadAllData();
        } catch (e) { showToast('Güncellenemedi.', true); }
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
        const guestName = guest ? guest.name : guestId;

        if (!confirm(`${guestName} profili kalıcı olarak silinsin mi?\n\nMisafir listeden kaldırılır; geçmiş talep kayıtları korunur.`)) {
            return;
        }

        try {
            await db.collection('guestDirectory').doc(guestId).delete();
            showToast(`${guestName} silindi.`);
            currentGuestId = null;
            document.getElementById('guestDetail').innerHTML = `
                <div class="empty-state" style="display:flex;">
                    <p>Select a guest to view details</p>
                </div>
            `;
            loadAllData();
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
            .filter(g => g.id !== mergePrimaryId)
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

        if (!confirm(`"${secondary.name}" profili "${primary.name}" ile birleştirilsin mi?\n\n"${secondary.name}" adına kayıtlı tüm rezervasyon, talep ve notlar "${primary.name}" profiline taşınır ve mükerrer profil silinir. Bu işlem geri alınamaz.`)) {
            return;
        }

        const btn = document.querySelector('#mergeModal button:last-child');
        const originalText = btn.textContent;
        btn.textContent = 'Merging...';
        btn.disabled = true;

        try {
            await ensureGuestActivity(); // birleştirilecek kayıtları okumak için aktivite gerekir
            const secName = secondary.name.toLowerCase();

            // Reassign the duplicate's reservations + logs to the primary name.
            // Uzun süredir konaklayan/çok talepli bir misafirde bu ikisinin
            // toplamı 500 işlemlik batch limitini aşabilir — tek batch bu
            // durumda TÜMÜYLE reddedilirdi (merge "başarılı" görünüp hiçbir
            // kayıt taşınmazdı). 450'lik parçalara bölünerek sırayla commit edilir.
            const ops = [];
            // Hem legacy isim eşleşmesi hem guestId eşleşmesi taşınır — kimlik
            // migrasyonu sonrası kayıtlar isimle değil guestId ile bağlı.
            reservations
                .filter(r => (r.guestName && r.guestName.toLowerCase() === secName) || r.guestId === secondary.id)
                .forEach(r => ops.push(b => b.update(db.collection('reservations').doc(r.id), { guestName: primary.name, guestId: primary.id })));
            guestLogs
                .filter(l => (l.guestName && l.guestName.toLowerCase() === secName) || l.guestId === secondary.id)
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
            currentGuestId = primary.id;
            activityLoaded = false; // isimler değişti → aktiviteyi tazele
            await loadDirectory();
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

    function addDays(iso, nights) {
        const date = new Date(iso + 'T00:00:00Z');
        date.setUTCDate(date.getUTCDate() + nights);
        return date.toISOString().slice(0, 10);
    }

    function updateDates() {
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

    form.addEventListener('input', () => {
        field('Error').textContent = '';
        updateDates();
    });
    form.addEventListener('invalid', event => {
        if (field('More').contains(event.target)) field('More').open = true;
    }, true);
    form.querySelectorAll('input[type=date]').forEach(input => {
        input.addEventListener('click', () => {
            try { input.showPicker?.(); } catch (_) { /* Native calendar control remains available. */ }
        });
    });
    field('Today').onclick = () => { field('CheckIn').value = today(); updateDates(); };
    form.querySelectorAll('[data-nights]').forEach(button => {
        button.onclick = () => {
            if (!field('CheckIn').value) field('CheckIn').value = today();
            field('CheckOut').value = addDays(field('CheckIn').value, Number(button.dataset.nights));
            updateDates();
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

    function openGuestForm(guest) {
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
        field('YearRequired').hidden = !!editing;
        field('BirthYear').required = !editing;
        fillProfile(guest || {});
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
            const stayId = editing?.activeStayId;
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
                        const sameGuest = record.guestId ? record.guestId === editing.id
                            : (record.guestName || '').toLocaleLowerCase('tr-TR') === editing.name.toLocaleLowerCase('tr-TR');
                        if (!sameGuest) continue;
                        const changes = {};
                        if (renamed) changes.guestName = data.name;
                        if (moved && (!record.stayId || record.stayId === data.activeStayId)) {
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
        for (let i = 0; i < ops.length; i += 450) {
            const batch = db.batch();
            ops.slice(i, i + 450).forEach(apply => apply(batch));
            await batch.commit();
        }
        return guestRef.id;
    }

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (saving) return;
        updateDates();
        if (!form.reportValidity()) return;
        const name = field('Name').value.trim();
        const room = field('Room').value.trim();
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
            if (status === 'in_house' && (room !== editing?.room || editing?.status !== status)) {
                const snap = await db.collection('guestDirectory').where('tenantId', '==', TENANT_ID)
                    .where('status', '==', 'in_house').get();
                const occupant = snap.docs.find(doc => doc.id !== editing?.id &&
                    String(doc.data().room || '').trim().toLowerCase() === room.toLowerCase());
                if (occupant && !confirm('Oda ' + room + ' şu anda ' + occupant.data().name + ' adına kayıtlı. Devam edilsin mi?')) return;
            }
            currentGuestId = await saveProfile(data);
            const message = editing ? 'Misafir güncellendi.' : 'Misafir eklendi.';
            saving = false;
            form.querySelector('.modal-body').inert = false;
            closeGuestForm();
            activityLoaded = false;
            document.getElementById('guestSearch').value = '';
            const filter = status === 'pre_arrival' ? 'arrival' : status;
            document.querySelector('.filter-btn[data-filter="' + filter + '"]')?.click();
            showToast(message);
            await loadAllData();
        } catch (error) {
            console.error('Guest save failed', error);
            field('Error').textContent = 'Kayıt tamamlanamadı. Lütfen tekrar deneyin.';
        } finally {
            saving = false;
            form.querySelector('.modal-body').inert = false;
            btn.disabled = false;
            btn.textContent = label;
        }
    });

    document.querySelectorAll('.filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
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

    loadAllData();

    // ── SMART DATE EXPANSION ──
});
