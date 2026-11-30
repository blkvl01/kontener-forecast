// A pre-alert levelekből és a kézi adatokból levezeti a konténerek aktuális állapotát.
window.KFDerive = function derive(messages, manual, arrivals, stored) {
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const FIX_KEYS = ['plate', 't1', 'driver', 'phone'];
  // Nap ISO-alakra: 2026-11-13, 2026/11/13, 2026.11.13., 13/11/2026, 13.11.2026. Ami nem nap, az üres.
  const toDay = v => {
    const s = String(v || '').trim();
    if (DAY_RE.test(s)) return s;
    let y, mo, d, r;
    if ((r = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})\.?$/.exec(s))) [, y, mo, d] = r;
    else if ((r = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})\.?$/.exec(s))) [, d, mo, y] = r;
    else return '';
    if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return '';
    return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  };
  const C = {};
  const feed = [];
  const files = {};
  const forecastDates = new Set();
  const mails = messages.filter(m => m.kind !== 'quoted');
  const dkey = m => (m.dates || []).join(',');
  // Az idézett változat másolat, ha egy meglévő levélnek ugyanaz a dátumkulcsa és vagy 3 percen belül van, vagy ugyanaz
  // a konténerlistája. Az utóbbi az időtől független: az angol idézett fejléc zóna nélküli, az ideje órákkal elcsúszhat.
  const ckey = m => (m.containers || []).map(c => String((c && c.id) || '').toUpperCase()).filter(Boolean).sort().join(',');
  const mailCkey = new Map(mails.map(m => [m, ckey(m)]));
  const dup = q => {
    const dq = dkey(q), cq = ckey(q);
    return mails.some(m => dkey(m) === dq && (Math.abs(new Date(m.received) - new Date(q.received)) < 180000 || (cq && mailCkey.get(m) === cq)));
  };
  const used = messages.filter(m => m.kind !== 'quoted' || !dup(m));
  const sorted = used.sort((a, b) => (a.received < b.received ? -1 : a.received > b.received ? 1 : 0));
  const mailEta = {};

  // Nyitáskérés (kérés / nyitható / nyitás) ideje konténerszám és MRN szerint: ettől kezdve a konténer napja zárolt.
  const reqById = {}, reqByMrn = {};
  for (const a of arrivals || []) {
    if (!['request', 'approved', 'released', 'opened'].includes(a.stage || 'request')) continue;
    const t = Date.parse(a.received);
    if (!t) continue;
    for (const id of a.containers || []) { const k = String(id).toUpperCase(); if (!reqById[k] || t < reqById[k]) reqById[k] = t; }
    for (const n of a.mrns || []) { const k = String(n).toUpperCase(); if (!reqByMrn[k] || t < reqByMrn[k]) reqByMrn[k] = t; }
  }

  for (const m of sorted) {
    const at = m.received;
    for (const a of m.attachments || []) {
      if (!a.container) continue;
      (files[a.container] = files[a.container] || []).push({ name: a.name, path: a.path, size: a.size || 0, at });
    }
    // A levél ETA-i a konténerek feldolgozása után kerülnek be, hogy az ETA azt a napot kapja (eta_for),
    // amelyre a levél idején a konténer tervezve volt: ha később másik napra kerül, az ETA elavultnak látszik.
    const flushEta = () => {
      for (const e of m.etas || []) {
        if (!e || !e.container) continue;
        const date = toDay(e.date);
        if (e.time && TIME_RE.test(e.time)) {
          mailEta[e.container] = { time: e.time, date, for: (C[e.container] && C[e.container].date) || date, at };
        } else if (e.time === null) {
          // „/”, „TBC”: visszavonva. Csak nap („4th NOV”): a más napra szóló korábbi időpont nem érvényes.
          const cur = mailEta[e.container];
          if (!date || (cur && (cur.date || cur.for) !== date)) delete mailEta[e.container];
        }
      }
    };
    // Szállítónként külön terv: egy levél csak a saját szállítója konténereit veheti le a listáról.
    // A dátum nélküli tétel (csak sofőr/T1/ETA frissítés) a konténer meglévő napján marad.
    const src = ((m.containers || []).find(c => c && c.src) || {}).src || m.src || 'jz';
    const dates = [...new Set((m.dates || []).map(toDay).filter(Boolean))];
    // Új konténer dátum nélkül (pl. „T1/driver info” táblázat, a nap a levél elején vagy az ETA-soroknál áll):
    // a napja a levélből jön: az ugyanebben a levélben adott ETA napja, különben a levél egyetlen napja.
    // Korábban ezek kimaradtak, így az ilyen formájú pre-alert nem került be a forecastba.
    const etaDay = {};
    for (const e of m.etas || []) { const d = e && e.container && toDay(e.date); if (d) etaDay[e.container] = d; }
    const etaDays = [...new Set(Object.values(etaDay))];
    const mailDay = dates.length === 1 ? dates[0] : !dates.length && etaDays.length === 1 ? etaDays[0] : '';
    const items = (m.containers || []).filter(c => c && c.id).map(c => ({ ...c, date: toDay(c.date) }));
    // Csak az ETA-sorokban szereplő, még ismeretlen konténer (nappal) is bejelentés: felvesszük.
    const listed = new Set(items.map(c => c.id));
    for (const e of m.etas || []) {
      if (e && e.container && etaDay[e.container] && !listed.has(e.container) && !C[e.container]) {
        items.push({ id: e.container, date: etaDay[e.container] });
        listed.add(e.container);
      }
    }
    // Ha a levélben egyáltalán nincs nap (a feldolgozó nem ismerte fel, pl. NEP: „2026/11/13” a szöveg elején),
    // az új konténer a levél utáni napra kerül, „becsült nap” jelöléssel: a pre-alert a szállítás előtti napon jön.
    // Ha később érkezik levél valódi nappal, az átírja (nem számít áthelyezésnek).
    const nextDay = (() => {
      const d = new Date(`${String(at).slice(0, 10)}T12:00:00`);
      if (isNaN(d)) return '';
      d.setDate(d.getDate() + 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    })();
    const conts = items.map(c => {
      if (c.date) return c;
      if (C[c.id]) return { ...c, date: C[c.id].date, keepDay: true };
      const d = etaDay[c.id] || mailDay;
      if (d) return { ...c, date: d };
      return !dates.length && !etaDays.length && nextDay ? { ...c, date: nextDay, guess: true } : null;
    }).filter(Boolean);
    if (!conts.length) { flushEta(); continue; }
    dates.forEach(d => forecastDates.add(d));
    const listedAll = new Set(conts.map(c => c.id));
    const byDate = {};
    conts.forEach(c => { (byDate[c.date] = byDate[c.date] || []).push(c.id); });
    const before = {};
    dates.forEach(d => {
      before[d] = Object.values(C).filter(x => x.state === 'active' && x.date === d && x.src === src).map(x => x.id).sort();
    });
    const ev = {
      at, subject: m.subject || '', dates, src,
      before: Object.fromEntries(dates.map(d => [d, before[d].length])),
      after: Object.fromEntries(dates.map(d => [d, (byDate[d] || []).length])),
      added: [], moved: [], removed: [], t1: []
    };

    for (const c of conts) {
      let x = C[c.id];
      // Becsült nap: az első valódi napot hozó levél csendben javítja (nem áthelyezés).
      if (x && x.date_guess && !c.guess && !c.keepDay) {
        if (x.date !== c.date) x.history.push({ at, kind: 'dated', from: x.date, to: c.date });
        x.date = c.date;
        x.date_guess = false;
      }
      // Ha a nyitást már kérték, az utólag küldött forecast nem viszi át másik napra: a konténer marad, csak jelölve.
      let keep = false;
      if (x && x.state === 'active' && x.date !== c.date) {
        const mrn = String(c.t1 || x.t1 || '').replace(/\s/g, '').toUpperCase();
        const req = reqById[c.id] || (mrn && reqByMrn[mrn]) || 0;
        if (req && req <= Date.parse(at)) {
          keep = true;
          if (!x.late_mod || x.late_mod.to !== c.date) {
            x.late_mod = { at, from: x.date, to: c.date };
            x.history.push({ at, kind: 'late', from: x.date, to: c.date });
          }
        }
      } else if (x && x.late_mod && x.date === c.date) {
        x.late_mod = null;
      }
      if (!x) {
        x = C[c.id] = {
          id: c.id, date: c.date, state: 'active', first_seen: at, src, fwd: c.fwd || (src === 'jz' ? 'Voltoo' : ''),
          date_guess: !!c.guess,
          plate: '', t1: '', driver: '', phone: '', pdd: [], kg: 0, ctns: 0,
          port: c.port || '', customs: c.customs || '',
          history: [{ at, kind: 'first', date: c.date, guess: !!c.guess }],
          moved_from: null, moved_at: null, removed_from: null, removed_at: null
        };
        ev.added.push({ id: c.id, to: c.date });
      } else if (keep) {
        // marad a régi napon
      } else if (x.state === 'removed' || x.date !== c.date) {
        const from = x.date;
        x.history.push({ at, kind: 'moved', from, to: c.date, back: x.state === 'removed' });
        x.moved_from = from;
        x.moved_at = at;
        ev.moved.push({ id: c.id, from, to: c.date });
      } else {
        x.history.push({ at, kind: 'listed', date: c.date, count: (byDate[c.date] || []).length });
      }

      const hadTruck = !!(x.plate || x.t1);
      for (const k of ['plate', 't1', 'driver', 'phone']) {
        const v = c[k] || '';
        if (!v) continue;
        if (x[k] && x[k] !== v && (k === 'plate' || k === 't1')) {
          x.history.push({ at, kind: 'changed', field: k, from: x[k], to: v });
        }
        x[k] = v;
      }
      if (!hadTruck && (x.plate || x.t1)) {
        x.history.push({ at, kind: 'truck', plate: x.plate, t1: x.t1 });
        ev.t1.push(c.id);
      }
      if (c.fwd) x.fwd = c.fwd;
      if (c.pdd && c.pdd.length) x.pdd = c.pdd;
      if (x.kg && c.kg && Math.abs(x.kg - c.kg) > 1) x.history.push({ at, kind: 'weight', from: x.kg, to: c.kg });
      if (c.kg) x.kg = c.kg;
      if (c.ctns) x.ctns = c.ctns;
      if (!keep) x.date = c.date;
      x.state = 'active';
      x.removed_from = x.removed_at = null;
      x.last_seen = at;
    }

    // KĂ©zi (fejlesztĹ‘i menĂĽs) levĂ©l csak hozzĂˇad Ă©s frissĂ­t: a levĂ©telre a kontĂ©ner sajĂˇt â€žLevĂ©veâ€ť Ăˇllapota szolgĂˇl.
    const partial = String(m.id || '').startsWith('admin-');
    for (const d of partial ? [] : dates) {
      for (const id of before[d]) {
        if (listedAll.has(id)) continue;
        const x = C[id];
        // Nyitáskérés után a lista szerinti kikerülés sem viszi el a konténert: marad, jelölve.
        const mrn = String(x.t1 || '').replace(/\s/g, '').toUpperCase();
        const req = reqById[id] || (mrn && reqByMrn[mrn]) || 0;
        if (req && req <= Date.parse(at)) {
          if (!x.late_mod || x.late_mod.to !== null) {
            x.late_mod = { at, from: x.date, to: null };
            x.history.push({ at, kind: 'late', from: x.date, to: null });
          }
          continue;
        }
        x.state = 'removed';
        x.removed_from = d;
        x.removed_at = at;
        x.history.push({ at, kind: 'removed', from: d });
        ev.removed.push({ id, from: d });
      }
    }
    feed.push(ev);
    flushEta();
  }

  // Fejlesztői menü (admin): kézi felvétel és felülírás. Erősebb a leveleknél, amíg vissza nem állítják automatikusra.
  for (const id of Object.keys(manual || {})) {
    const o = manual[id] && manual[id].override;
    if (!o || typeof o !== 'object') continue;
    const at = o.at || '';
    // KĂ©zi felvĂ©tel: csak addig Ă©l, amĂ­g levĂ©l nem hozza a kontĂ©nert; utĂˇna a levĂ©l adatai szĂˇmĂ­tanak.
    const cr = o.create && typeof o.create === 'object' ? o.create : null;
    if (cr && !C[id] && DAY_RE.test(cr.date || '')) {
      C[id] = {
        id, date: cr.date, state: 'active', first_seen: at || `${cr.date}T00:00:00`, src: cr.src || 'jz', fwd: cr.fwd || '',
        plate: '', t1: '', driver: '', phone: '', kg: +cr.kg || 0, ctns: +cr.ctns || 0, port: '', customs: '',
        pdd: (Array.isArray(cr.pdd) ? cr.pdd : []).filter(p => p && p.no).map(p => ({ no: String(p.no), ctns: +p.ctns || 0, kg: +p.kg || 0 })),
        history: [{ at: at || `${cr.date}T00:00:00`, kind: 'first', date: cr.date }],
        moved_from: null, moved_at: null, removed_from: null, removed_at: null, manual_created: true
      };
    }
    const x = C[id];
    if (!x) continue;
    x.ov = o;
    if (DAY_RE.test(o.date || '') && o.date !== x.date) {
      x.history.push({ at: at || x.last_seen || x.first_seen, kind: 'moved', from: x.date, to: o.date });
      x.date = o.date;
      x.late_mod = null;
    }
    if (o.state === 'removed' && x.state !== 'removed') {
      x.state = 'removed'; x.removed_from = x.date; x.removed_at = at;
      x.history.push({ at: at || x.last_seen || x.first_seen, kind: 'removed', from: x.date });
    } else if (o.state === 'active' && x.state === 'removed') {
      x.state = 'active'; x.removed_from = x.removed_at = null;
    }
    for (const k of ['src', 'fwd', 'port', 'customs']) if (typeof o[k] === 'string' && o[k]) x[k] = o[k];
    for (const k of ['kg', 'ctns']) if (typeof o[k] === 'number' && o[k] >= 0) x[k] = o[k];
    if (Array.isArray(o.pdd)) x.pdd = o.pdd.filter(p => p && p.no).map(p => ({ no: String(p.no), ctns: p.ctns || 0, kg: p.kg || 0 }));
  }

  // Kézi pótlás / javítás (rendszám, MRN, sofőr, telefon): a kézi érték az erősebb, a levélbeli megmarad mellette.
  for (const x of Object.values(C)) {
    const man = manual[x.id];
    x.fixed = {};
    if (!man) continue;
    for (const k of FIX_KEYS) {
      if (!man[k]) continue;
      x.fixed[k] = x[k] || '';
      x[k] = man[k];
    }
    // Kézi fuvarlevelek (beillesztett táblázatból): erősebbek a levélbelinél. A darab és a súly ezekből jön,
    // ha a levél nem adta meg.
    const mp = (Array.isArray(man.pdd) ? man.pdd : []).filter(p => p && p.no);
    if (mp.length && !(x.ov && Array.isArray(x.ov.pdd))) {
      x.pdd_manual = true;
      x.pdd = mp.map(p => ({ no: String(p.no), ctns: +p.ctns || 0, kg: +p.kg || 0 }));
      if (!x.ctns) x.ctns = x.pdd.reduce((t, p) => t + p.ctns, 0);
      if (!x.kg) x.kg = Math.round(x.pdd.reduce((t, p) => t + p.kg, 0) * 100) / 100;
    }
  }

  // Nyitáskérő levelek párosítása: MRN, konténerszám, végül egy karakter eltérés
  const dist1 = (a, b) => {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > 1) return 2;
    let i = 0, j = 0, diff = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++diff > 1) return 2;
      if (a.length > b.length) i++;
      else if (b.length > a.length) j++;
      else { i++; j++; }
    }
    return diff + (a.length - i) + (b.length - j);
  };
  const all = Object.values(C);
  const byT1 = {};
  all.forEach(x => { if (x.t1) byT1[x.t1.replace(/\s/g, '').toUpperCase()] = x; });
  const fold = s => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
  // A levél lépése a feldolgozó szerint, a szöveg alapján javítva. „Kirakodás engedélyezve” = nyitható
  // (a feldolgozó elengedésnek vette, pl. UETU7755187, 7:38). Ha a levél az elengedést is kimondja, marad.
  const stageOf = a => {
    const st = a.stage || 'request';
    const t = fold(`${a.subject || ''} ${a.snippet || ''}`);
    if (st === 'released' && /kirakodas\w*\s+(is\s+)?engedelyez/.test(t) && !/elenged/.test(t)) return 'approved';
    return st;
  };
  const arr = (arrivals || []).slice().sort((a, b) => (a.received < b.received ? -1 : 1));
  for (const a of arr) {
    const hits = new Set();
    (a.mrns || []).forEach(m => { const x = byT1[m.toUpperCase()]; if (x) hits.add(x); });
    if (!hits.size) {
      for (const raw of a.containers || []) {
        const r = raw.toUpperCase();
        if (C[r]) { hits.add(C[r]); continue; }
        const near = all.filter(x => dist1(x.id, r) <= 1);
        if (near.length === 1) hits.add(near[0]);
      }
    }
    const st = stageOf(a);
    hits.forEach(x => {
      if (!x.auto_arrival || a.received < x.auto_arrival.at) x.auto_arrival = { at: a.received, sender: a.sender || '' };
      x.stages = x.stages || {};
      if (st !== 'other' && (!x.stages[st] || a.received < x.stages[st].at)) x.stages[st] = { at: a.received, sender: a.sender || '' };
      // „Érkeztetés rendben” (vám): eddig mindig a nyitás után jött, ezért a nyitás bizonyítéka.
      if (st === 'other' && /erkeztetes/.test(fold(a.snippet)) && (!x.customs_ok || a.received < x.customs_ok.at)) {
        x.customs_ok = { at: a.received, sender: a.sender || '' };
      }
      x.history.push({ at: a.received, kind: 'stage', stage: st, sender: a.sender || '', snippet: a.snippet || '' });
    });
  }

  // Betárolás: a PDD (AWB) számok alapján, konténerenként
  const byPdd = {};
  all.forEach(x => (x.pdd || []).forEach(p => { if (p.no) byPdd[p.no.toUpperCase()] = x; }));
  for (const s of (stored || []).slice().sort((a, b) => (a.stored_at < b.stored_at ? -1 : 1))) {
    const x = byPdd[(s.awb || '').toUpperCase()];
    if (!x) continue;
    x.storedPdd = x.storedPdd || {};
    if (x.storedPdd[s.awb.toUpperCase()]) continue;
    x.storedPdd[s.awb.toUpperCase()] = s.stored_at;
    x.history.push({ at: s.stored_at, kind: 'stored', awb: s.awb, ctns: s.ctns });
    if (!x.auto_arrival || s.stored_at < x.auto_arrival.at) x.auto_arrival = x.auto_arrival || { at: s.stored_at, sender: 'Betárolás' };
  }
  all.forEach(x => {
    const total = (x.pdd || []).filter(p => p.no).length;
    const times = Object.values(x.storedPdd || {}).sort();
    x.storage = times.length ? { done: times.length, total, first: times[0], last: times[times.length - 1] } : null;
    if (x.storage && total && times.length >= total) {
      x.stages = x.stages || {};
      x.stages.stored = { at: x.storage.last, sender: 'Betárolás' };
    }
    // Kézi mérföldkő: időpont = megtörtént, false = nem történt meg (a levél ellenére sem).
    const os = x.ov && x.ov.stages;
    if (os && typeof os === 'object') {
      x.stages = x.stages || {};
      for (const k of ['request', 'approved', 'opened', 'released', 'stored']) {
        if (os[k] === false) delete x.stages[k];
        else if (typeof os[k] === 'string' && os[k]) x.stages[k] = { at: os[k], sender: 'Kézi' };
      }
    }
  });

  for (const x of Object.values(C)) {
    let man = manual[x.id] || {};
    const me = mailEta[x.id];
    if (me && !(man.eta_time && man.eta_set && man.eta_set >= me.at)) {
      man = { ...man, eta_time: me.time, eta_date: me.date || me.for || x.date, eta_for: me.for || x.date, eta_set: me.at, updated_by: 'ETA-levél', updated_at: me.at };
    }
    x.files = files[x.id] || [];
    x.eta_date = man.eta_date || '';
    x.eta_time = man.eta_time || '';
    x.eta_set = man.eta_set || '';
    x.eta_stale = !!(man.eta_for && x.eta_time && man.eta_for !== x.date);
    // Az érkezés és a további lépések a levelekből jönnek; kézi felülbírálás nincs.
    x.arrived_auto = !!(x.auto_arrival && !man.arrived);
    x.arrived = !!man.arrived || x.arrived_auto;
    x.arrived_at = man.arrived ? (man.arrived_at || '') : (x.arrived_auto ? x.auto_arrival.at : '');
    // Tényleges érkezés: a nyitáskérő levél ideje mínusz 15 perc. A régi kézi „Megérkezett” időt csak akkor tartjuk meg,
    // ha korábbi ennél (a levél bizonyítja, hogy a konténer legkésőbb akkor már ott volt).
    if (x.stages && x.stages.request) {
      const t = new Date(new Date(x.stages.request.at).getTime() - 15 * 60000), p = n => String(n).padStart(2, '0');
      const fromMail = `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}T${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
      if (!x.arrived_at || fromMail < x.arrived_at) x.arrived_at = fromMail;
    }
    x.stages = x.stages || {};
    x.stage = ['stored', 'released', 'opened', 'approved', 'request'].find(k => x.stages[k]) || '';
    // Nyitásról nem mindig jön levél. Ha egy későbbi lépés (elengedés, betárolás, vámos érkeztetés) megtörtént,
    // a nyitás is megtörtént: a mérföldkő kész, de pontos ideje nincs (a statisztika nem számol vele).
    const st = x.stages;
    x.opened_implied = !st.opened && (st.request || st.approved || x.arrived)
      ? [st.released && st.released.at, x.storage && x.storage.first, x.customs_ok && x.customs_ok.at].filter(Boolean).sort()[0] || ''
      : '';
    const ov = x.ov || {};
    if (ov.arrived === false) { x.arrived = x.arrived_auto = false; x.arrived_at = ''; }
    else if (typeof ov.arrived === 'string' && ov.arrived) { x.arrived = true; x.arrived_auto = false; x.arrived_at = ov.arrived; }
    if (ov.stages && ov.stages.opened === false) x.opened_implied = '';
    if (ov.eta === false) { x.eta_time = x.eta_date = ''; x.eta_stale = false; }
    // KĂ©zi ETA: a levĂ©lnĂ©l erĹ‘sebb, de az adatlapon kĂ©sĹ‘bb beĂ­rt ETA felĂĽlĂ­rja.
    else if (ov.eta && TIME_RE.test(ov.eta.time || '') && !((manual[x.id] || {}).eta_set > (ov.at || ''))) {
      x.eta_time = ov.eta.time; x.eta_date = DAY_RE.test(ov.eta.date || '') ? ov.eta.date : x.date;
      x.eta_set = ov.at || x.eta_set; x.eta_stale = false;
    }
    if (x.opened_implied && (x.stage === 'approved' || x.stage === 'request' || !x.stage)) x.stage = 'opened';
    x.ramp = man.ramp || null;
    x.site = man.site || '';
    x.ramp_set = man.ramp_set || '';
    x.note = man.note || '';
    x.updated_by = man.updated_by || '';
    x.updated_at = man.updated_at || '';
    x.history.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    x.history = x.history.slice(-30);
    if (x.state === 'removed') x.status = 'removed';
    else if (x.arrived) x.status = 'arrived';
    else if (x.eta_time) x.status = 'eta';
    else if (x.plate || x.t1) x.status = 't1';
    else x.status = 'pre';
    x.day = (x.eta_time && x.eta_date && !x.eta_stale) ? x.eta_date : x.date;
  }

  return {
    containers: C,
    forecast_dates: [...forecastDates].sort(),
    feed: feed.reverse().slice(0, 200),
    message_count: mails.length
  };
};
