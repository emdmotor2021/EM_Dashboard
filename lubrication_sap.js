/* ============================================================
   Lubrication Details — "Update from SAP"
   The browser cannot talk to SAP itself. It calls a small helper program
   (sap_bridge.py) that runs on the PC where SAP GUI is open and logged in.
   The helper runs IW38 (status WOCO, chosen date range) and returns the
   orders; this file matches them to the equipment register and saves them
   into each equipment's history.

   Matching rules
   1. Order's Functional Location == equipment's funcLoc  (spaces/case ignored)
   2. Order number already in that equipment's history      -> skipped (no duplicates)
   3. A planned entry (date but NO order no.) within 21 days -> that entry is
      completed with the real SAP date + order no. (instead of adding a 2nd entry)
   4. Otherwise                                             -> a new entry is added
   ============================================================ */

const LUB_SAP_DEFAULT_URL = 'http://localhost:8765';
const LUB_SAP_FILL_WINDOW_DAYS = 21;

function lubSapStore(k, v){
  try{ if(v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); }catch(e){}
  return null;
}
const lubSapNorm = s => String(s || '').replace(/\s+/g, '').toUpperCase();

function lubSapActivity(rec, desc){
  if(/oil/i.test(desc || '')) return 'Oil Filling / Checking';
  if(/greas/i.test(desc || '')) return 'Greasing';
  return (typeof lubDefaultActivity === 'function') ? lubDefaultActivity(rec) : 'Greasing';
}

/* Work out what would change, without writing anything. */
function lubSapBuildPlan(rows){
  const all = lubAll();
  const byFloc = new Map();
  all.forEach(r => {
    const k = lubSapNorm(r.funcLoc); if(!k) return;
    if(!byFloc.has(k)) byFloc.set(k, []);
    byFloc.get(k).push(r);
  });
  const work = new Map();                       // rec.id -> working copy of history
  const histOf = r => { if(!work.has(r.id)) work.set(r.id, (r.history || []).map(e => ({...e}))); return work.get(r.id); };

  const items = [];                             // one line per SAP order, for the preview table
  const sorted = rows.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  sorted.forEach(row => {
    let cands = byFloc.get(lubSapNorm(row.funcLoc)) || [];
    if(cands.length > 1){
      const exact = cands.filter(r => lubSapNorm(r.description) === lubSapNorm(row.desc));
      cands = exact.length === 1 ? exact : [];
      if(!cands.length){ items.push({row, action:'unmatched', why:'Several equipment share this functional location'}); return; }
    }
    if(!cands.length){ items.push({row, action:'unmatched', why:'No equipment with this functional location'}); return; }
    const rec = cands[0], hist = histOf(rec);
    if(!row.date){ items.push({row, rec, action:'unmatched', why:'No date in SAP row'}); return; }
    if(hist.some(e => e.o && String(e.o) === String(row.order))){ items.push({row, rec, action:'dup', why:'Order already recorded'}); return; }

    const entry = { d: row.date, a: lubSapActivity(rec, row.desc), o: String(row.order), r: 'SAP IW38 · WOCO' };
    // closest planned (no order no.) entry within the window
    let best = -1, bestGap = 1e9;
    hist.forEach((e, i) => {
      if(e.o || !e.d) return;
      const gap = Math.abs(lubDiffDays(e.d, row.date));
      if(gap <= LUB_SAP_FILL_WINDOW_DAYS && gap < bestGap){ best = i; bestGap = gap; }
    });
    if(best >= 0){ hist[best] = { ...hist[best], ...entry }; items.push({row, rec, action:'fill', why:'Completes a planned entry' }); }
    else { hist.push(entry); items.push({row, rec, action:'add', why:'New entry'}); }
  });
  const changed = new Map();
  items.forEach(it => { if(it.action === 'add' || it.action === 'fill') changed.set(it.rec.id, work.get(it.rec.id)); });
  return { items, changed };
}

async function lubSapCall(base, path, body){
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5 * 60 * 1000);
  try{
    const res = await fetch(base.replace(/\/+$/, '') + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    return await res.json();
  } finally { clearTimeout(timer); }
}

function openLubSapModal(){
  const today = lubToday();
  const last = lubSapStore('lub_sap_last');
  const from0 = last || lubAddDays(today, -90);
  const base0 = lubSapStore('lub_sap_url') || LUB_SAP_DEFAULT_URL;
  let rows = null;

  openModal({
    title: 'Update Lubrication Data from SAP (IW38 · WOCO)',
    submitLabel: 'Apply to Lubrication Data',
    wide: true,
    bodyHtml: `
      <p class="hint" style="margin-top:0;">Needs <strong>sap_bridge.py</strong> running on the PC where SAP GUI is open and logged in.
        It runs IW38 for orders with status <strong>WOCO</strong> in the date range below. Nothing is saved until you press <em>Apply</em>.</p>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;">
        <div><label>From date</label><input type="date" class="search-input" id="sapFrom" value="${from0}"></div>
        <div><label>To date</label><input type="date" class="search-input" id="sapTo" value="${today}"></div>
        <div style="flex:1;min-width:200px;"><label>SAP helper address</label><input class="search-input" id="sapUrl" value="${escapeHtml(base0)}" style="width:100%;"></div>
        <button class="btn btn-teal" id="sapGo" type="button">Fetch from SAP</button>
      </div>
      <div id="sapOut" style="margin-top:14px;"></div>`,
    onSubmit: async (ov) => {
      if(!isEditor){ requireEdit('update from SAP', () => {}); return false; }
      if(!rows){ toast('Fetch the data from SAP first.', true); return false; }
      const plan = lubSapBuildPlan(rows);           // re-plan on the latest data, in case someone edited meanwhile
      if(!plan.changed.size){ toast('Nothing new to add.'); return false; }
      for(const [id, hist] of plan.changed) await lubWriteHistory(id, hist);
      const n = plan.items.filter(i => i.action === 'add' || i.action === 'fill').length;
      lubSapStore('lub_sap_url', $('#sapUrl', ov).value.trim());
      lubSapStore('lub_sap_last', $('#sapTo', ov).value);
      toast(`SAP update applied: ${n} lubrication entr${n === 1 ? 'y' : 'ies'} on ${plan.changed.size} equipment.`);
      render();
      return true;
    }
  });

  // modal was just appended to <body>; find it and wire the Fetch button
  const ov = Array.from(document.querySelectorAll('.modal-overlay')).pop();
  const out = $('#sapOut', ov), go = $('#sapGo', ov);
  go.addEventListener('click', async () => {
    const from = $('#sapFrom', ov).value, to = $('#sapTo', ov).value, base = $('#sapUrl', ov).value.trim();
    if(!from || !to || from > to){ toast('Choose a valid date range.', true); return; }
    rows = null; go.disabled = true; go.textContent = 'Reading SAP…';
    out.innerHTML = '<p class="hint">Running IW38 in SAP — this can take a minute. Please do not touch the SAP window.</p>';
    try{
      const r = await lubSapCall(base, '/sap/orders', { from, to, status: 'WOCO' });
      if(!r.ok) throw new Error(r.error || 'SAP helper returned an error');
      rows = r.rows || [];
      const plan = lubSapBuildPlan(rows);
      const cnt = a => plan.items.filter(i => i.action === a).length;
      const label = { add:'Add', fill:'Complete planned', dup:'Skip (already there)', unmatched:'Not matched' };
      const warn = (r.warnings || []).map(w => `<li>${escapeHtml(w)}</li>`).join('');
      out.innerHTML = `
        ${warn ? `<div class="hint" style="color:#f5b041;"><strong>SAP helper notes:</strong><ul style="margin:4px 0 8px 18px;">${warn}</ul></div>` : ''}
        <p><strong>${rows.length}</strong> WOCO orders from SAP · <strong>${cnt('add')}</strong> new · <strong>${cnt('fill')}</strong> complete a planned date ·
          <strong>${cnt('dup')}</strong> already recorded · <strong>${cnt('unmatched')}</strong> not matched</p>
        ${plan.items.length ? `<div class="table-wrap" style="max-height:340px;overflow:auto;"><table class="data-table"><thead><tr>
          <th>Date</th><th>Order</th><th>SAP description</th><th>Functional location</th><th>Equipment (register)</th><th>Result</th></tr></thead><tbody>
          ${plan.items.slice(0, 500).map(i => `<tr><td>${lubFmt(i.row.date)}</td><td>${escapeHtml(i.row.order)}</td><td>${escapeHtml(i.row.desc || '')}</td>
            <td>${escapeHtml(i.row.funcLoc || '')}</td><td>${i.rec ? escapeHtml(i.rec.description) : '—'}</td>
            <td>${label[i.action]}${i.action === 'unmatched' ? ' — ' + escapeHtml(i.why) : ''}</td></tr>`).join('')}
          </tbody></table></div>` : '<p class="hint">SAP returned no WOCO orders for this period.</p>'}`;
    }catch(e){
      const offline = e.name === 'TypeError' || e.name === 'AbortError';
      out.innerHTML = `<p class="hint" style="color:#ff6b6b;">${offline
        ? 'Cannot reach the SAP helper at ' + escapeHtml(base) + '. Start <strong>sap_bridge.py</strong> on the PC with SAP GUI, then try again.'
        : escapeHtml(e.message)}</p>`;
    }finally{ go.disabled = false; go.textContent = 'Fetch from SAP'; }
  });
}
