/* AJ Live — shared client behaviour (CSP-friendly, no inline handlers needed) */
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  // 1) CSRF token on every POST form
  var meta = $('meta[name=csrf-token]');
  if (meta) $$('form[method=post]').forEach(function (f) {
    if (!f.querySelector('input[name=_csrf]')) {
      var i = document.createElement('input'); i.type = 'hidden'; i.name = '_csrf'; i.value = meta.content; f.appendChild(i);
    }
  });

  // 2) Local date/time (browser timezone) for <time class="lt" datetime="...">
  $$('time.lt').forEach(function (t) {
    var d = new Date(t.getAttribute('datetime'));
    if (isNaN(d.getTime())) return;
    t.textContent = d.toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    t.title = d.toString();
  });

  // 3) Submit guards: selection required (data-needsel on <form>) then confirm (data-confirm on <form> or the clicked <button>)
  document.addEventListener('submit', function (e) {
    var f = e.target, b = e.submitter;
    if (f.dataset && f.dataset.needsel && !$$(f.dataset.needsel).some(function (c) { return c.checked; })) {
      e.preventDefault(); e.stopImmediatePropagation(); window.alert(f.dataset.selmsg || 'Pehle kam se kam ek item chuniye.'); return;
    }
    var msg = (b && b.dataset && b.dataset.confirm) || (f.dataset && f.dataset.confirm);
    if (msg && !window.confirm(msg)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // 4) Select-all checkboxes: <input type=checkbox data-selectall=".cls">
  $$('input[data-selectall]').forEach(function (master) {
    master.addEventListener('change', function () {
      $$(master.dataset.selectall).forEach(function (c) { if (!c.disabled) { c.checked = master.checked; c.dispatchEvent(new Event('change', { bubbles: true })); } });
    });
  });

  // 5) Thumbnail Studio (Broadcasts page)
  (function () {
    var file = $('#tsFile'); if (!file) return;
    var drop = $('#tsDrop'), empty = $('#tsEmpty'), prev = $('#tsPrev'), img = $('#tsImg'), nameEl = $('#tsName'), info = $('#tsInfo'), warn = $('#tsWarn');
    var apply = $('#tsApply'), clear = $('#tsClear'), target = $('#tsTarget'), MAX = 2 * 1024 * 1024, url = null;
    function reset() {
      if (url) URL.revokeObjectURL(url); url = null; file.value = '';
      empty.hidden = false; prev.hidden = true; warn.hidden = true; drop.classList.remove('has'); apply.disabled = true; clear.hidden = true;
    }
    function bad(msg) { window.alert(msg); reset(); }
    function show(f) {
      if (!f) return reset();
      if (!/^image\/(jpeg|png)$/.test(f.type)) return bad('Sirf JPG ya PNG thumbnail chalega.');
      if (f.size > MAX) return bad('Thumbnail 2 MB se chhota hona chahiye (YouTube ki limit).');
      if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(f);
      img.onload = function () {
        var ok = img.naturalWidth >= 640 && Math.abs(img.naturalWidth / img.naturalHeight - 16 / 9) < 0.04;
        info.textContent = img.naturalWidth + '×' + img.naturalHeight + ' · ' + (f.size / 1024).toFixed(0) + ' KB';
        warn.hidden = ok; if (!ok) { warn.textContent = '1280×720 (16:9) behtar rahega'; warn.className = 'pill warn'; }
      };
      img.src = url; nameEl.textContent = f.name;
      empty.hidden = true; prev.hidden = false; drop.classList.add('has'); apply.disabled = false; clear.hidden = false;
    }
    file.addEventListener('change', function () { show(file.files && file.files[0]); });
    clear.addEventListener('click', reset);
    ['dragenter', 'dragover'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
    drop.addEventListener('drop', function (e) {
      var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]; if (!f) return;
      try { var dt = new DataTransfer(); dt.items.add(f); file.files = dt.files; } catch (_) {}
      show(f);
    });
    function refreshTarget() {
      var n = $$('.bcheck').filter(function (c) { return c.checked; }).length;
      target.textContent = n ? n + ' broadcast chuni hui par lagega' : 'Koi selection nahin → sabhi Live par';
      apply.dataset.confirm = n ? 'Thumbnail ' + n + ' chuni hui broadcast(s) par lagayein?' : 'Thumbnail abhi chal rahi SABHI Live broadcasts par lagayein?';
    }
    document.addEventListener('change', function (e) { if (e.target && e.target.classList && e.target.classList.contains('bcheck')) refreshTarget(); });
    refreshTarget();
  })();

  // 6) Go Live page ------------------------------------------------------
  var form = $('#golive'); if (!form) return;
  var enc = new TextEncoder(), LIM = 5000;
  function bytes(t) { return enc.encode(t).length; }
  function fit(t) {
    if (bytes(t) <= LIM) return t;
    var a = Array.from(t), lo = 0, hi = a.length;
    while (lo < hi) { var m = Math.ceil((lo + hi) / 2); if (bytes(a.slice(0, m).join('')) <= LIM) lo = m; else hi = m - 1; }
    return a.slice(0, lo).join('');
  }
  function fire(el) { el.dispatchEvent(new Event('input', { bubbles: true })); }

  // panel toggles
  $$('[data-panel]').forEach(function (b) {
    b.addEventListener('click', function () { var p = document.getElementById(b.dataset.panel); if (p) p.classList.toggle('open'); });
  });

  // per-channel fields stay in sync with common ones until the user edits them by hand
  $$('.chfield [name^="title_"], .chfield [name^="desc_"]').forEach(function (el) {
    el.addEventListener('input', function (e) { if (e.isTrusted) el.dataset.touched = '1'; });
  });
  var cTitle = $('#c_title'), cDesc = $('#c_desc'), cCount = $('#c_count');
  if (cTitle) cTitle.addEventListener('input', function () {
    $$('.chfield [name^="title_"]').forEach(function (x) { if (!x.dataset.touched) x.value = cTitle.value; });
  });
  if (cDesc) {
    var upd = function (e) {
      var v = cDesc.value.replace(/[<>]/g, '');
      if (!(e && e.isComposing)) v = fit(v);
      if (v !== cDesc.value) cDesc.value = v;
      if (cCount) { cCount.textContent = bytes(v) + ' / ' + LIM + ' bytes'; cCount.classList.toggle('max', bytes(v) >= LIM); }
      $$('.chfield [name^="desc_"]').forEach(function (x) { if (!x.dataset.touched) x.value = v; });
    };
    cDesc.addEventListener('input', upd); cDesc.addEventListener('compositionend', function () { upd(); });
  }
  $$('.chfield [name^="desc_"]').forEach(function (t) {
    t.addEventListener('input', function () { var v = t.value.replace(/[<>]/g, ''); if (bytes(v) > LIM) v = fit(v); if (v !== t.value) t.value = v; });
  });

  // "Alag settings" toggles
  $$('button[data-more]').forEach(function (b) {
    b.addEventListener('click', function () { var p = document.getElementById(b.dataset.more); if (p) p.classList.toggle('open'); });
  });
  // dim unselected channels
  $$('.chfield input[name=channelIds]').forEach(function (c) {
    var fs = c.closest('.chfield');
    var sync = function () { fs.classList.toggle('off', !c.checked); };
    c.addEventListener('change', sync); sync();
  });

  // schedule helpers
  var when = $('#when'), nowBtn = $('#nowbtn'), iso = $('#scheduledISO'), tz = $('#tzoff');
  function pad(n) { return String(n).padStart(2, '0'); }
  function toLocalInput(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  if (nowBtn && when) nowBtn.addEventListener('click', function () { when.value = toLocalInput(new Date(Date.now() + 3 * 60000)); });
  document.querySelectorAll('[data-plus]').forEach(function (b) {
    b.addEventListener('click', function () { if (when) when.value = toLocalInput(new Date(Date.now() + Number(b.dataset.plus) * 60000)); });
  });
  if (tz) tz.value = new Date().getTimezoneOffset();

  form.addEventListener('submit', function (e) {
    var picked = $$('.chfield input[name=channelIds]').filter(function (c) { return c.checked; });
    if (!picked.length) { e.preventDefault(); window.alert('Kam se kam ek channel chuniye.'); return; }
    if (when && when.value) {
      var d = new Date(when.value);
      if (isNaN(d.getTime())) { e.preventDefault(); window.alert('Sahi start time chuniye.'); return; }
      if (iso) iso.value = d.toISOString();
    }
    var titleField = form.elements['title'];
    if (!titleField || !titleField.value.trim()) { e.preventDefault(); window.alert('Live title chahiye.'); return; }
    var msg = picked.length === 1 ? 'Is channel par live broadcast banayein?' : picked.length + ' channels par live broadcast banayein?';
    if (!window.confirm(msg)) e.preventDefault();
  });
})();
