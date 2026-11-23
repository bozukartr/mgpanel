import {roomTypes,today,shift,nights,taken,free,seed} from './model.mjs';
const $=id=>document.getElementById(id);
const tr=(d,opts)=>new Intl.DateTimeFormat('tr-TR',{timeZone:'UTC',...opts}).format(new Date(d+'T12:00:00Z'));
const date=d=>tr(d,{day:'numeric',month:'short'});
const money=n=>new Intl.NumberFormat('tr-TR',{style:'currency',currency:'TRY',maximumFractionDigits:0}).format(n);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const paths={hotel:'<path d="M3 21h18M5 21V6l9-3v18m0-13 5 2v11M8 8h2m-2 4h2m-2 4h2"/>',grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',book:'<rect x="5" y="4" width="15" height="17" rx="2"/><path d="M8 2v4m7-4v4M9 11h7m-7 4h5"/>',calendar:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/>',plus:'<path d="M12 5v14m-7-7h14"/>',bed:'<path d="M3 18v-9m18 9v-7H3m0 5h18M5 11V6h14v5M7 8h3m4 0h3"/>',login:'<path d="M13 4h7v16h-7M3 12h12m-5-5 5 5-5 5"/>',logout:'<path d="M11 4H4v16h7m-2-8h12m-5-5 5 5-5 5"/>',chart:'<path d="M4 20h16M7 16v-5m5 5V4m5 12V8"/>',menu:'<path d="M3 6h18M3 12h18M3 18h18"/>',prev:'<path d="m14 6-6 6 6 6"/>',next:'<path d="m10 6 6 6-6 6"/>'};
const icon=k=>'<svg aria-hidden="true" class="icon" viewBox="0 0 24 24">'+paths[k]+'</svg>';
document.querySelectorAll('[data-icon]').forEach(el=>el.innerHTML=icon(el.dataset.icon));
const production=['hotizy.com','panel-d25c9.web.app','panel-d25c9.firebaseapp.com'].includes(location.hostname);
const slug=location.pathname.match(/^\/([a-z0-9-]{2,24})-pms\/?$/)?.[1];
const demo=!production && !location.hostname.endsWith('.hotizy.com');
const demoAccess=demo ? await import('./demo-access.js') : null;
if(demo){
 const group=document.createElement('div');group.className='demo-admin';
 group.innerHTML='<div class="navlabel">DEMO YÖNETİMİ</div><nav><button data-view="access">'+icon('hotel')+'PMS erişimi</button></nav>';
 document.querySelector('#nav').after(group);
}
const key='hotizy-pms-demo-v1';
let bookings=[],types=roomTypes,hotel='Lale Hotel & Spa',view='home',week=today(),accessCall,query='',busy=false;
const titles={home:'Ön büro',bookings:'Rezervasyonlar',calendar:'Müsaitlik takvimi',access:'PMS erişimi'};
const $content=$('content');
const room=id=>types.find(r=>r.id===id)?.label || id;
const sum=()=>types.reduce((n,r)=>n+r.capacity,0);
const occupancy=d=>sum()?Math.round(100*taken(bookings,d)/sum()):0;
const newButton=()=>'<button class="action" data-book>'+icon('plus')+'Yeni rezervasyon</button>';
function toast(msg){$('toast').textContent=msg;$('toast').classList.add('show');clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('toast').classList.remove('show'),3500);}
function state(b,d=today()){return b.start===d?['Bugün geliş','green']:b.end===d?['Bugün ayrılış','gold']:b.start>d?['Onaylı','']:b.end<d?['Geçmiş','']:['Konaklama','green'];}
function table(rows){return '<div class="tablewrap"><table><thead><tr><th>Misafir</th><th>Oda tipi</th><th>Giriş</th><th>Çıkış</th><th>Durum</th></tr></thead><tbody>'+rows.map(b=>{const [label,cls]=state(b);return '<tr><td><div class="cell-name"><span class="initial">'+esc(b.name.split(/\s+/).slice(0,2).map(s=>s[0]).join(''))+'</span><b>'+esc(b.name)+'</b></div></td><td>'+esc(room(b.type))+'</td><td>'+date(b.start)+'</td><td>'+date(b.end)+'</td><td><span class="chip '+cls+'">'+label+'</span></td></tr>';}).join('')+'</tbody></table></div>'+(rows.length?'':'<p class="empty">Bu görünümde rezervasyon yok.</p>');}
function chart(d){return Array.from({length:7},(_,i)=>{const day=shift(d,i),p=occupancy(day);return '<div class="barcol"><b>%'+p+'</b><div class="bar" style="height:'+Math.min(100,p)*.76+'px"></div><small>'+tr(day,{weekday:'short'})+'</small></div>';}).join('');}
function home(){
 const d=today(),arrivals=bookings.filter(b=>b.start===d),departures=bookings.filter(b=>b.end===d),used=taken(bookings,d);
 const stats=[['Doluluk','%'+occupancy(d),used+' / '+sum()+' oda','chart','lilac'],['Bugünkü gelişler',arrivals.length,'Beklenen rezervasyon','login','mint'],['Bugünkü ayrılışlar',departures.length,'Planlanan çıkış','logout','peach'],['Müsait oda',Math.max(0,sum()-used),'Bu gece satılabilir','bed','blue']];
 return '<section class="hero"><div class="hero-copy"><div class="eyebrow">'+esc(hotel.toLocaleUpperCase('tr-TR'))+'</div><h1>Ön büro</h1><p>'+tr(d,{day:'numeric',month:'long',year:'numeric',weekday:'long'})+'</p></div><img src="/pms/hotel.svg" alt=""></section><div class="section-title"><h2>Günün özeti</h2>'+newButton()+'</div><div class="stats">'+stats.map(([a,b,c,k,color])=>'<div class="metric"><div class="metric-top">'+a+'<i class="ico '+color+'">'+icon(k)+'</i></div><strong>'+b+'</strong><small>'+c+'</small></div>').join('')+'</div><div class="split"><section class="card"><div class="cardhead"><h2>Doluluk görünümü</h2><span class="key">Doluluk</span></div><p class="subtitle">'+date(d)+' – '+date(shift(d,6))+'</p><div class="chart">'+chart(d)+'</div></section><section class="card"><h2>Oda müsaitliği</h2><p class="subtitle">Bu gece satışa açık odalar</p>'+types.map((r,i)=>{let f=free(bookings,r,d,shift(d,1));return '<div class="stockrow"><span>'+esc(r.label)+'</span><b>'+f+' / '+r.capacity+'</b></div><div class="track c'+i+'"><div style="width:'+(r.capacity?f/r.capacity*100:0)+'%"></div></div>';}).join('')+'</section></div><section class="card tablecard"><div class="cardhead tablehead"><div><h2>Bugünkü hareketler</h2><p class="subtitle">Giriş ve çıkış yapması beklenen misafirler</p></div><button class="letter" data-view="bookings">Tüm rezervasyonlar</button></div>'+table([...arrivals,...departures])+'</section>';
}
function calendar(){
 const days=Array.from({length:7},(_,i)=>shift(week,i));
 return '<div class="pagehead"><div><h1>Müsaitlik takvimi</h1><p>Oda tipine göre gecelik satılabilir envanter</p></div>'+newButton()+'</div><section class="card"><div class="cardhead"><h2>'+date(week)+' – '+date(days[6])+'</h2></div><div class="period"><button data-shift="-7" aria-label="Önceki hafta">'+icon('prev')+'</button><button data-week>Bugün</button><button data-shift="7" aria-label="Sonraki hafta">'+icon('next')+'</button></div><div class="tablewrap"><table class="calendar"><thead><tr><th>Oda tipi / gece</th>'+days.map(d=>'<th>'+tr(d,{weekday:'short',day:'numeric',month:'short'})+'</th>').join('')+'</tr></thead><tbody>'+types.map(r=>'<tr><td><b>'+esc(r.label)+'</b><div class="subtitle">'+money(r.rate)+'</div></td>'+days.map(d=>{const f=free(bookings,r,d,shift(d,1));return '<td><button '+(!f||d<today()?'disabled':'')+' data-start="'+d+'" data-type="'+esc(r.id)+'" aria-label="'+esc(r.label)+' '+date(d)+' '+f+' müsait oda">'+f+'</button></td>';}).join('')+'</tr>').join('')+'</tbody></table></div></section>';
}
function filtered(){let q=query.toLocaleLowerCase('tr-TR');return table(bookings.filter(b=>(b.name+' '+room(b.type)).toLocaleLowerCase('tr-TR').includes(q)).sort((a,b)=>a.start.localeCompare(b.start)||a.name.localeCompare(b.name,'tr')));}
function draw(){
 $('crumb').textContent=titles[view];$('topdate').textContent=tr(today(),{day:'numeric',month:'long',year:'numeric'});
 document.querySelectorAll('.sidebar nav button').forEach(b=>b.classList.toggle('active',b.dataset.view===view));
 if(demo && view==='access'){demoAccess.demoPanel($content,()=>{toast('Demo erişim ayarları kaydedildi.');draw();});return;}
 if(demo && !demoAccess.hasDemoAccess()){$content.innerHTML='<section class="card"><h2>PMS erişimi kapalı</h2><p class="subtitle">Demo yönetimindeki PMS erişimi bölümünden otel ve personel izinlerini açabilirsiniz.</p></section>';return;}
 $content.innerHTML=view==='home'?home():view==='calendar'?calendar():'<div class="pagehead"><div><h1>Rezervasyonlar</h1><p>Otelin konaklama rezervasyonları</p></div>'+newButton()+'</div><section class="card"><h2>Rezervasyon listesi</h2><input id="search" class="search" aria-label="Rezervasyon ara" placeholder="Misafir veya oda tipi ara" value="'+esc(query)+'"><div id="list">'+filtered()+'</div></section>';
 if($('search')) $('search').oninput=e=>{query=e.target.value;$('list').innerHTML=filtered();};
}
function localData(){const stored=localStorage.getItem(key); if(stored)return JSON.parse(stored);const list=seed(today());localStorage.setItem(key,JSON.stringify(list));return list;}
function showDesk(){document.querySelectorAll('.hotelname').forEach(e=>e.textContent=hotel);$('gate').hidden=true;$('desk').hidden=false;draw();}
function openBook(start=today(),type=''){
 if(!types.length){toast('Satışa açık oda tipi tanımlanmalı.');return;}
 $('dialogBody').innerHTML='<h2>Yeni rezervasyon</h2><p class="subtitle">'+esc(hotel)+'</p><form id="bookForm" class="formgrid"><div class="pair"><label>Giriş tarihi<input type="date" id="start" min="'+today()+'" required value="'+start+'"></label><label>Çıkış tarihi<input type="date" id="end" required value="'+shift(start,1)+'"></label></div><label>Oda tipi<select id="roomType">'+types.map(r=>'<option value="'+esc(r.id)+'" '+(r.id===type?'selected':'')+'>'+esc(r.label)+'</option>').join('')+'</select></label><div id="quote" class="quote" aria-live="polite"></div><label>Misafir adı ve soyadı<input maxlength="80" autocomplete="off" id="guest" required></label><p id="bookError" class="error" role="alert"></p><button class="action" id="confirm">Rezervasyonu onayla</button></form>';
 const id=crypto.randomUUID();
 function quote(){let a=$('start').value,b=$('end').value,r=types.find(x=>x.id===$('roomType').value);if(a){$('end').min=shift(a,1);$('end').max=shift(a,31);}const n=nights(a,b),f=free(bookings,r,a,b);$('confirm').disabled=busy||!f||a<today();$('quote').textContent=!f?'Seçilen tarihler için müsaitlik yok.':f+' oda müsait · '+money(r.rate)+' / gece · '+n+' gece · Toplam '+money(n*r.rate);}
 $('start').onchange=()=>{if($('start').value && $('end').value<=$('start').value)$('end').value=shift($('start').value,1);quote();};$('end').onchange=quote;$('roomType').onchange=quote;quote();
 $('bookForm').onsubmit=async e=>{e.preventDefault();if(busy)return;const name=$('guest').value.trim();if(!name)return $('bookError').textContent='Misafir adını girin.';busy=true;quote();
 const booking={id,name,rate:types.find(r=>r.id===$('roomType').value).rate,type:$('roomType').value,start:$('start').value,end:$('end').value};
 try{if(demo){const save=()=>{if(!demoAccess.hasDemoAccess())throw Error('PMS erişimi kapalı.');const list=localData(),r=types.find(x=>x.id===booking.type);if(!free(list,r,booking.start,booking.end))throw Error('Bu tarihler için oda kalmadı.');list.push({...booking,rate:r.rate,total:r.rate*nights(booking.start,booking.end)});localStorage.setItem(key,JSON.stringify(list));bookings=list;};if(navigator.locks)await navigator.locks.request(key,save);else save();}
 else{const {data}=await accessCall({tenantId:slug,action:'book',booking});if(!bookings.some(b=>b.id===id))bookings.push(data.booking);}
 $('modal').close();draw();toast('Rezervasyon kaydedildi.');}
 catch(err){if(err.code==='functions/permission-denied'){await firebase.auth().signOut();$('modal').close();}else {if(!demo && err.code==='functions/failed-precondition'){try{const {data}=await accessCall({tenantId:slug,action:'list'});bookings=data.bookings;types=data.types;draw();}catch{}}
 $('bookError').textContent=err.message || 'Kaydedilemedi.';}}
 finally{busy=false;if($('modal').open)quote();}};
 $('modal').showModal();
}
document.addEventListener('click',e=>{const b=e.target.closest('button');const side=document.querySelector('.sidebar');if(side.classList.contains('open')&&(!e.target.closest('.sidebar')&& !e.target.closest('#menu')||e.target.closest('.brand')))side.classList.remove('open');if(!b)return;if(b.dataset.view){view=b.dataset.view;side.classList.remove('open');draw();}else if(b.hasAttribute('data-book'))openBook();else if(b.dataset.start)openBook(b.dataset.start,b.dataset.type);else if(b.dataset.shift){week=shift(week,Number(b.dataset.shift));draw();}else if(b.hasAttribute('data-week')){week=today();draw();}else if(b.id==='menu')side.classList.toggle('open');});
$('modal').addEventListener('cancel',e=>{if(busy)e.preventDefault();});
$('modal').querySelector('.xform').onsubmit=e=>{if(busy)e.preventDefault();};
function gate(html){$('desk').hidden=true;$('gate').hidden=false;$('gate').className='card';$('gate').innerHTML='<div class="brand"><span class="brandmark"></span>hotizy <small>PMS</small></div>'+html;}
async function live(){
 if(!production||!slug)return gate('<h2>Otel adresi gerekli</h2><p>Superadmin panelindeki otele özel PMS bağlantısını açın.</p>');
 gate('<p>PMS girişi hazırlanıyor…</p>');
 const script=src=>new Promise((resolve,reject)=>{const el=document.createElement('script');el.onload=resolve;el.onerror=reject;el.src=src;document.head.append(el);});
 for(const name of ['app','auth','firestore','functions'])await script('https://www.gstatic.com/firebasejs/8.10.0/firebase-'+name+'.js');
 await script('/js/core/firebase-config.js');
 accessCall=firebase.app().functions('us-central1').httpsCallable('hotizyPmsDesk');
 firebase.auth().onAuthStateChanged(async user=>{if(!user){
 gate('<h2>Personel girişi</h2><p class="subtitle">'+esc(slug)+' · Hotizy PMS</p><form id="signin" class="formgrid"><label>Kullanıcı adı<input id="user" autocomplete="username" required></label><label>Parola<input type="password" id="pass" autocomplete="current-password" required></label><p id="err" class="error"></p><button class="action">Giriş yap</button></form>');
 $('signin').onsubmit=async e=>{e.preventDefault();try{await firebase.auth().signInWithEmailAndPassword(userEmail($('user').value.trim().toLowerCase(),slug),$('pass').value);}catch{$('err').textContent='Giriş yapılamadı. Kullanıcı adı ve parolayı kontrol edin.';}};return;}
 try{const {data}=await accessCall({tenantId:slug,action:'list'});if(firebase.auth().currentUser?.uid!==user.uid)return;bookings=data.bookings;types=data.types;hotel=data.hotel;$('hotelmeta').textContent=slug+'-pms';$('who').textContent=user.email?.split('@')[0]||'Personel';$('logout').hidden=false;$('logout').onclick=()=>firebase.auth().signOut();showDesk();}
 catch(err){gate('<h2>PMS açılamadı</h2><p>'+esc(err.message)+'</p><button class="action" id="relogin">Başka hesapla giriş yap</button>');$('relogin').onclick=()=>firebase.auth().signOut();}});
}
if(demo){bookings=localData();showDesk();window.addEventListener('storage',e=>{if(e.key==='hotizy-pms-demo-access-v1'){if($('modal').open)$('modal').close();draw();}if(e.key===key){bookings=localData();draw();}});}else live().catch(()=>gate('<h2>Bağlantı kurulamadı</h2><p>Sayfayı yenileyerek tekrar deneyin.</p>'));
