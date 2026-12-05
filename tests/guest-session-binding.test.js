/* Misafir QR oturumu — yerel "doğrulandı" bayrağının anonim UID'ye bağlanması.
 *
 * BİLDİRİLEN HATA: web'de oluşturulabilen QR talebi mobilde
 * "Gönderilemedi. Tekrar deneyin." ile başarısız oluyordu.
 *
 * KÖK NEDEN: doğrulamanın SUNUCUDAKİ kanıtı `verifiedGuestSessions/{uid}`
 * dokümanıdır (functions/index.js:verifyGuestIdentity) — anonim oturumun
 * UID'sine bağlıdır. İstemcideki bayrak ise SADECE bir son-kullanma zamanıydı,
 * UID ile hiç ilişkilendirilmemişti. Anonim UID döndüğünde (iOS Safari/ITP
 * depolama tahliyesi, QR'ın uygulama-içi tarayıcıda açılması, oturumun
 * düşmesi) istemci hâlâ "doğrulandım" sanıyor; firestore.rules ise hem
 * `sessionUid == request.auth.uid` hem `verifiedSessionRoom()` koşullarını
 * düşürüp yazımı reddediyor. Misafir, tekrar denemenin asla çalışmadığı bir
 * döngüde kilitleniyordu.
 *
 * Kural KAYNAKTAN okunup değerlendirilir (kopyası değil). */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'modules', 'guest-order.js'), 'utf8');
const start = src.indexOf('    function currentUid() {');
const endMarker = 'function clearVerified()';
const end = src.indexOf('\n', src.indexOf(endMarker)) + 1;
assert.ok(start > -1 && end > start, 'guest-order.js doğrulama bloğu bulunamadı');
const block = src.slice(start, end);

const KEY='go2_verify_otel_101';
function mk({uid='uid-A',room='101',store={},ready=true,stay={u:'uid-A',e:Date.now()+60000},demo=false}={}){
 const localStorage={getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v);},removeItem:k=>delete store[k]};
 const api=new Function('DEMO','auth','sessionUid','ROOM','VERIFY_KEY','localStorage','stayReady','activeStay',block+
 '\nreturn {isVerified,setVerified,clearVerified,currentUid};')(demo,{currentUser:uid?{uid}:null},'',room,KEY,localStorage,ready,stay);
 return {api,store};
}
test('server-verified stay belongs to current UID',()=>assert.ok(mk().api.isVerified()));
test('different UID cannot reuse verified stay',()=>assert.ok(!mk({uid:'uid-B'}).api.isVerified()));
test('expired stay is rejected',()=>assert.ok(!mk({stay:{u:'uid-A',e:Date.now()-1}}).api.isVerified()));
test('unready or missing server stay is rejected',()=>{
 assert.ok(!mk({ready:false}).api.isVerified());
 assert.ok(!mk({stay:null}).api.isVerified());
});
test('legacy local storage cannot authorize live request',()=>{
 const store={[KEY]:String(Date.now()+3600000)};
 assert.ok(!mk({store,ready:false}).api.isVerified());
});
test('clearVerified removes local flag',()=>{
 const {api,store}=mk({demo:true});api.setVerified();api.clearVerified();assert.equal(store[KEY],undefined);
});
test('unknown live UID cannot authorize stay',()=>assert.ok(!mk({uid:null}).api.isVerified()));
test('demo local verification remains isolated',()=>{
 const {api,store}=mk({demo:true});api.setVerified();assert.equal(JSON.parse(store[KEY]).u,'');assert.ok(api.isVerified());
 assert.ok(!mk({demo:true,room:'',store}).api.isVerified());
});
