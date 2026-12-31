/* ============================================================
   BEARING DETAILS
   Three sub-tabs:
     1. By Unit / Equipment  - pick a unit (HT Unit 1-6, or an LT stage / area) and an equipment from drop-downs;
                               shows its DE / NDE bearings and the stock of each (central store + workshop).
     2. Bearing Register     - every bearing in the stores register, with stock. Workshop stock is changed
                               MANUALLY here (+ / - or click the number). Central-store stock comes from SAP.
     3. Update from SAP      - refreshes CENTRAL STORE stock, either through the SAP helper program
                               (sap_bridge.py, same one used for Lubrication) or from an exported SAP stock
                               list (MB52 / MMBE .xlsx or .csv). Nothing is saved until "Apply" is pressed.

   Data model (one Firestore document per bearing item, collection em_brg_items):
     { type:'HT'|'LT', sr, code (SAP material no.), desig (bearing no.), use, area, pop, cat, housing, req, remarks,
       isAlt (alternate material code of the row above), parentSr,
       central, centralAsOf 'YYYY-MM-DD', centralSrc,      <- written by the SAP update
       workshop, workshopAsOf }                             <- written by hand
   Motor data (DE / NDE bearing numbers) is read live from the HT / LT motor registers, so a corrected bearing
   number there is picked up here automatically.
   Loaded after app.js (uses: $, $$, ICONS, openModal, toast, requireEdit, isEditor, escapeHtml, LS_get,
   ensureListener, CLOUD_CACHE, cloudAddRecord / cloudUpdateRecord / cloudDeleteRecord, cloudDb, genId, wireTopScroll).
   ============================================================ */

const KEYS_BRG_ITEMS = 'em_brg_items';
const BRG_DEFAULT_PLANT = '1006';   // SAP plant code
const BRG_DEFAULT_SAP_URL = 'http://localhost:8765';   // sap_bridge.py - the same helper as Lubrication

/* UI state - kept across the live refreshes that happen whenever anyone saves something */
const BRG = {
  mode:'equip', sel:'HT|Unit 1', equip:'',
  q:'', type:'All', status:'All', sort:'seq',
  sap:{ rows:null, source:'', warnings:[], zeroMissing:false, busy:false, err:'' },
};

/* ---------------- Helpers ---------------- */
const brgToday = () => { const d = new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); };
const brgFmt = iso => iso ? iso.slice(8,10)+'.'+iso.slice(5,7)+'.'+iso.slice(0,4) : '';
const brgByName = (a,b) => String(a).localeCompare(String(b), undefined, {numeric:true, sensitivity:'base'});
function brgStore(k, v){
  try{ if(v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); }catch(e){}
  return null;
}
const brgQty = v => (v === null || v === undefined || v === '' || isNaN(+v)) ? null : +v;
const brgNum = v => brgQty(v) || 0;

/* ---------------- Data access ---------------- */
const brgAll = () => LS_get(KEYS_BRG_ITEMS, []);
const brgFind = id => brgAll().find(r => r.id === id);
const brgLoaded = () => { ensureListener(KEYS_BRG_ITEMS); return CLOUD_CACHE[KEYS_BRG_ITEMS] !== undefined; };

/* SAP material numbers: ignore spaces / case / leading zeros (SAP often shows 000000000M1902...) */
const brgNormCode = c => String(c || '').replace(/\s+/g, '').toUpperCase().replace(/^0+(?=.)/, '');

/* Stock status of one bearing: Nil = nothing in either store, Low = below the annual requirement, else OK */
function brgStatus(it){
  const total = brgNum(it.central) + brgNum(it.workshop);
  if(total === 0) return 'nil';
  if(it.req && total < it.req) return 'low';
  return 'ok';
}
const BRG_STATUS_LABEL = { ok:'In stock', low:'Low', nil:'Nil' };
const brgBadge = it => { const s = brgStatus(it); return `<span class="brg-badge ${s}" title="Nil = no stock in central store or workshop. Low = total stock is below the annual requirement.">${BRG_STATUS_LABEL[s]}</span>`; };

function brgCentralCell(it){
  const q = brgQty(it.central);
  const src = (it.centralAsOf && /^SAP/i.test(it.centralSrc||'')) ? `SAP ${brgFmt(it.centralAsOf)}` : '';   // only SAP updates show a date
  return `<strong class="brg-qty">${q === null ? '—' : q}</strong>${src ? `<div class="lub-sub">${escapeHtml(src)}</div>` : ''}`;
}
function brgWorkshopCell(it, editable){
  const q = brgQty(it.workshop);
  const asof = it.workshopAsOf ? `<div class="lub-sub">${brgFmt(it.workshopAsOf)}</div>` : '';
  if(!editable) return `<strong class="brg-qty">${q === null ? '—' : q}</strong>${asof}`;
  return `<div class="status-adjust" data-ws="${it.id}">
      <button data-dec type="button" title="Minus 1">−</button>
      <span class="val editable-cell" data-set title="Click to type the exact quantity">${q === null ? '—' : q}</span>
      <button data-inc type="button" title="Plus 1">+</button></div>${asof}`;
}

/* ---------------- Matching a motor's bearing number to the register ----------------
   Motor data has strings like "NU230C3/6230C3", "6206 ZZ / 6205 ZZ", "NU 228EMI & 6228C3", "SLEAVE BRG".
   Each part is normalised (spaces / hyphens removed, "N213" -> "NU213") and looked up:
     exact   = same designation in the register
     variant = same size/series, other suffix (e.g. 6205 ZZ  <->  6205 ZZ C3, NU232 <-> NU232 EM1C3)
   Bearings of the same class (HT motor -> HT register, LT -> LT) are searched first. */
const brgNorm = s => String(s || '').toUpperCase().replace(/[\s\-_.]+/g, '').replace(/^N[DU]?(?=\d)/, 'NU');
const brgBase = n => (n.match(/^[A-Z]*\d+/) || [''])[0];
function brgTokens(str){
  return String(str || '').split(/[,\/&+]/).map(s => s.trim()).filter(Boolean);
}
function brgDedupe(list){
  const seen = new Set(), out = [];
  list.forEach(it => { const k = it.code ? brgNormCode(it.code) + '|' + brgNorm(it.desig) : it.id; if(!seen.has(k)){ seen.add(k); out.push(it); } });
  return out;
}
function brgResolve(str, cls){
  const all = brgAll();
  return brgTokens(str).map(token => {
    const n = brgNorm(token), base = brgBase(n);
    if(!/\d/.test(n)) return { token, special:true, exact:[], variants:[], other:false };
    const find = pool => {
      const exact = pool.filter(it => brgNorm(it.desig) === n);
      const variants = base ? pool.filter(it => brgBase(brgNorm(it.desig)) === base && brgNorm(it.desig) !== n) : [];
      return { exact: brgDedupe(exact), variants: brgDedupe(variants) };
    };
    let r = find(all.filter(it => it.type === cls)), other = false;
    if(!r.exact.length && !r.variants.length){ r = find(all.filter(it => it.type !== cls)); other = !!(r.exact.length || r.variants.length); }
    return { token, special:false, other, ...r };
  });
}

/* ---------------- Motor / unit lists for the drop-downs ---------------- */
const BRG_HT_UNITS = ['Unit 1','Unit 2','Unit 3','Unit 4','Unit 5','Unit 6'];
function brgHtUnitsOf(rec){   // "Unit 1 & 2", "Unit 3, 4 ", "UNIT 6" -> ['Unit 1','Unit 2'] ...
  const nums = String(rec['UNIT NO'] || '').match(/\d/g) || [];
  return [...new Set(nums)].map(n => 'Unit ' + n);
}
function brgLtGroups(){ return Object.keys(LS_get(KEYS.ltMotors, {})).sort(brgByName); }
function brgEquipList(sel){
  const [cls, unit] = String(sel).split('|');
  let list = [];
  if(cls === 'HT'){
    list = LS_get(KEYS.htMotors, []).filter(r => brgHtUnitsOf(r).includes(unit))
      .map(r => ({ id:r.id, cls, rec:r, name:r['EQUIPMENT'] || '(unnamed)', sub:[r['STAGE'], r['RATING (KW)'] ? r['RATING (KW)']+' kW' : ''].filter(Boolean).join(' · '),
                   unitTxt:r['UNIT NO'] }));
    list.sort((a,b) => brgByName(a.name, b.name));
  } else {
    const grp = (LS_get(KEYS.ltMotors, {})[unit]) || [];
    list = grp.map(r => ({ id:r.id, cls:'LT', rec:r, name:r['MOTOR NAME'] || '(unnamed)', sub:r['RATING (KW)'] ? r['RATING (KW)']+' kW' : '', unitTxt:unit, sl:r['SL.NO.'] }));
    list.sort((a,b) => (a.sl||0) - (b.sl||0));
  }
  return list;
}

/* Wire the workshop +/-/type-in controls inside any container (used by the equipment view and the register) */
function brgWireWorkshop(root){
  $$('.status-adjust[data-ws]', root).forEach(w => {
    const id = w.dataset.ws;
    const bump = d => requireEdit('change workshop stock', async () => {
      const it = brgFind(id); if(!it) return;
      await cloudUpdateRecord(KEYS_BRG_ITEMS, id, { workshop: Math.max(0, brgNum(it.workshop) + d), workshopAsOf: brgToday() });
    });
    $('[data-inc]', w).addEventListener('click', () => bump(1));
    $('[data-dec]', w).addEventListener('click', () => bump(-1));
    $('[data-set]', w).addEventListener('click', () => requireEdit('change workshop stock', () => openWorkshopModal(brgFind(id))));
  });
}

/* ---------------- Render: whole section ---------------- */
function renderBearingDetails(main){
  main.innerHTML = `
    <div class="section-head">
      <div><h2>${ICONS.bearing} Bearing Details</h2>
        <div class="desc">Find the bearings of any motor by unit and equipment, see the stock in the central store and workshop, and refresh central-store stock from SAP. Workshop stock is entered manually.</div></div>
    </div>
    <div class="mode-toggle" id="brgMode">
      <button data-mode="equip">By Unit / Equipment</button>
      <button data-mode="register">Bearing Register &amp; Stock</button>
      <button data-mode="sap">Update from SAP</button>
    </div>
    <div style="height:16px;"></div>
    <div id="brgBody"></div>`;
  const btns = $$('#brgMode button', main);
  btns.forEach(b => b.addEventListener('click', () => draw(b.dataset.mode)));

  function draw(mode){
    BRG.mode = mode;
    btns.forEach(x => x.classList.toggle('active', x.dataset.mode === mode));
    const body = $('#brgBody', main);
    if(!brgLoaded()){
      body.innerHTML = `<div class="table-wrap"><div class="empty-state">${ICONS.bearing}<h4>Loading bearing data…</h4></div></div>`; return;
    }
    if(!brgAll().length){
      body.innerHTML = `<div class="table-wrap"><div class="empty-state">${ICONS.bearing}<h4>No bearing data loaded yet</h4>
        <p>The starter data from the bearing availability Excel sheets loads automatically the first time an editor signs in after this update.<br>Sign in to edit (top right) to load it.</p></div></div>`;
      return;
    }
    if(mode === 'register') drawRegister(body);
    else if(mode === 'sap') drawSap(body);
    else drawEquip(body);
  }

  /* ============ 1. By Unit / Equipment ============ */
  function drawEquip(body){
    const htOpts = BRG_HT_UNITS.map(u => `<option value="HT|${u}" ${BRG.sel==='HT|'+u?'selected':''}>${u}</option>`).join('');
    const ltOpts = brgLtGroups().map(g => `<option value="LT|${escapeHtml(g)}" ${BRG.sel==='LT|'+g?'selected':''}>${escapeHtml(g)}</option>`).join('');
    const list = brgEquipList(BRG.sel);
    if(BRG.equip && !list.some(e => e.id === BRG.equip)) BRG.equip = '';
    const eqOpts = `<option value="">All equipment in this ${BRG.sel.startsWith('HT') ? 'unit' : 'area'} (${list.length})</option>` +
      list.map(e => `<option value="${e.id}" ${e.id===BRG.equip?'selected':''}>${escapeHtml(e.name)}${e.sub ? ' — '+escapeHtml(e.sub) : ''}${BRG.sel.startsWith('HT') && /[&,]/.test(e.unitTxt||'') ? ' ['+escapeHtml(String(e.unitTxt).trim())+']' : ''}</option>`).join('');

    body.innerHTML = `
      <div class="unit-bar">
        <label>Unit / Area</label>
        <select class="sel" id="brgUnit" style="min-width:250px;">
          <optgroup label="HT motors — by unit">${htOpts}</optgroup>
          <optgroup label="LT motors — by stage / area">${ltOpts}</optgroup>
        </select>
        <label style="margin-left:6px;">Equipment</label>
        <select class="sel" id="brgEquip" style="min-width:320px;max-width:520px;">${eqOpts}</select>
        <span style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-ghost btn-sm" id="brgUnitXls" type="button" title="Bearing stock of every equipment in this unit / area, for overhauling preparedness">Download Excel</button>
          <button class="btn btn-ghost btn-sm" id="brgUnitPdf" type="button" title="Bearing stock of every equipment in this unit / area, for overhauling preparedness">Download PDF</button>
        </span>
      </div>
      <div id="brgEquipOut"></div>`;
    $('#brgUnit', body).addEventListener('change', e => { BRG.sel = e.target.value; BRG.equip = ''; drawEquip(body); });
    $('#brgEquip', body).addEventListener('change', e => { BRG.equip = e.target.value; drawEquip(body); });

    $('#brgUnitXls', body).addEventListener('click', () => brgExportUnitExcel(BRG.sel));
    $('#brgUnitPdf', body).addEventListener('click', () => brgExportUnitPdf(BRG.sel));

    const out = $('#brgEquipOut', body);
    if(!list.length){
      out.innerHTML = `<div class="table-wrap"><div class="empty-state">${ICONS.bearing}<h4>No motors found for this selection</h4>
        <p>${BRG.sel.startsWith('HT') ? 'No HT motor in the register is listed against this unit.' : 'No LT motors are registered for this area.'}</p></div></div>`;
      return;
    }
    out.innerHTML = BRG.equip ? equipDetailHtml(list.find(e => e.id === BRG.equip)) : unitSummaryHtml(list);
    $$('[data-pick]', out).forEach(a => a.addEventListener('click', () => { BRG.equip = a.dataset.pick; drawEquip(body); }));
    brgWireWorkshop(out);
    const wrap = $('.table-wrap', out);
    if(wrap && $('.topscroll', out)) wireTopScroll(out);
  }

  const legend = `<div class="hint" style="margin:10px 2px 0;">Stock status: <span class="brg-badge ok">In stock</span> <span class="brg-badge low">Low</span> total stock is below the annual requirement ·
    <span class="brg-badge nil">Nil</span> nothing in central store or workshop. Central store figures are refreshed from SAP; workshop figures are entered manually in the <em>Bearing Register &amp; Stock</em> tab.</div>`;

  function brgLine(it, tag){
    return `<tr class="${tag ? 'brg-alt' : ''}">
      <td class="lub-mono">${escapeHtml(it.code || '—')}</td>
      <td class="wrap"><strong>${escapeHtml(it.desig)}</strong>${tag ? `<div class="lub-sub">${tag}</div>` : ''}</td>
      <td class="wrap">${escapeHtml(it.cat || '')}</td>
      <td class="num">${it.req ?? ''}</td>
      <td class="num brg-c">${brgCentralCell(it)}</td>
      <td class="num brg-c">${brgWorkshopCell(it, true)}</td>
      <td class="num brg-c"><strong class="brg-qty">${brgNum(it.central) + brgNum(it.workshop)}</strong></td>
      <td>${brgBadge(it)}</td></tr>`;
  }
  function equipDetailHtml(e){
    const r = e.rec;
    const info = e.cls === 'HT'
      ? [['Unit', r['UNIT NO']], ['Stage', r['STAGE']], ['Rating', r['RATING (KW)'] ? r['RATING (KW)']+' kW' : ''], ['Voltage', r['VOLTAGE (KV)']], ['Speed', r['SPEED (RPM)'] ? r['SPEED (RPM)']+' rpm' : ''],
         ['Make', r['MAKE']], ['Frame', r['FRAME SIZE']], ['Population', r['POPULATION QTY.']]]
      : [['Area', e.unitTxt], ['Rating', r['RATING (KW)'] ? r['RATING (KW)']+' kW' : ''], ['Voltage', r['VOLTAGE (V)'] ? r['VOLTAGE (V)']+' V' : ''], ['Speed', r['SPEED (RPM)'] ? r['SPEED (RPM)']+' rpm' : ''],
         ['Make', r['MAKE']], ['Frame', r['FRAME SIZE']], ['Population', r['POPULATION QTY.']]];
    const chips = info.filter(x => x[1] !== undefined && x[1] !== '' && x[1] !== null)
      .map(x => `<span class="brg-info"><small>${x[0]}</small>${escapeHtml(String(x[1]).trim())}</span>`).join('');

    const positions = [['DE (drive end)', r['DE BRG NO']], ['NDE (non-drive end)', r['NDE BRG NO']]];
    const bodyRows = positions.map(([label, str]) => {
      const res = brgResolve(str, e.cls);
      if(!String(str || '').trim()) return `<tr><td class="wrap"><strong>${label}</strong></td><td colspan="9" class="lub-sub">No bearing number recorded in the motor register.</td></tr>`;
      const rows = [];   // each: {tokenCell?, html}
      res.forEach(t => {
        const first = rows.length;
        if(t.special){ rows.push(`<td colspan="8" class="lub-sub">Special bearing / pad — not a catalogue bearing, no stock record.</td>`); }
        else {
          t.exact.forEach(it => rows.push(brgLine(it, t.other ? 'From the '+(e.cls==='HT'?'LT':'HT')+' register' : '').replace(/^<tr[^>]*>|<\/tr>$/g, '')));
          t.variants.forEach(it => rows.push(brgLine(it, (t.exact.length ? 'Alternate variant' : 'Same size, different suffix — check suitability') + (t.other ? ' · '+(e.cls==='HT'?'LT':'HT')+' register' : '')).replace(/^<tr[^>]*>|<\/tr>$/g, '')));
          if(rows.length === first) rows.push(`<td colspan="8" class="lub-sub">Not found in the bearing register.</td>`);
        }
        t.count = rows.length - first;
      });
      let k = 0;
      return res.map((t, ti) => {
        return Array.from({length:t.count}, (_, j) => {
          const cells = rows[k++];
          return `<tr class="${j===0 && ti>0 ? 'brg-split' : ''}">` +
            (ti === 0 && j === 0 ? `<td rowspan="${rows.length}" class="wrap brg-pos"><strong>${label}</strong></td>` : '') +
            (j === 0 ? `<td rowspan="${t.count}" class="wrap brg-motor">${escapeHtml(t.token)}</td>` : '') +
            cells + `</tr>`;
        }).join('');
      }).join('');
    }).join('');

    return `
      <div class="lub-eq-pill"><strong>${escapeHtml(e.name)}</strong><small>${escapeHtml(e.cls === 'HT' ? 'HT motor' : 'LT motor')} · ${escapeHtml(String(e.unitTxt||'').trim())}</small></div>
      <div class="brg-info-row">${chips}</div>
      <div class="topscroll"><div class="topscroll-inner"></div></div>
      <div class="table-wrap compact"><table class="dgrid compact">
        <thead><tr><th>Position</th><th class="wrap">Bearing no. in motor data</th><th>Material code</th><th class="wrap">Register designation</th><th class="wrap">Category</th>
          <th>Annual req</th><th class="brg-c">Central store<div class="lub-sub">(SAP)</div></th><th class="brg-c">Workshop<div class="lub-sub">(editable)</div></th><th class="brg-c">Total</th><th>Status</th></tr></thead>
        <tbody>${bodyRows}</tbody></table></div>${legend}`;
  }

  function unitSummaryHtml(list){
    const stockCells = it => `<td class="num brg-c">${brgCentralCell(it)}</td><td class="num brg-c">${brgWorkshopCell(it, true)}</td>
        <td class="num brg-c"><strong class="brg-qty">${brgNum(it.central) + brgNum(it.workshop)}</strong></td><td>${brgBadge(it)}</td>`;
    const body = list.map(e => {
      const lines = [];   // one entry per table row: {pos, html}
      [['DE', e.rec['DE BRG NO']], ['NDE', e.rec['NDE BRG NO']]].forEach(([pos, str]) => {
        if(!String(str || '').trim()){ lines.push({ pos, html:`<td class="lub-sub" colspan="6">No bearing number recorded</td>` }); return; }
        brgResolve(str, e.cls).forEach(t => {
          const tok = `<td class="wrap brg-motor">${escapeHtml(t.token)}</td>`;
          if(t.special){ lines.push({ pos, html: tok + `<td class="lub-sub" colspan="5">Special bearing / pad — no stock record</td>` }); return; }
          const it = t.exact[0] || t.variants[0];
          if(!it){ lines.push({ pos, html: tok + `<td class="lub-sub" colspan="5">Not found in the bearing register</td>` }); return; }
          lines.push({ pos, html: tok + `<td class="wrap"><strong>${escapeHtml(it.desig)}</strong>${t.exact.length ? '' : ' <span class="lub-sub">(similar size — check)</span>'}<div class="lub-sub lub-mono">${escapeHtml(it.code || 'no code')}</div></td>` + stockCells(it) });
        });
      });
      const nPos = { DE: lines.filter(l => l.pos === 'DE').length, NDE: lines.filter(l => l.pos === 'NDE').length };
      const seen = {};
      return lines.map((l, i) => {
        let cells = '';
        if(i === 0) cells += `<td rowspan="${lines.length}" class="wrap brg-eq"><a href="javascript:void(0)" data-pick="${e.id}"><strong>${escapeHtml(e.name)}</strong></a>${e.sub ? `<div class="lub-sub">${escapeHtml(e.sub)}</div>` : ''}</td>`;
        if(!seen[l.pos]){ seen[l.pos] = true; cells += `<td rowspan="${nPos[l.pos]}" class="wrap brg-pos"><strong>${l.pos}</strong></td>`; }
        return `<tr class="${i === 0 ? 'brg-split' : ''}">${cells}${l.html}</tr>`;
      }).join('');
    }).join('');
    return `
      <p class="hint" style="margin:0 0 8px;">Every equipment in this ${BRG.sel.startsWith('HT') ? 'unit' : 'area'} with its DE and NDE bearings and the stock of each.
        <strong>Workshop stock is editable here</strong> (+ / − or click the number; editor sign-in needed). The same bearing is shared by many motors, so a change shows wherever that bearing appears. Click an equipment name for its detailed view.</p>
      <div class="topscroll"><div class="topscroll-inner"></div></div>
      <div class="table-wrap compact"><table class="dgrid compact">
        <thead><tr><th class="wrap">Equipment</th><th>Position</th><th class="wrap">Bearing no. in motor data</th><th class="wrap">Register bearing / material code</th>
          <th class="brg-c">Central store<div class="lub-sub">(SAP)</div></th><th class="brg-c">Workshop<div class="lub-sub">(editable)</div></th><th class="brg-c">Total</th><th>Status</th></tr></thead>
        <tbody>${body}</tbody></table></div>${legend}`;
  }

  /* ============ 2. Bearing Register & Stock ============ */
  function drawRegister(body){
    const all = brgAll();
    const nStat = s => all.filter(it => brgStatus(it) === s).length;
    const q = BRG.q.trim().toLowerCase();
    let rows = all.filter(it =>
      (BRG.type === 'All' || it.type === BRG.type) &&
      (BRG.status === 'All' || brgStatus(it) === BRG.status) &&
      (!q || [it.desig, it.code, it.use, it.area, it.remarks, it.cat].some(v => String(v||'').toLowerCase().includes(q))));
    if(BRG.sort === 'name') rows.sort((a,b) => brgByName(a.desig, b.desig));
    else if(BRG.sort === 'central') rows.sort((a,b) => brgNum(a.central) - brgNum(b.central));
    else rows.sort((a,b) => (a.type === b.type ? 0 : a.type === 'HT' ? -1 : 1) || (a.sr||0) - (b.sr||0));

    const chip = (key, label, n) => `<button class="lub-chip ${key==='nil'?'overdue':key==='low'?'soon':key==='ok'?'ok':''} ${BRG.status===key?'active':''}" data-st="${key}" type="button">${label} <b>${n}</b></button>`;
    const trs = rows.map(it => `<tr data-id="${it.id}" class="${it.isAlt ? 'brg-alt' : ''}">
        <td class="num">${it.type} ${it.sr ?? ''}</td>
        <td class="lub-mono">${escapeHtml(it.code || '—')}${it.code ? '' : '<div class="lub-sub" style="color:#c0392b;">no code</div>'}</td>
        <td class="wrap"><strong>${escapeHtml(it.desig)}</strong>${it.isAlt ? '<div class="lub-sub">Alternate code</div>' : ''}</td>
        <td class="wrap brg-use" title="${escapeHtml(it.use || '')}">${escapeHtml(it.use || '')}${it.area ? `<div class="lub-sub">${escapeHtml(it.area)}</div>` : ''}</td>
        <td class="wrap">${escapeHtml(it.cat || '')}</td>
        <td class="num">${it.pop ?? ''}</td>
        <td class="num">${it.req ?? ''}</td>
        <td class="num brg-c">${brgCentralCell(it)}</td>
        <td class="num brg-c">${brgWorkshopCell(it, true)}</td>
        <td>${brgBadge(it)}</td>
        <td style="white-space:nowrap;"><button class="btn btn-ghost btn-sm" data-edit="${it.id}" type="button">Edit</button>
          <button class="btn btn-danger btn-sm" data-del="${it.id}" type="button" title="Delete this bearing">${ICONS.trash}</button></td></tr>`).join('');

    body.innerHTML = `
      <div class="lub-chips">
        ${chip('All','All bearings',all.length)}${chip('nil','Nil stock',nStat('nil'))}${chip('low','Low',nStat('low'))}${chip('ok','In stock',nStat('ok'))}
      </div>
      <div class="unit-bar">
        <input class="search-input" id="brgQ" placeholder="Search bearing no, material code, equipment, area…" value="${escapeHtml(BRG.q)}" style="min-width:280px;">
        <label>Type</label>
        <select class="sel" id="brgType"><option value="All">HT + LT</option><option value="HT" ${BRG.type==='HT'?'selected':''}>HT motors</option><option value="LT" ${BRG.type==='LT'?'selected':''}>LT motors</option></select>
        <label>Sort</label>
        <select class="sel" id="brgSort"><option value="seq">Sheet order</option><option value="name" ${BRG.sort==='name'?'selected':''}>Bearing no. (A → Z)</option><option value="central" ${BRG.sort==='central'?'selected':''}>Central stock (lowest first)</option></select>
        <span style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;">
          <button class="btn btn-amber btn-sm" id="brgAdd" type="button">${ICONS.plus} Add Bearing</button>
          <button class="btn btn-ghost btn-sm" id="brgXls" type="button">Export Excel</button>
        </span>
      </div>
      <p class="hint" style="margin:0 0 8px;"><strong>${rows.length}</strong> of ${all.length} bearings shown. Workshop stock: use <strong>+ / −</strong> or click the number to type an exact quantity (editor sign-in needed). Central store stock changes only through <em>Update from SAP</em>.</p>
      ${rows.length ? `<div class="topscroll"><div class="topscroll-inner"></div></div>
      <div class="table-wrap compact"><table class="dgrid compact">
        <thead><tr><th>Sr</th><th>Material code</th><th class="wrap">Bearing no.</th><th class="wrap" style="min-width:220px;">Used in</th><th class="wrap">Category</th><th>Popn</th><th>Annual req</th>
          <th class="brg-c">Central store<div class="lub-sub">(from SAP)</div></th><th class="brg-c">Workshop<div class="lub-sub">(manual)</div></th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${trs}</tbody></table></div>` : `<div class="table-wrap"><div class="empty-state">${ICONS.bearing}<h4>No bearings match</h4></div></div>`}`;

    $('#brgQ', body).addEventListener('input', e => {
      BRG.q = e.target.value; const pos = e.target.selectionStart; drawRegister(body);
      const el = $('#brgQ', body); el.focus(); try{ el.setSelectionRange(pos, pos); }catch(_){}
    });
    $('#brgType', body).addEventListener('change', e => { BRG.type = e.target.value; drawRegister(body); });
    $('#brgSort', body).addEventListener('change', e => { BRG.sort = e.target.value; drawRegister(body); });
    $$('.lub-chip', body).forEach(c => c.addEventListener('click', () => { BRG.status = c.dataset.st; drawRegister(body); }));
    $('#brgAdd', body).addEventListener('click', () => requireEdit('add a bearing', () => openBrgItemModal(null)));
    $('#brgXls', body).addEventListener('click', () => brgExportExcel(rows));
    $$('[data-edit]', body).forEach(b => b.addEventListener('click', () => requireEdit('edit this bearing', () => openBrgItemModal(brgFind(b.dataset.edit)))));
    $$('[data-del]', body).forEach(b => b.addEventListener('click', () => requireEdit('delete this bearing', async () => {
      const it = brgFind(b.dataset.del); if(!it) return;
      if(!confirm(`Delete bearing ${it.desig} (${it.code || 'no code'}) from the register?`)) return;
      await cloudDeleteRecord(KEYS_BRG_ITEMS, it.id); toast('Bearing deleted.');
    })));
    brgWireWorkshop(body);
    if(rows.length) wireTopScroll(body);
  }

  /* ============ 3. Update from SAP ============ */
  function sapCfg(){
    return {
      url: (/:8766\/?$/.test(brgStore('brg_sap_url') || '') ? '' : brgStore('brg_sap_url')) || brgStore('lub_sap_url') || BRG_DEFAULT_SAP_URL,   // an old saved :8766 address is ignored   // same helper as the Lubrication page
      plant: brgStore('brg_sap_plant') || BRG_DEFAULT_PLANT,
      sloc: brgStore('brg_sap_sloc') || '',
    };
  }

  /* Work out what would change, without writing anything. */
  function sapPlan(){
    const S = BRG.sap, bySap = new Map();
    const slocFilter = (sapCfg().sloc || '').split(/[,;\s]+/).filter(Boolean).map(s => s.toUpperCase());
    (S.rows || []).forEach(r => {
      if(slocFilter.length && r.sloc && !slocFilter.includes(String(r.sloc).toUpperCase())) return;
      const k = brgNormCode(r.code); if(!k) return;
      bySap.set(k, (bySap.get(k) || 0) + (+r.qty || 0));
    });
    const dupCount = new Map();
    brgAll().forEach(it => { const k = brgNormCode(it.code); if(k) dupCount.set(k, (dupCount.get(k) || 0) + 1); });
    const items = brgAll().slice().sort((a,b) => (a.type === b.type ? 0 : a.type === 'HT' ? -1 : 1) || (a.sr||0) - (b.sr||0)).map(it => {
      const k = brgNormCode(it.code), old = brgQty(it.central);
      if(!k) return { it, old, action:'nocode', why:'No material code in the register' };
      let nw = bySap.has(k) ? bySap.get(k) : (S.zeroMissing ? 0 : null);
      if(nw === null) return { it, old, action:'missing', why:'Not in SAP data — left unchanged' };
      const shared = dupCount.get(k) > 1;
      return { it, old, nw, shared, action: old === nw ? 'same' : 'change', why: shared ? 'Code used on '+dupCount.get(k)+' register rows' : '' };
    });
    return { items, bySap };
  }

  function drawSap(body){
    const S = BRG.sap, cfg = sapCfg();
    const sapDates = brgAll().filter(it => /^SAP/i.test(it.centralSrc || '') && it.centralAsOf).map(it => it.centralAsOf).sort();
    const last = sapDates.length ? sapDates[sapDates.length-1] : null;
    const withCode = new Set(brgAll().map(it => brgNormCode(it.code)).filter(Boolean)).size;

    let previewHtml = '';
    if(S.err) previewHtml = `<p class="hint" style="color:#ff6b6b;">${S.err}</p>`;
    if(S.busy) previewHtml = '<p class="hint">Running the stock report in SAP — this can take a minute. Please do not touch the SAP window.</p>';
    if(S.rows && !S.busy){
      const plan = sapPlan();
      const cnt = a => plan.items.filter(i => i.action === a).length;
      const label = { change:'Update', same:'No change', missing:'Not in SAP data', nocode:'No material code' };
      const warn = (S.warnings || []).map(w => `<li>${escapeHtml(w)}</li>`).join('');
      previewHtml = `
        ${warn ? `<div class="hint" style="color:#f5b041;"><strong>Notes:</strong><ul style="margin:4px 0 8px 18px;">${warn}</ul></div>` : ''}
        <p><strong>${S.rows.length}</strong> SAP stock rows read (${escapeHtml(S.source)}) · <strong>${cnt('change')}</strong> to update · <strong>${cnt('same')}</strong> unchanged ·
          <strong>${cnt('missing')}</strong> not in SAP data · <strong>${cnt('nocode')}</strong> without material code</p>
        <div class="table-wrap" style="max-height:380px;overflow:auto;"><table class="dgrid compact"><thead><tr>
          <th>Type</th><th>Material code</th><th class="wrap">Bearing no.</th><th class="brg-c">Central store now</th><th>SAP stock</th><th>Result</th></tr></thead><tbody>
          ${plan.items.map(i => `<tr class="${i.action === 'change' ? 'brg-chg' : ''}"><td>${i.it.type}</td><td class="lub-mono">${escapeHtml(i.it.code || '—')}</td>
            <td class="wrap"><strong>${escapeHtml(i.it.desig)}</strong></td><td class="num">${i.old ?? '—'}</td>
            <td class="num"><strong>${i.nw === undefined ? '—' : i.nw}</strong></td>
            <td class="wrap">${label[i.action]}${i.why ? `<div class="lub-sub">${escapeHtml(i.why)}</div>` : ''}</td></tr>`).join('')}
          </tbody></table></div>
        <div style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;">
          <button class="btn btn-amber" id="sapApply" type="button">Apply to central-store stock</button>
          <button class="btn btn-ghost" id="sapClear" type="button">Discard</button></div>`;
    }

    body.innerHTML = `
      <div class="form-card">
        <h3 style="margin-top:0;">Update central-store stock from SAP</h3>
        <p class="hint">Only the <strong>central store</strong> quantity is updated (matched by SAP material code — ${withCode} different codes in the register). Workshop stock is never touched; change it by hand in
          <em>Bearing Register &amp; Stock</em>. Nothing is saved until you press <em>Apply</em>.${last ? ` Last SAP update: <strong>${brgFmt(last)}</strong>.` : ' No SAP update has been applied yet — figures shown are from the Excel sheets (April 2023).'}</p>

        <h4 style="margin:14px 0 6px;">Option A — Read directly from SAP</h4>
        <p class="hint" style="margin-top:0;">Uses the same <strong>sap_bridge.py</strong> helper as the Lubrication page — start it on the PC where SAP GUI is open and logged in. It runs MB52 (display only) and returns the <em>Unrestricted</em> stock of each material code. Enter the <strong>Plant</strong> and the central store <strong>storage location</strong>.</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;">
          <div style="flex:1;min-width:200px;"><label>SAP helper address</label><input class="search-input" id="sapUrl" value="${escapeHtml(cfg.url)}" style="width:100%;"></div>
          <div><label>Plant</label><input class="search-input" id="sapPlant" value="${escapeHtml(cfg.plant)}" placeholder="1006" style="width:110px;"></div>
          <div><label>Central store location(s)</label><input class="search-input" id="sapSloc" value="${escapeHtml(cfg.sloc)}" placeholder="e.g. 0001, 0002" style="width:170px;"></div>
          <button class="btn btn-teal" id="sapGo" type="button" ${S.busy ? 'disabled' : ''}>${S.busy ? 'Reading SAP…' : 'Fetch stock from SAP'}</button>
        </div>

        <h4 style="margin:18px 0 6px;">Option B — Upload a SAP stock export</h4>
        <p class="hint" style="margin-top:0;">In SAP run <strong>MB52</strong> (or MMBE) for the central store, export to Excel/CSV, and choose the file here. Needs a <em>Material</em> column and an <em>Unrestricted</em> (or Quantity) column; a <em>Storage Location</em> column is used with the filter above if present.</p>
        <input type="file" id="sapFile" accept=".xlsx,.xls,.csv,.txt">
        <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-weight:400;">
          <input type="checkbox" id="sapZero" ${S.zeroMissing ? 'checked' : ''}> Register materials that are missing from the SAP data have zero stock (use only if the file covers the whole central store)</label>
      </div>
      <div id="sapOut" style="margin-top:14px;">${previewHtml}</div>`;

    const saveCfg = () => {
      brgStore('brg_sap_url', $('#sapUrl', body).value.trim());
      brgStore('brg_sap_plant', $('#sapPlant', body).value.trim());
      brgStore('brg_sap_sloc', $('#sapSloc', body).value.trim());
    };
    ['sapUrl','sapPlant','sapSloc'].forEach(id => $('#'+id, body).addEventListener('change', () => { saveCfg(); if(BRG.sap.rows) drawSap(body); }));
    $('#sapZero', body).addEventListener('change', e => { BRG.sap.zeroMissing = e.target.checked; if(BRG.sap.rows) drawSap(body); });

    $('#sapGo', body).addEventListener('click', async () => {
      saveCfg();
      const c = sapCfg();
      const codes = [...new Set(brgAll().map(it => String(it.code || '').replace(/\s+/g,'')).filter(Boolean))];
      BRG.sap.busy = true; BRG.sap.err = ''; BRG.sap.rows = null; drawSap(body);
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5 * 60 * 1000);
      try{
        const res = await fetch(c.url.replace(/\/+$/, '') + '/sap/stock', {
          method:'POST', headers:{ 'Content-Type':'application/json' }, signal: ctl.signal,
          body: JSON.stringify({ codes, plant: c.plant, sloc: c.sloc }) });
        const r = await res.json();
        if(!r.ok) throw new Error(r.error || 'SAP helper returned an error');
        BRG.sap.rows = (r.rows || []).map(x => ({ code:x.code, qty:x.qty, sloc:x.sloc }));
        BRG.sap.warnings = r.warnings || []; BRG.sap.source = 'SAP helper · ' + brgFmt(brgToday());
      }catch(e){
        const offline = e.name === 'TypeError' || e.name === 'AbortError';
        BRG.sap.err = offline ? 'Cannot reach the SAP helper at ' + escapeHtml(c.url) + '. Start <strong>sap_bridge.py</strong> on the PC with SAP GUI, or use Option B (upload an export).' : escapeHtml(e.message);
      }finally{ clearTimeout(timer); BRG.sap.busy = false; if(BRG.mode === 'sap') drawSap($('#brgBody')); }
    });

    $('#sapFile', body).addEventListener('change', async e => {
      const f = e.target.files[0]; if(!f) return;
      BRG.sap.err = ''; BRG.sap.rows = null;
      try{
        if(typeof XLSX === 'undefined') throw new Error('Excel reader not loaded — check your internet connection.');
        const wb = XLSX.read(await f.arrayBuffer(), { type:'array' });
        const parsed = brgParseSapSheet(wb);
        BRG.sap.rows = parsed.rows; BRG.sap.warnings = parsed.warnings; BRG.sap.source = 'file ' + f.name;
      }catch(err){ BRG.sap.err = escapeHtml(err.message || String(err)); }
      drawSap(body);
    });

    const apply = $('#sapApply', body), clear = $('#sapClear', body);
    if(clear) clear.addEventListener('click', () => { BRG.sap.rows = null; BRG.sap.err = ''; drawSap(body); });
    if(apply) apply.addEventListener('click', () => requireEdit('update stock from SAP', async () => {
      const plan = sapPlan();
      const touch = plan.items.filter(i => i.action === 'change' || i.action === 'same');
      if(!touch.length){ toast('Nothing to update.'); return; }
      const src = /^SAP helper/.test(BRG.sap.source) ? 'SAP · stock report' : 'SAP · MB52 export';
      const today = brgToday();
      apply.disabled = true; apply.textContent = 'Saving…';
      try{
        for(let i = 0; i < touch.length; i += 400){
          const batch = cloudDb.batch();
          touch.slice(i, i+400).forEach(t => batch.set(cloudDb.collection(KEYS_BRG_ITEMS).doc(t.it.id),
            { central: t.nw, centralAsOf: today, centralSrc: src }, { merge:true }));
          await batch.commit();
        }
        const n = touch.filter(t => t.action === 'change').length;
        BRG.sap.rows = null;
        toast(`SAP update applied: ${n} bearing${n === 1 ? '' : 's'} changed, ${touch.length - n} confirmed unchanged.`);
        render();
      }catch(e){ console.error(e); toast('Could not save the SAP update — please try again.', true); apply.disabled = false; apply.textContent = 'Apply to central-store stock'; }
    }));
  }

  draw(BRG.mode);
}

/* Read a SAP stock export (MB52 / MMBE / any list with Material + quantity columns). */
function brgParseSapSheet(wb){
  const warnings = [];
  for(const name of wb.SheetNames){
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[name], { header:1, raw:true, defval:'' });
    let h = -1, cMat = -1, cQty = -1, cSloc = -1, cPlant = -1;
    for(let i = 0; i < Math.min(aoa.length, 40) && h < 0; i++){
      const cells = aoa[i].map(c => String(c).trim());
      const m = cells.findIndex(c => /^material(\s*(no\.?|number|code))?$/i.test(c));
      if(m < 0) continue;
      let q = cells.findIndex(c => /unrestr/i.test(c));
      if(q < 0) q = cells.findIndex(c => /^(qty|quantity|stock|total stock)/i.test(c));
      if(q < 0) continue;
      h = i; cMat = m; cQty = q;
      cSloc = cells.findIndex(c => /stor.*loc|^sloc/i.test(c));
      cPlant = cells.findIndex(c => /^plant$/i.test(c));
    }
    if(h < 0) continue;
    const num = v => { if(typeof v === 'number') return v; let s = String(v).replace(/[,\s]/g, ''); const neg = /-$/.test(s); s = s.replace(/-$/, ''); const n = parseFloat(s); return isNaN(n) ? 0 : (neg ? -n : n); };
    const rows = [];
    for(let i = h + 1; i < aoa.length; i++){
      const r = aoa[i], code = String(r[cMat] || '').trim();
      if(!code) continue;
      rows.push({ code, qty: num(r[cQty]), sloc: cSloc >= 0 ? String(r[cSloc]).trim() : '', plant: cPlant >= 0 ? String(r[cPlant]).trim() : '' });
    }
    if(!rows.length) continue;
    if(cSloc < 0) warnings.push('No Storage Location column found — all rows in the file are counted.');
    return { rows, warnings };
  }
  throw new Error('Could not find a "Material" column together with an "Unrestricted" or "Quantity" column in this file.');
}

/* ---------------- Add / edit a bearing item ---------------- */
function openBrgItemModal(it){
  const isNew = !it; it = it || { type:'HT' };
  const f = (id, label, val, extra='') => `<div><label>${label}</label><input class="field" id="${id}" value="${escapeHtml(val ?? '')}" ${extra}></div>`;
  openModal({
    title: isNew ? 'Add bearing' : 'Edit bearing — ' + escapeHtml(it.desig),
    wide: true,
    bodyHtml: `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;">
      <div><label>Motor type</label><select class="sel" id="bType" style="width:100%;"><option value="HT" ${it.type==='HT'?'selected':''}>HT motors</option><option value="LT" ${it.type==='LT'?'selected':''}>LT motors</option></select></div>
      ${f('bDesig','Bearing no. *', it.desig)}
      ${f('bCode','SAP material code', it.code, 'placeholder="needed for SAP update"')}
      ${f('bCat','Category (A1HS, A1LS, A2, B, C)', it.cat)}
      ${f('bPop','Population in equipment', it.pop, 'type="number" min="0"')}
      ${f('bReq','Annual requirement', it.req, 'type="number" min="0"')}
      ${isNew ? f('bWs','Workshop stock now', it.workshop, 'type="number" min="0"') : ''}
      <div style="grid-column:1/-1;"><label>Equipment of use</label><input class="field" id="bUse" value="${escapeHtml(it.use ?? '')}"></div>
      <div style="grid-column:1/-1;"><label>Area / stage</label><input class="field" id="bArea" value="${escapeHtml(it.area ?? '')}"></div>
      <div style="grid-column:1/-1;"><label>Remarks</label><input class="field" id="bRem" value="${escapeHtml(it.remarks ?? '')}"></div>
    </div>${isNew ? '<p class="hint">Central-store stock for a new bearing is filled in by the next SAP update.</p>' : ''}`,
    onSubmit: async ov => {
      const g = id => $('#'+id, ov).value.trim();
      const n = id => { const v = g(id); return v === '' ? null : Math.max(0, parseInt(v, 10) || 0); };
      if(!g('bDesig')){ toast('Enter the bearing number.', true); return false; }
      const fields = { type:g('bType'), desig:g('bDesig'), code:g('bCode').replace(/\s+/g,''), cat:g('bCat'), pop:n('bPop'), req:n('bReq'),
                       use:g('bUse'), area:g('bArea'), remarks:g('bRem') };
      if(isNew){
        const sr = Math.max(0, ...brgAll().filter(x => x.type === fields.type).map(x => x.sr || 0)) + 1;
        await cloudAddRecord(KEYS_BRG_ITEMS, { ...fields, sr, isAlt:false, parentSr:null, central:null, workshop:n('bWs'), workshopAsOf: brgToday() });
      } else await cloudUpdateRecord(KEYS_BRG_ITEMS, it.id, fields);
      toast('Bearing saved.');
      return true;
    }
  });
}

/* ---------------- Set workshop stock by hand ---------------- */
function openWorkshopModal(it){
  if(!it) return;
  openModal({
    title: `Workshop stock — ${escapeHtml(it.desig)}`,
    bodyHtml: `<p class="hint" style="margin-top:0;">${escapeHtml(it.code || 'no material code')} · Central store: <strong>${brgQty(it.central) ?? '—'}</strong></p>
      <label>Bearings in workshop now</label>
      <input class="field" id="wsQty" type="number" min="0" value="${brgQty(it.workshop) ?? ''}" style="max-width:180px;">`,
    submitLabel: 'Save',
    onMount: ov => { const el = $('#wsQty', ov); el.focus(); el.select(); },
    onSubmit: async ov => {
      const v = $('#wsQty', ov).value.trim();
      if(v === '' || isNaN(+v) || +v < 0){ toast('Enter a quantity of 0 or more.', true); return false; }
      await cloudUpdateRecord(KEYS_BRG_ITEMS, it.id, { workshop: Math.round(+v), workshopAsOf: brgToday() });
      toast('Workshop stock updated.');
      return true;
    }
  });
}

/* ---------------- Excel export of the register (as currently filtered) ---------------- */
function brgExportExcel(rows){
  if(typeof XLSX === 'undefined'){ toast('Excel library not loaded — check your internet connection.', true); return; }
  const head = ['Type','Sr','Material code','Bearing no.','Equipment of use','Area / stage','Category','Population','Annual requirement','Central store','Central store as on','Central store source','Workshop','Workshop as on','Status','Remarks'];
  const data = rows.map(it => [it.type, it.sr, it.code, it.desig, it.use, it.area, it.cat, it.pop, it.req, brgQty(it.central), brgFmt(it.centralAsOf), it.centralSrc || '',
    brgQty(it.workshop), brgFmt(it.workshopAsOf), BRG_STATUS_LABEL[brgStatus(it)], it.remarks || '']);
  const ws = XLSX.utils.aoa_to_sheet([head, ...data]);
  ws['!cols'] = [6,5,14,16,60,30,22,10,10,10,12,14,10,12,9,30].map(w => ({ wch:w }));
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Bearings');
  XLSX.writeFile(wb, 'Bearing_Stock_' + brgToday() + '.xlsx');
}


/* ---------------- Unit-wise bearing stock export (Excel / PDF) - overhauling preparedness ----------------
   Detail  : one line per equipment x position (DE / NDE) x bearing, with stock and a Ready / Short flag.
             Each motor needs 1 bearing per position; Ready = total stock (central + workshop) is at least 1.
   Summary : one line per bearing for the whole unit - how many bearings the unit's motors need in total
             (1 per motor position) against the total stock. Shortfall = needed - stock.
   Stock is as on the day of download (central store = last SAP update, workshop = manual entry). */
function brgUnitData(sel){
  const [cls, unit] = String(sel).split('|');
  const list = brgEquipList(sel);
  const detail = [], need = new Map();
  list.forEach(e => {
    [['DE', e.rec['DE BRG NO']], ['NDE', e.rec['NDE BRG NO']]].forEach(([pos, str]) => {
      if(!String(str || '').trim()){ detail.push({ eq:e.name, sub:e.sub, pos, motorNo:'', desig:'No bearing no. recorded', code:'', cat:'', req:null, central:null, workshop:null, total:null, status:'—', note:'' }); return; }
      brgResolve(str, e.cls).forEach(t => {
        if(t.special){ detail.push({ eq:e.name, sub:e.sub, pos, motorNo:t.token, desig:'Special bearing / pad', code:'', cat:'', req:null, central:null, workshop:null, total:null, status:'—', note:'No stock record' }); return; }
        const it = t.exact[0] || t.variants[0];
        if(!it){ detail.push({ eq:e.name, sub:e.sub, pos, motorNo:t.token, desig:'Not found in register', code:'', cat:'', req:null, central:null, workshop:null, total:null, status:'—', note:'' }); return; }
        const total = brgNum(it.central) + brgNum(it.workshop);
        detail.push({ eq:e.name, sub:e.sub, pos, motorNo:t.token, desig:it.desig, code:it.code || '', cat:it.cat || '', req:it.req ?? null,
          central:brgNum(it.central), workshop:brgNum(it.workshop), total, status: total >= 1 ? 'Ready' : 'Short', note: t.exact.length ? '' : 'Similar size - check suitability' });
        if(!need.has(it.id)) need.set(it.id, { it, motors:new Set(), qty:0 });
        const n = need.get(it.id); n.motors.add(e.id); n.qty += 1;
      });
    });
  });
  const summary = Array.from(need.values()).map(n => {
    const central = brgNum(n.it.central), workshop = brgNum(n.it.workshop), total = central + workshop;
    return { desig:n.it.desig, code:n.it.code || '', cat:n.it.cat || '', motors:n.motors.size, needed:n.qty, central, workshop, total,
             short: Math.max(0, n.qty - total), status: total >= n.qty ? 'Ready' : 'Short' };
  }).sort((a, b) => (a.status === b.status ? 0 : a.status === 'Short' ? -1 : 1) || brgByName(a.desig, b.desig));
  const title = (cls === 'HT' ? 'HT motors - ' : 'LT motors - ') + unit;
  return { title, cls, unit, motors:list.length, detail, summary };
}

function brgExportUnitExcel(sel){
  if(typeof XLSX === 'undefined'){ toast('Excel library not loaded — check your internet connection.', true); return; }
  const d = brgUnitData(sel);
  if(!d.motors){ toast('No motors found for this selection.', true); return; }
  const sh = [['Bearing stock for overhauling preparedness - ' + d.title], ['Stock as on ' + brgFmt(brgToday()) + '  |  Central store = last SAP update, Workshop = manual entry  |  Each motor needs 1 bearing per DE / NDE position'], [],
    ['Equipment','Details','Position','Bearing no. in motor data','Register bearing','Material code','Category','Annual req','Central store','Workshop','Total','Status','Remarks']];
  d.detail.forEach(r => sh.push([r.eq, r.sub, r.pos, r.motorNo, r.desig, r.code, r.cat, r.req, r.central, r.workshop, r.total, r.status, r.note]));
  const ws1 = XLSX.utils.aoa_to_sheet(sh);
  ws1['!cols'] = [34,22,9,26,22,15,10,10,12,10,8,9,30].map(w => ({ wch:w }));
  const ss = [['Bearing requirement vs stock - ' + d.title + ' (' + d.motors + ' motors)'], ['Needed = 1 bearing per motor position (DE / NDE). Shortfall = needed minus total stock.'], [],
    ['Bearing no.','Material code','Category','Motors using it','Needed for 1 overhaul round','Central store','Workshop','Total stock','Shortfall','Status']];
  d.summary.forEach(r => ss.push([r.desig, r.code, r.cat, r.motors, r.needed, r.central, r.workshop, r.total, r.short, r.status]));
  const ws2 = XLSX.utils.aoa_to_sheet(ss);
  ws2['!cols'] = [22,15,10,14,18,12,10,12,10,9].map(w => ({ wch:w }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws2, 'Summary');
  XLSX.utils.book_append_sheet(wb, ws1, 'Equipment-wise');
  XLSX.writeFile(wb, 'Bearing_Stock_' + d.title.replace(/[^A-Za-z0-9]+/g, '_') + '_' + brgToday() + '.xlsx');
}

function brgExportUnitPdf(sel){
  const jsPDFCtor = window.jspdf && window.jspdf.jsPDF;
  if(!jsPDFCtor){ toast('PDF library not loaded — check your internet connection.', true); return; }
  const d = brgUnitData(sel);
  if(!d.motors){ toast('No motors found for this selection.', true); return; }
  const doc = new jsPDFCtor({ orientation:'landscape', unit:'mm', format:'a4' });
  if(typeof doc.autoTable !== 'function'){ toast('PDF table library not loaded — check your internet connection.', true); return; }
  doc.setFontSize(14); doc.text('Bearing stock for overhauling preparedness - ' + d.title, 14, 14);
  doc.setFontSize(8.5); doc.setTextColor(90);
  doc.text('Stock as on ' + brgFmt(brgToday()) + '  |  Central store = last SAP update, Workshop = manual entry  |  ' + d.motors + ' motors  |  Each motor needs 1 bearing per DE / NDE position', 14, 19);
  doc.setTextColor(0);
  const tint = data => {
    if(data.section !== 'body') return;
    const last = data.row.raw[data.row.raw.length - (data.table.__sum ? 1 : 2)];
    if(last === 'Short'){ data.cell.styles.textColor = [192,57,43]; data.cell.styles.fontStyle = 'bold'; }
    else if(last === 'Ready'){ data.cell.styles.textColor = [18,121,74]; }
  };
  const common = { theme:'grid', styles:{ fontSize:8, cellPadding:1.6, lineWidth:0.3, lineColor:[110,125,155], halign:'left', valign:'middle' },
    headStyles:{ fillColor:[17,52,120], textColor:255, halign:'center', lineWidth:0.3, lineColor:[110,125,155] } };

  doc.setFontSize(11); doc.text('1. Requirement vs stock (whole unit)', 14, 26);
  doc.autoTable({ ...common, startY:28,
    head:[['Bearing no.','Material code','Cat.','Motors using it','Needed (1 round)','Central store','Workshop','Total stock','Shortfall','Status']],
    body:d.summary.map(r => [r.desig, r.code, r.cat, r.motors, r.needed, r.central, r.workshop, r.total, r.short, r.status]),
    columnStyles:{ 3:{halign:'center'},4:{halign:'center'},5:{halign:'center'},6:{halign:'center'},7:{halign:'center'},8:{halign:'center'},9:{halign:'center'} },
    didParseCell: data => { data.table.__sum = true; tint(data); } });

  doc.addPage();
  doc.setFontSize(11); doc.text('2. Equipment-wise bearings and stock', 14, 14);
  doc.autoTable({ ...common, startY:17,
    head:[['Equipment','Pos.','Bearing no. in motor data','Register bearing','Material code','Req','Central store','Workshop','Total','Status','Remarks']],
    body:d.detail.map(r => [r.eq + (r.sub ? '\n' + r.sub : ''), r.pos, r.motorNo, r.desig, r.code, r.req ?? '', r.central ?? '', r.workshop ?? '', r.total ?? '', r.status, r.note]),
    columnStyles:{ 1:{halign:'center'},5:{halign:'center'},6:{halign:'center'},7:{halign:'center'},8:{halign:'center'},9:{halign:'center'} },
    didParseCell: data => { data.table.__sum = false; tint(data); } });
  const pages = doc.getNumberOfPages();
  for(let i = 1; i <= pages; i++){ doc.setPage(i); doc.setFontSize(8); doc.setTextColor(120); doc.text('Page ' + i + ' of ' + pages, 283, 205, { align:'right' }); }
  doc.save('Bearing_Stock_' + d.title.replace(/[^A-Za-z0-9]+/g, '_') + '_' + brgToday() + '.pdf');
}

/* Dashboard card text (reads the cache only, so the dashboard doesn't open an extra listener) */
function brgDashSummary(){
  const arr = CLOUD_CACHE[KEYS_BRG_ITEMS];
  if(!arr) return 'HT & LT bearing stock';
  return `${arr.length} bearings · ${arr.filter(it => brgStatus(it) === 'nil').length} nil stock`;
}
