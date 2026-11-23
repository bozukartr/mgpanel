// This module loads only in the standalone sample. It never contacts Firebase.
const key = 'hotizy-pms-demo-access-v1';
const read = () => JSON.parse(localStorage.getItem(key) || '{"enabled":true,"staff":true}');
export const hasDemoAccess = () => { const config = read(); return config.enabled && config.staff; };

export function demoPanel(container, onChange) {
  const config = read();
  container.innerHTML = `<div class="pagehead"><div><h1>PMS erişimi</h1><p>Superadmin · Demo yönetim konsolu</p></div></div>
    <section class="card accesscard"><h2>Lale Hotel &amp; Spa</h2><p class="subtitle">Örnek otel · hotizy.com/lale-pms</p>
    <form class="formgrid" id="demoAccessForm">
    <label class="switchrow"><span><b>Otel erişimi</b><small>Hotizy PMS’i bu otel için etkinleştir.</small></span><input type="checkbox" name="enabled" ${config.enabled?'checked':''}></label>
    <label class="switchrow"><span><b>Ön büro personeli</b><small>Demo personeline rezervasyon ekranı erişimi ver.</small></span><input type="checkbox" name="staff" ${config.staff?'checked':''}></label>
    <button class="action">Değişiklikleri kaydet</button></form></section>`;
  const form = document.getElementById('demoAccessForm');
  form.onsubmit = event => {
    event.preventDefault();
    localStorage.setItem(key, JSON.stringify({enabled:form.elements.enabled.checked,staff:form.elements.staff.checked}));
    onChange();
  };
}
