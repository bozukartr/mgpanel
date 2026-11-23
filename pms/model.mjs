export const roomTypes = [
  {id:'classic',label:'Klasik oda',capacity:8,rate:3200},
  {id:'deluxe',label:'Deluxe oda',capacity:5,rate:4600},
  {id:'suite',label:'Suit',capacity:3,rate:6800}
];
export const today = () => new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Istanbul',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
export const shift = (day,n) => new Date(Date.parse(day+'T00:00:00Z')+86400000*n).toISOString().slice(0,10);
export const nights = (a,b) => Math.round((Date.parse(b)-Date.parse(a))/86400000);
export function taken(list,day,type) {return list.filter(b => b.start <= day && b.end > day && (!type || b.type === type)).length;}
export function free(list,room,a,b) {
  const count=nights(a,b);
  if (!Number.isInteger(count)||count<1||count>31) return 0;
  return Math.max(0,room.capacity-Math.max(...Array.from({length:count},(_,i)=>taken(list,shift(a,i),room.id))));
}
export function seed(day) {
 const rows=[['Defne Aydın','classic',0,3],['Emir Aksoy','deluxe',0,2],['Ece Yalçın','suite',0,4],['Deniz Kaya','classic',-2,0],['Can Arslan','deluxe',-3,0],['İpek Acar','classic',-2,2],['Selin Oran','deluxe',-2,3],['Mert Ekin','suite',-1,1],['Arda Uçar','classic',-1,5],['Nil Güneş','classic',-1,1],['Duru Sarp','deluxe',-1,4],['Ekin Su','classic',1,5],['Sarp Yüce','deluxe',2,6],['Elif Tan','suite',3,6],['Ali Sarı','classic',4,8]];
 return rows.map(([name,type,a,b],i)=>{const rate=roomTypes.find(t=>t.id===type).rate;return {id:'demo-'+i,name,type,start:shift(day,a),end:shift(day,b),rate,total:rate*(b-a)};});
}
