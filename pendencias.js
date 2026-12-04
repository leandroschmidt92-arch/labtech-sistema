// ════════════════════════════════════════════════════════════════
// PENDÊNCIAS MISTAS / COMPLEXAS (STATE, DRAG & DROP E MULTIPLAYER REALTIME)
// Mesmo padrão da aba "Planejamento do Dia", em namespace próprio
// para não conflitar com _fluxolabPlanejamentoState.
// ════════════════════════════════════════════════════════════════
var _fluxolabPendenciasState = typeof _fluxolabPendenciasState !== 'undefined' ? _fluxolabPendenciasState : { mistas: [], complexas: [], termicas: [] };
var _fluxolabPendLoaded = typeof _fluxolabPendLoaded !== 'undefined' ? _fluxolabPendLoaded : false;
var _pendSyncChannel = typeof _pendSyncChannel !== 'undefined' ? _pendSyncChannel : null;

// Sort state persisted in localStorage for page-reload survival
(function _pendRestoreSortState() {
  try {
    const saved = JSON.parse(localStorage.getItem('fluxolabPendSortState') || '{}');
    if (typeof _pendMediaSortDir === 'undefined')
      _pendMediaSortDir  = { mistas: saved.mistas?.mediaDir  || null, complexas: saved.complexas?.mediaDir  || null, termicas: saved.termicas?.mediaDir  || null };
    if (typeof _pendAbertoSortDir === 'undefined')
      _pendAbertoSortDir = { mistas: saved.mistas?.abertoDir || null, complexas: saved.complexas?.abertoDir || null, termicas: saved.termicas?.abertoDir || null };
    if (typeof _pendActiveSortCol === 'undefined')
      _pendActiveSortCol = { mistas: saved.mistas?.activeCol || null, complexas: saved.complexas?.activeCol || null, termicas: saved.termicas?.activeCol || null };
  } catch(e) {
    if (typeof _pendMediaSortDir  === 'undefined') _pendMediaSortDir  = { mistas: null, complexas: null, termicas: null };
    if (typeof _pendAbertoSortDir === 'undefined') _pendAbertoSortDir = { mistas: null, complexas: null, termicas: null };
    if (typeof _pendActiveSortCol === 'undefined') _pendActiveSortCol = { mistas: null, complexas: null, termicas: null };
  }
})();

var _pendExpandedRows = typeof _pendExpandedRows !== 'undefined' ? _pendExpandedRows : {};
var _pendViewStateSaveTimer = typeof _pendViewStateSaveTimer !== 'undefined' ? _pendViewStateSaveTimer : null;
var _pendViewStateSyncRegistered = typeof _pendViewStateSyncRegistered !== 'undefined' ? _pendViewStateSyncRegistered : false;

// Mínimo de linhas: a tabela agora cresce e ENCOLHE conforme os registros.
const PEND_ROW_MIN = { mistas: 1, complexas: 1, termicas: 1 };
const PEND_FIELDS = ['modelo', 'chk_manual', 'qtd_wms', 'sugestao', 'obs', 'pecas'];

function pendEmptyRow() {
  return { modelo: '', chk_manual: '', chk_auto_rem: false, qtd_wms: '', sugestao: '', obs: '', pecas: '' };
}

function pendRowHasData(row) {
  return !!(row && (
    String(row.modelo || '').trim() !== '' ||
    String(row.chk_manual != null ? row.chk_manual : '').trim() !== '' ||
    String(row.qtd_wms || '').trim() !== '' ||
    String(row.sugestao || '').trim() !== '' ||
    String(row.obs || '').trim() !== '' ||
    String(row.pecas || '').trim() !== ''
  ));
}

function pendRowHasOtherFields(row) {
  return !!(row && (
    String(row.qtd_wms || '').trim() !== '' ||
    String(row.sugestao || '').trim() !== '' ||
    String(row.obs || '').trim() !== '' ||
    String(row.pecas || '').trim() !== ''
  ));
}

// Quantidade efetiva de checklists da linha (usa chk_manual quando definido, senão o total do modelo)
function pendGetRowChkCount(row, statsChk) {
  if (!row || !String(row.modelo || '').trim()) return 0;
  const manual = String(row.chk_manual != null ? row.chk_manual : '').trim();
  if (manual !== '') {
    const n = parseInt(manual, 10);
    if (!isNaN(n) && n >= 0) return n;
  }
  const st = statsChk || fluxolabPlanGetChecklistStats(row.modelo);
  return st.count || 0;
}

// Retorna a quantia máxima permitida na linha (nunca ultrapassa o total de checklists do modelo)
function pendGetMaxAllowedForRow(tableName, rowIdx, statsChk) {
  const list = _fluxolabPendenciasState[tableName];
  if (!Array.isArray(list) || !list[rowIdx]) return 0;
  const row = list[rowIdx];
  const mVal = String(row.modelo || '').trim();
  if (!mVal) return 0;
  const st = statsChk || fluxolabPlanGetChecklistStats(mVal);
  const totalModel = st.count || 0;
  const normTarget = pendNormModelo(mVal);

  let otherManualSum = 0;
  list.forEach((r, i) => {
    if (i === rowIdx || !r || r.chk_auto_rem) return;
    if (String(r.chk_manual != null ? r.chk_manual : '').trim() === '') return;
    const rm = String(r.modelo || '').trim();
    if (!rm) return;
    if (pendNormModelo(rm) === normTarget) {
      otherManualSum += pendGetRowChkCount(r, st);
    }
  });

  return Math.max(0, totalModel - otherManualSum);
}

let _pendCapToastAt = 0;
function _pendNotifyChkCap(maxAllowed, totalModel) {
  const now = Date.now();
  if (now - _pendCapToastAt < 1400) return;
  _pendCapToastAt = now;
  const msg = totalModel <= 0
    ? 'Este modelo não possui checklists disponíveis (total: 0).'
    : `A divisão não pode ultrapassar o total do modelo (máximo disponível: ${maxAllowed} de ${totalModel}).`;
  if (typeof toast === 'function') toast(msg);
  else if (typeof showToast === 'function') showToast(msg, 'warn');
}

// Garante que nenhuma combinação de linhas (ou redução posterior de checklists) ultrapasse o total do modelo
function pendReconcileChkSplits(tableName, saveIfChanged) {
  const list = _fluxolabPendenciasState[tableName];
  if (!Array.isArray(list) || !list.length) return false;
  let changed = false;
  const byModel = new Map();

  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    const norm = pendNormModelo(r.modelo);
    if (!byModel.has(norm)) byModel.set(norm, []);
    byModel.get(norm).push(i);
  });

  const indicesToRemove = [];

  byModel.forEach((indices) => {
    const firstRow = list[indices[0]];
    const st = fluxolabPlanGetChecklistStats(firstRow.modelo);
    const totalModel = st.count || 0;

    const manualIdx = [];
    const autoIdx = [];
    const unsplitIdx = [];
    indices.forEach(i => {
      const r = list[i];
      const hasMan = String(r.chk_manual != null ? r.chk_manual : '').trim() !== '';
      if (r.chk_auto_rem) autoIdx.push(i);
      else if (hasMan) manualIdx.push(i);
      else unsplitIdx.push(i);
    });

    if (manualIdx.length === 0 && autoIdx.length === 0 && unsplitIdx.length <= 1) return;

    let remaining = totalModel;

    // Se existem linhas manuais (ou auto_rem), linhas não-divididas excedentes não podem somar além do total
    if (manualIdx.length > 0 || autoIdx.length > 0) {
      manualIdx.forEach(i => {
        const r = list[i];
        const cur = Math.max(0, parseInt(r.chk_manual, 10) || 0);
        const capped = Math.min(cur, remaining);
        remaining = Math.max(0, remaining - capped);
        if (String(capped) !== String(r.chk_manual)) {
          r.chk_manual = String(capped);
          changed = true;
        }
      });
      unsplitIdx.forEach(i => {
        const r = list[i];
        const capped = remaining;
        remaining = 0;
        r.chk_manual = String(capped);
        changed = true;
      });
      autoIdx.forEach((i, k) => {
        const r = list[i];
        if (k === 0) {
          const capped = Math.max(0, remaining);
          remaining = 0;
          if (capped === 0 && !pendRowHasOtherFields(r)) {
            indicesToRemove.push(i);
            changed = true;
          } else if (String(capped) !== String(r.chk_manual)) {
            r.chk_manual = String(capped);
            changed = true;
          }
        } else {
          if (!pendRowHasOtherFields(r)) {
            indicesToRemove.push(i);
            changed = true;
          } else if (String(r.chk_manual) !== '0') {
            r.chk_manual = '0';
            changed = true;
          }
        }
      });
    } else if (unsplitIdx.length > 1) {
      // Múltiplas linhas sem chk_manual do mesmo modelo: apenas a 1ª mantém o total
      for (let k = 1; k < unsplitIdx.length; k++) {
        list[unsplitIdx[k]].chk_manual = '0';
        changed = true;
      }
    }
  });

  if (indicesToRemove.length > 0) {
    indicesToRemove.sort((a, b) => b - a).forEach(idx => list.splice(idx, 1));
    pendTrimRows(tableName);
    while (list.length < (PEND_ROW_MIN[tableName] || 1)) list.push(pendEmptyRow());
    const last = list[list.length - 1];
    if (last && pendRowHasData(last)) list.push(pendEmptyRow());
  }

  if (changed && saveIfChanged && _pendCanWrite()) {
    _pendMarkLocalDirty();
    fluxolabSavePendenciasDebounced();
  }
  return changed;
}

// Mantida por compatibilidade — divisão nunca ultrapassa o total
function pendGetChkExcess() {
  return 0;
}

// Atualiza visualmente o aviso de excedente (sempre oculto pois a divisão é travada no total)
function pendSyncChkExcessForModel(tableName, modeloName) {
  const list = _fluxolabPendenciasState[tableName];
  const mVal = String(modeloName || '').trim();
  if (!Array.isArray(list) || !mVal) return;
  const normTarget = pendNormModelo(mVal);
  const statsChk = fluxolabPlanGetChecklistStats(mVal);

  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    if (pendNormModelo(r.modelo) !== normTarget) return;

    const inpChk = document.getElementById(`pnd-${tableName}-r${i}-chk_manual`);
    const excEl = document.getElementById(`pnd-${tableName}-r${i}-chk-exc`);
    if (inpChk) {
      const eff = pendGetRowChkCount(r, statsChk);
      inpChk.classList.remove('plan-chk-exceeded');
      inpChk.style.color = eff > 0 ? '#4ade80' : '#f87171';
    }
    if (excEl) {
      excEl.innerText = '';
      excEl.style.display = 'none';
    }
  });
}

// Sincroniza o input da coluna Checklists (valor, cor, readonly e tooltip)
function pendSyncChkInputElem(inpChk, rowObj, statsChk, excedente) {
  if (!inpChk) return;
  const mVal = rowObj && rowObj.modelo ? String(rowObj.modelo).trim() : '';
  const st = statsChk || (mVal ? fluxolabPlanGetChecklistStats(mVal) : { count: 0 });
  const hasMan = rowObj && String(rowObj.chk_manual != null ? rowObj.chk_manual : '').trim() !== '';
  inpChk.value = mVal ? (hasMan ? rowObj.chk_manual : (st.count || '-')) : '';
  const eff = pendGetRowChkCount(rowObj, st);
  const exc = Number(excedente || 0);
  inpChk.classList.toggle('plan-chk-exceeded', exc > 0);
  inpChk.style.color = !mVal ? 'var(--muted)' : (exc > 0 ? '#f87171' : (eff > 0 ? '#4ade80' : '#f87171'));
  inpChk.readOnly = !mVal;
  inpChk.style.cursor = !mVal ? 'default' : 'text';
  inpChk.title = mVal ? `Clique para definir/dividir a quantidade de checklists manualmente (total do modelo: ${st.count || 0})` : '';
}

function pendScheduleRerender(retriesLeft) {
  if (retriesLeft === undefined) retriesLeft = 20;
  const active = document.activeElement;
  const stillEditing = active && active.id && active.id.indexOf('pnd-') === 0;
  if (stillEditing && retriesLeft > 0) {
    setTimeout(() => pendScheduleRerender(retriesLeft - 1), 250);
    return;
  }
  const activeId = active ? active.id : null;
  fluxolabRenderPendencias();
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) el.focus();
  }
}

// ─── Definição das colunas (largura, largura mínima e possibilidade de ocultar) ───
const PEND_COL_DEFS = [
  { k: 'del',      label: 'Excluir linha', rz: 'del', w: '44px', min: '40px' },
  { k: 'ord',      label: 'Ord',        rz: 'ord',    w: '50px',  min: '40px' },
  { k: 'lote',     label: 'Lote',       rz: 'lote',   w: '50px',  min: '40px' },
  { k: 'modelo',   label: 'Modelo',     rz: 'mod',    w: '340px', min: '120px' },
  { k: 'chk',      label: 'Checklists', rz: 'chk-v2', w: '72px',  min: '50px' },
  { k: 'media',    label: '⏱ Dias Úteis Andamento', rz: 'media',  w: '110px', min: '80px' },
  { k: 'diasab',   label: 'Dias em Aberto', rz: 'diasab', w: '96px', min: '70px' },
  { k: 'qtd_wms',  label: 'Qtd WMS',    rz: 'qtd',    w: '72px',  min: '50px' },
  { k: 'sugestao', label: 'Baixar estoque', rz: 'sug',  w: '72px',  min: '50px' },
  { k: 'doca',     label: 'DOCA',       rz: 'doca',   w: '70px',  min: '55px' },
  { k: 'lab',      label: 'LAB',        rz: 'lab',    w: '70px',  min: '55px' },
  { k: 'bolsao',   label: 'Bolsão',     rz: 'bolsao', w: '160px', min: '60px' },
  { k: 'obs',      label: 'Observação', rz: 'obs',    w: '180px', min: '70px' },
  { k: 'pecas',    label: 'Peças',      rz: 'pecas',  w: '180px', min: '70px' },
];

let _pendColMenuOpen = {};

function pendGetHiddenCols() {
  try { return JSON.parse(localStorage.getItem('fluxolabPendHiddenCols') || '{}'); }
  catch (e) { return {}; }
}
function pendIsColHidden(tableName, key) {
  const h = pendGetHiddenCols();
  return !!(h[tableName] && h[tableName][key]);
}
function pendToggleCol(tableName, key) {
  const h = pendGetHiddenCols();
  h[tableName] = h[tableName] || {};
  h[tableName][key] = !h[tableName][key];
  localStorage.setItem('fluxolabPendHiddenCols', JSON.stringify(h));
  _pendColMenuOpen[tableName] = true;
  fluxolabRenderPendencias();
  pendSaveViewStateDebounced();
}
function pendShowAllCols(tableName) {
  const h = pendGetHiddenCols();
  h[tableName] = {};
  localStorage.setItem('fluxolabPendHiddenCols', JSON.stringify(h));
  _pendColMenuOpen[tableName] = true;
  fluxolabRenderPendencias();
  pendSaveViewStateDebounced();
}
function pendNormModelo(modelo) {
  return (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(modelo) : String(modelo || '').toUpperCase().replace(/\s+/g, '');
}

function pendIsListaDetalhada(tableName) {
  // "Maior dias" é uma extensão da lista detalhada: sempre implica detalhada.
  if (pendIsMaiorDias(tableName)) return true;
  try {
    const o = JSON.parse(localStorage.getItem('fluxolabPendListaDetalhada') || '{}');
    return !!o[tableName];
  } catch (e) { return false; }
}

// ── Modo "Maior dias" ──────────────────────────────────────────────────────
// Lista TODOS os checklists (um por linha, sem agrupar modelos repetidos),
// ordenados apenas por Dias em Aberto (maior → menor).
function pendIsMaiorDias(tableName) {
  try {
    const o = JSON.parse(localStorage.getItem('fluxolabPendMaiorDias') || '{}');
    return !!o[tableName];
  } catch (e) { return false; }
}

function pendToggleMaiorDias(tableName, checked) {
  try {
    const o = JSON.parse(localStorage.getItem('fluxolabPendMaiorDias') || '{}');
    o[tableName] = !!checked;
    localStorage.setItem('fluxolabPendMaiorDias', JSON.stringify(o));
    if (checked) {
      // Garante que a lista detalhada também fique marcada ao desligar o "Maior dias" depois.
      const d = JSON.parse(localStorage.getItem('fluxolabPendListaDetalhada') || '{}');
      d[tableName] = true;
      localStorage.setItem('fluxolabPendListaDetalhada', JSON.stringify(d));
    }
  } catch (e) {}
  _pendExpandedRows[tableName] = new Set();
  fluxolabRenderPendencias();
  pendSaveViewStateDebounced();
}
window.pendToggleMaiorDias = pendToggleMaiorDias;

function pendToggleListaDetalhada(tableName, checked) {
  try {
    const o = JSON.parse(localStorage.getItem('fluxolabPendListaDetalhada') || '{}');
    o[tableName] = !!checked;
    localStorage.setItem('fluxolabPendListaDetalhada', JSON.stringify(o));
    if (!checked) {
      // Desmarcar a lista detalhada também desliga o "Maior dias".
      const m = JSON.parse(localStorage.getItem('fluxolabPendMaiorDias') || '{}');
      if (m[tableName]) { m[tableName] = false; localStorage.setItem('fluxolabPendMaiorDias', JSON.stringify(m)); }
    }
  } catch (e) {}
  _pendExpandedRows[tableName] = new Set();
  fluxolabRenderPendencias();
  pendSaveViewStateDebounced();
}

function pendCountModeloInTable(tableName, modelo, excludeIndex) {
  const norm = pendNormModelo(modelo);
  let n = 0;
  (_fluxolabPendenciasState[tableName] || []).forEach((r, i) => {
    if (i === excludeIndex) return;
    if (r.modelo && pendNormModelo(r.modelo) === norm) n++;
  });
  return n;
}

function pendValidateModeloQuota(tableName, modelo, excludeIndex) {
  const trimmed = String(modelo || '').trim();
  if (!trimmed) return null;
  const norm = pendNormModelo(trimmed);
  const list = _fluxolabPendenciasState[tableName] || [];
  let existing = 0;
  let allocated = 0;
  let hasUnsplit = false;
  const statsChk = (typeof fluxolabPlanGetChecklistStats === 'function')
    ? fluxolabPlanGetChecklistStats(trimmed)
    : { count: 0 };
  const totalCount = statsChk.count || 0;

  list.forEach((r, i) => {
    if (i === excludeIndex || !r || !r.modelo) return;
    if (pendNormModelo(r.modelo) === norm) {
      existing++;
      const hasMan = String(r.chk_manual != null ? r.chk_manual : '').trim() !== '';
      if (!hasMan) hasUnsplit = true;
      allocated += pendGetRowChkCount(r, statsChk);
    }
  });

  if (existing >= 1) {
    if (!hasUnsplit && totalCount > 0 && allocated < totalCount) {
      return null;
    }
    return `Este modelo já está na lista.\n\nPara dividir a quantidade de checklists, altere o número diretamente na coluna Checklists (ou use "Ver lista detalhada").`;
  }
  return null;
}

function pendGetChecklistItemStats(stats, chkIdx) {
  if (!stats || !stats.rows || !stats.rows.length) return { diasUteis: 0, diasAberto: 0 };
  const r = stats.rows[chkIdx != null ? chkIdx : 0];
  if (!r) return { diasUteis: 0, diasAberto: 0 };
  const kDias = stats.keys && stats.keys.kDias;
  const kAberto = stats.keys && stats.keys.kAberto;
  let diasUteis = 0;
  let diasAberto = 0;
  if (kDias) { const d = parseInt(r[kDias]); if (!isNaN(d)) diasUteis = d; }
  if (kAberto) { const a = parseInt(r[kAberto]); if (!isNaN(a)) diasAberto = a; }
  return { diasUteis, diasAberto, row: r };
}

function pendGetChecklistPedido(stats, chkIdx) {
  if (!stats || !stats.rows || !stats.rows.length) return '';
  const sample = stats.rows[0];
  const kPedido = (stats.keys && stats.keys.kPedido) ||
    (typeof _fluxolabFindKey === 'function' ? _fluxolabFindKey(sample, 'Pedido') : null);
  if (!kPedido) return '';
  const idx = chkIdx != null ? chkIdx : 0;
  const r = stats.rows[idx];
  if (!r) return '';
  return String(r[kPedido] || '').trim();
}

function pendNormPedido(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  const n = parseInt(s.replace(/\D/g, ''), 10);
  return !isNaN(n) ? String(n) : s.toUpperCase();
}

function pendGetRowPedido(row) {
  if (!row || !row.modelo) return '';
  const stats = fluxolabPlanGetChecklistStats(row.modelo);
  if (stats && typeof stats.bestPedido === 'string') return stats.bestPedido;
  if (!stats.rows || !stats.rows.length) return '';
  if (stats.count === 1) return pendGetChecklistPedido(stats, 0);
  let bestIdx = 0;
  let bestDias = -1;
  stats.rows.forEach((_, i) => {
    const st = pendGetChecklistItemStats(stats, i);
    if (st.diasUteis > bestDias) { bestDias = st.diasUteis; bestIdx = i; }
  });
  return pendGetChecklistPedido(stats, bestIdx);
}

function pendGetDispPedido(disp) {
  if (!disp || !disp.stats) return '';
  return pendGetChecklistPedido(disp.stats, disp.chkIdx);
}

// ── Observação / Peças por checklist (linhas extras da lista detalhada / Maior dias) ──
// A 1ª linha de cada modelo continua usando row.obs / row.pecas. As linhas extras
// (checklist 2/3, 3/3...) guardam o próprio texto em row.chk_notes[chave].
function pendChkNoteKey(stats, chkIdx) {
  const ped = pendNormPedido(pendGetChecklistPedido(stats, chkIdx));
  let ord = 0;
  if (stats && stats.rows && ped) {
    for (let i = 0; i < chkIdx; i++) {
      if (pendNormPedido(pendGetChecklistPedido(stats, i)) === ped) ord++;
    }
  }
  return ped ? (ord ? `${ped}_${ord}` : ped) : `i${chkIdx}`;
}

function pendGetChkNote(row, key, field) {
  const n = row && row.chk_notes && row.chk_notes[key];
  return (n && n[field]) || '';
}

function pendUpdateChkNote(elem, tableName, field) {
  const tr = elem.closest('tr');
  if (!tr) return;
  const index = parseInt(tr.dataset.pndIdx, 10);
  const key = elem.dataset.chkKey;
  const list = _fluxolabPendenciasState[tableName];
  if (isNaN(index) || !key || !list || !list[index]) return;
  const row = list[index];
  if (!row.chk_notes) row.chk_notes = {};
  if (!row.chk_notes[key]) row.chk_notes[key] = { obs: '', pecas: '' };
  row.chk_notes[key][field] = elem.value;
  if (!String(row.chk_notes[key].obs || '').trim() && !String(row.chk_notes[key].pecas || '').trim()) {
    delete row.chk_notes[key];
    if (!Object.keys(row.chk_notes).length) delete row.chk_notes;
  }
  _pendMarkLocalDirty();
  fluxolabSavePendenciasDebounced();
}
window.pendUpdateChkNote = pendUpdateChkNote;

function pendComparePedido(a, b) {
  const sa = pendNormPedido(a);
  const sb = pendNormPedido(b);
  if (!sa && !sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  const na = parseInt(sa, 10);
  const nb = parseInt(sb, 10);
  if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
  return sa.localeCompare(sb, 'pt-BR', { numeric: true });
}

function pendClearSortState(tableName) {
  _pendMediaSortDir[tableName] = null;
  _pendAbertoSortDir[tableName] = null;
  _pendActiveSortCol[tableName] = null;
}

function pendGroupStateByPedido(tableName) {
  const list = _fluxolabPendenciasState[tableName];
  if (!list || !list.length) return;
  const filled = [];
  const empty = [];
  list.forEach((row, idx) => {
    if (row.modelo) filled.push({ row, idx, pedido: pendGetRowPedido(row) });
    else empty.push(row);
  });
  filled.sort((a, b) => {
    // ── Urgências sempre no topo ─────────────────────────────────────────
    const urgA = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(a.row.modelo) > 0 ? 1 : 0) : 0;
    const urgB = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(b.row.modelo) > 0 ? 1 : 0) : 0;
    if (urgA !== urgB) return urgB - urgA;

    const pedCmp = pendComparePedido(a.pedido, b.pedido);
    if (pedCmp !== 0) return pedCmp;
    return a.idx - b.idx;
  });
  _fluxolabPendenciasState[tableName] = filled.map(x => x.row).concat(empty);
}

function pendApplyStateSort(tableName, metricCompare) {
  const list = _fluxolabPendenciasState[tableName];
  if (!list || !list.length) return;
  const filled = [];
  const empty = [];
  list.forEach((row, idx) => {
    if (row.modelo) filled.push({ row, idx, pedido: pendGetRowPedido(row) });
    else empty.push(row);
  });
  filled.sort((a, b) => {
    // ── Urgências sempre no topo ────────────────────────────────────────────
    const urgA = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(a.row.modelo) > 0 ? 1 : 0) : 0;
    const urgB = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(b.row.modelo) > 0 ? 1 : 0) : 0;
    if (urgA !== urgB) return urgB - urgA; // urgente (1) antes do normal (0)

    // A métrica escolhida pelo usuário (Dias Úteis Andamento / Dias em Aberto)
    // manda primeiro. O Pedido só desempata quando a métrica é igual —
    // antes era o contrário (Pedido mandava e a métrica só desempatava),
    // o que fazia os cliques de ordenar crescente/decrescente parecerem
    // não fazer nada sempre que os modelos tinham Pedidos diferentes.
    const cmp = metricCompare(a, b);
    if (cmp !== 0) return cmp;
    const pedCmp = pendComparePedido(a.pedido, b.pedido);
    if (pedCmp !== 0) return pedCmp;
    return a.idx - b.idx;
  });
  _fluxolabPendenciasState[tableName] = filled.map(x => x.row).concat(empty);
}

const PEND_EQUIP_TERMS = ['impressora', 'multifuncional', 'scanner', 'fragmentadora'];

function pendIsAcessorio(modelo) {
  const m = String(modelo || '').toLowerCase();
  if (!m.trim()) return false;
  return !PEND_EQUIP_TERMS.some(t => m.includes(t));
}

function pendAcessorioBadgeHtml() {
  return `<span style="background:rgba(251,191,36,.15);color:#fbbf24;font-size:9px;font-weight:800;padding:3px 7px;border-radius:10px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em">ACESSÓRIO</span>`;
}

function pendSortFilledByPedido(filled, tableName) {
  // ── Modo "Maior dias": ordem estrita por Dias em Aberto (maior → menor) ──
  // Cada checklist é uma linha independente; urgência e Pedido não interferem.
  if (pendIsMaiorDias(tableName)) {
    const abertoOf = d => d.itemStats ? d.itemStats.diasAberto : (d.stats ? (d.stats.maxAberto || 0) : 0);
    const uteisOf  = d => d.itemStats ? d.itemStats.diasUteis  : (d.stats ? (d.stats.maxDiasUteis || d.stats.media || 0) : 0);
    filled.sort((a, b) => {
      const diff = abertoOf(b) - abertoOf(a);
      if (diff !== 0) return diff;
      const uDiff = uteisOf(b) - uteisOf(a);
      if (uDiff !== 0) return uDiff;
      const pedCmp = pendComparePedido(pendGetDispPedido(a), pendGetDispPedido(b));
      if (pedCmp !== 0) return pedCmp;
      return (a.stateIdx - b.stateIdx) || ((a.chkSeq || 0) - (b.chkSeq || 0));
    });
    return;
  }

  const activeCol = _pendActiveSortCol[tableName] || 'media';
  const hasMetricSort = activeCol === 'diasab'
    ? !!_pendAbertoSortDir[tableName]
    : !!_pendMediaSortDir[tableName];
  const sortDir = activeCol === 'diasab'
    ? ((_pendAbertoSortDir[tableName] === 'asc') ? 'asc' : 'desc')
    : ((_pendMediaSortDir[tableName] === 'asc') ? 'asc' : 'desc');

  filled.sort((a, b) => {
    // ── Urgências sempre no topo ────────────────────────────────────────────
    const urgA = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(a.row.modelo) > 0 ? 1 : 0) : 0;
    const urgB = (typeof _fluxolabModeloUrgenteQtd === 'function') ? (_fluxolabModeloUrgenteQtd(b.row.modelo) > 0 ? 1 : 0) : 0;
    if (urgA !== urgB) return urgB - urgA;

    // Mesmo ajuste feito em pendApplyStateSort: a métrica escolhida
    // (Dias Úteis Andamento / Dias em Aberto) manda primeiro; o Pedido
    // só desempata quando a métrica é igual. Antes o Pedido mandava
    // sempre, então na "Ver lista detalhada" a seta ↑/↓ no cabeçalho
    // mudava de estado mas a ordem visível praticamente não mudava.
    if (hasMetricSort) {
      if (activeCol === 'diasab') {
        const da = a.itemStats ? a.itemStats.diasAberto : (a.stats ? a.stats.maxAberto : 0);
        const db = b.itemStats ? b.itemStats.diasAberto : (b.stats ? b.stats.maxAberto : 0);
        const diff = sortDir === 'asc' ? da - db : db - da;
        if (diff !== 0) return diff;
        const ua = a.itemStats ? a.itemStats.diasUteis : (a.stats ? (a.stats.maxDiasUteis || a.stats.media) : 0);
        const ub = b.itemStats ? b.itemStats.diasUteis : (b.stats ? (b.stats.maxDiasUteis || b.stats.media) : 0);
        const uDiff = sortDir === 'asc' ? ua - ub : ub - ua;
        if (uDiff !== 0) return uDiff;
      } else {
        const da = a.itemStats ? a.itemStats.diasUteis : (a.stats ? (a.stats.maxDiasUteis || a.stats.media) : 0);
        const db = b.itemStats ? b.itemStats.diasUteis : (b.stats ? (b.stats.maxDiasUteis || b.stats.media) : 0);
        const diff = sortDir === 'asc' ? da - db : db - da;
        if (diff !== 0) return diff;
        const aa = a.itemStats ? a.itemStats.diasAberto : (a.stats ? a.stats.maxAberto : 0);
        const ab = b.itemStats ? b.itemStats.diasAberto : (b.stats ? b.stats.maxAberto : 0);
        const abDiff = sortDir === 'asc' ? aa - ab : ab - aa;
        if (abDiff !== 0) return abDiff;
      }
    }

    const pedCmp = pendComparePedido(pendGetDispPedido(a), pendGetDispPedido(b));
    if (pedCmp !== 0) return pedCmp;

    return (a.stateIdx - b.stateIdx) || ((a.chkSeq || 0) - (b.chkSeq || 0));
  });
}

// Índices dos checklists ordenados por Dias Úteis Andamento
function pendGetSortedChecklistIndices(stats, dir) {
  if (!stats || !stats.rows || !stats.rows.length) return [];
  const indices = stats.rows.map((_, i) => i);
  const desc = dir !== 'asc';
  indices.sort((a, b) => {
    const sa = pendGetChecklistItemStats(stats, a);
    const sb = pendGetChecklistItemStats(stats, b);
    const diff = desc ? (sb.diasUteis - sa.diasUteis) : (sa.diasUteis - sb.diasUteis);
    if (diff !== 0) return diff;
    const ab = desc ? (sb.diasAberto - sa.diasAberto) : (sa.diasAberto - sb.diasAberto);
    return ab !== 0 ? ab : a - b;
  });
  return indices;
}

function pendGetSortedChecklistIndicesByAberto(stats, dir) {
  if (!stats || !stats.rows || !stats.rows.length) return [];
  const indices = stats.rows.map((_, i) => i);
  const desc = dir !== 'asc';
  indices.sort((a, b) => {
    const sa = pendGetChecklistItemStats(stats, a);
    const sb = pendGetChecklistItemStats(stats, b);
    const diff = desc ? (sb.diasAberto - sa.diasAberto) : (sa.diasAberto - sb.diasAberto);
    if (diff !== 0) return diff;
    const du = desc ? (sb.diasUteis - sa.diasUteis) : (sa.diasUteis - sb.diasUteis);
    return du !== 0 ? du : a - b;
  });
  return indices;
}

function pendPushDetailedChecklists(display, row, idx, stats, tableName) {
  const maiorDias = pendIsMaiorDias(tableName);
  const activeCol = maiorDias ? 'diasab' : (_pendActiveSortCol[tableName] || 'media');
  const sortDir = maiorDias ? 'desc' : (activeCol === 'diasab'
    ? ((_pendAbertoSortDir[tableName] === 'asc') ? 'asc' : 'desc')
    : ((_pendMediaSortDir[tableName] === 'asc') ? 'asc' : 'desc'));
  const sortedIdx = activeCol === 'diasab'
    ? pendGetSortedChecklistIndicesByAberto(stats, sortDir)
    : pendGetSortedChecklistIndices(stats, sortDir);
  sortedIdx.forEach((chkIdx, seq) => {
    display.push({
      row, stateIdx: idx, chkIdx, chkSeq: seq + 1, virtual: seq > 0,
      itemStats: pendGetChecklistItemStats(stats, chkIdx),
      stats,
    });
  });
}

function pendBuildDisplayRows(tableName, rows) {
  const detailed = pendIsListaDetalhada(tableName);
  const display = [];
  const seenNorm = new Set();

  rows.forEach((row, idx) => {
    if (!row.modelo) {
      display.push({ row, stateIdx: idx, chkIdx: null, chkSeq: null, virtual: false, itemStats: null, stats: null });
      return;
    }
    const norm = pendNormModelo(row.modelo);
    if (detailed && seenNorm.has(norm)) return;
    if (detailed) seenNorm.add(norm);

    const stats = fluxolabPlanGetChecklistStats(row.modelo);

    if (!detailed || stats.count <= 1) {
      display.push({
        row, stateIdx: idx, chkIdx: stats.count === 1 ? 0 : null, chkSeq: stats.count === 1 ? 1 : null, virtual: false,
        itemStats: stats.count === 1 ? pendGetChecklistItemStats(stats, 0) : null,
        stats,
      });
      return;
    }

    pendPushDetailedChecklists(display, row, idx, stats, tableName);
  });

  if (detailed) {
    const empty = display.filter(d => !d.row.modelo);
    const filled = display.filter(d => d.row.modelo);
    pendSortFilledByPedido(filled, tableName);
    return filled.concat(empty);
  }

  return display;
}

function pendTotalChkUnico(rows) {
  const byModel = new Map();
  (rows || []).forEach(row => {
    if (!row || !row.modelo) return;
    const norm = pendNormModelo(row.modelo);
    const hasManual = String(row.chk_manual != null ? row.chk_manual : '').trim() !== '';
    let entry = byModel.get(norm);
    if (!entry) {
      entry = { max: fluxolabPlanGetChecklistStats(row.modelo).count || 0, manualSum: 0, hasAuto: false };
      byModel.set(norm, entry);
    }
    if (hasManual) entry.manualSum += pendGetRowChkCount(row);
    else entry.hasAuto = true;
  });
  let total = 0;
  byModel.forEach(e => {
    const raw = e.manualSum + (e.hasAuto ? e.max : 0);
    total += Math.min(e.max, raw);
  });
  return total;
}

function pendToggleColMenu(tableName) {
  _pendColMenuOpen[tableName] = !_pendColMenuOpen[tableName];
  const m = document.getElementById(`pnd-${tableName}-colmenu`);
  if (m) m.style.display = _pendColMenuOpen[tableName] ? 'block' : 'none';
}

// Remove as linhas vazias sobrando no final: mantém apenas UMA linha vazia
// após o último registro preenchido (a tabela encolhe sozinha).
// Remove uma linha da tabela (com confirmação), igual ao Planejamento do Dia
function pendRemoveRow(tableName, idx) {
  const list = _fluxolabPendenciasState[tableName];
  if (!Array.isArray(list) || idx < 0 || idx >= list.length) return;
  const row = list[idx] || {};
  const modeloTxt = String(row.modelo || '').trim();
  const msg = modeloTxt
    ? `Tem certeza que deseja remover a ${idx + 1}ª linha (${modeloTxt})?`
    : `Tem certeza que deseja remover a ${idx + 1}ª linha?`;
  if (!confirm(msg)) return;
  list.splice(idx, 1);
  while (list.length < (PEND_ROW_MIN[tableName] || 1)) {
    list.push(pendEmptyRow());
  }
  pendTrimRows(tableName);
  const last = list[list.length - 1];
  if (last && pendRowHasData(last)) {
    list.push(pendEmptyRow());
  }
  _pendMarkLocalDirty();
  fluxolabSavePendenciasNow(true);
  fluxolabRenderPendencias();
}
window.pendRemoveRow = pendRemoveRow;
function pendTrimRows(tableName, keepIndex) {
  const list = _fluxolabPendenciasState[tableName];
  if (!Array.isArray(list)) return false;
  const isEmpty = r => !pendRowHasData(r);
  let last = -1;
  list.forEach((r, i) => { if (!isEmpty(r)) last = i; });
  let target = Math.max(last + 2, PEND_ROW_MIN[tableName] || 1);
  if (typeof keepIndex === 'number') target = Math.max(target, keepIndex + 2);
  target = Math.min(target, list.length);
  if (list.length > target) { list.length = target; return true; }
  return false;
}

// ════════════════════════════════════════════════════════════════
// VIEW STATE SYNC — Sincroniza filtros/ordenação/colunas em tempo real
// Chave Supabase: 'pendencias_view_state'
// ════════════════════════════════════════════════════════════════

/** Retorna o estado atual de UI (ordenação, colunas, lista detalhada) */
function pendGetViewState() {
  let listaDetalhada = {};
  let maiorDias = {};
  try { listaDetalhada = JSON.parse(localStorage.getItem('fluxolabPendListaDetalhada') || '{}'); } catch(e) {}
  try { maiorDias = JSON.parse(localStorage.getItem('fluxolabPendMaiorDias') || '{}'); } catch(e) {}
  return {
    hiddenCols: pendGetHiddenCols(),
    listaDetalhada: listaDetalhada,
    maiorDias: maiorDias,
    colSizes: pendGetSavedSizes(),
    sortState: {
      mistas: {
        activeCol: _pendActiveSortCol.mistas || null,
        mediaDir:  _pendMediaSortDir.mistas  || null,
        abertoDir: _pendAbertoSortDir.mistas  || null,
      },
      complexas: {
        activeCol: _pendActiveSortCol.complexas || null,
        mediaDir:  _pendMediaSortDir.complexas  || null,
        abertoDir: _pendAbertoSortDir.complexas  || null,
      },
      termicas: {
        activeCol: _pendActiveSortCol.termicas || null,
        mediaDir:  _pendMediaSortDir.termicas  || null,
        abertoDir: _pendAbertoSortDir.termicas  || null,
      },
    },
  };
}

/** Aplica um estado de view recebido do Supabase (outro usuário) */
function pendApplyViewState(state, opts) {
  if (!state) return;
  let changed = false;

  if (state.hiddenCols) {
    try {
      const cur = JSON.stringify(pendGetHiddenCols());
      const next = JSON.stringify(state.hiddenCols);
      if (cur !== next) {
        localStorage.setItem('fluxolabPendHiddenCols', next);
        changed = true;
      }
    } catch(e) {}
  }

  if (state.colSizes) {
    try {
      const cur = JSON.stringify(pendGetSavedSizes());
      const next = JSON.stringify(state.colSizes);
      if (cur !== next) {
        localStorage.setItem('fluxolabPendSizes', next);
        changed = true;
      }
    } catch(e) {}
  }

  if (state.listaDetalhada) {
    try {
      let cur = {};
      try { cur = JSON.parse(localStorage.getItem('fluxolabPendListaDetalhada') || '{}'); } catch(e2) {}
      const next = JSON.stringify(state.listaDetalhada);
      if (JSON.stringify(cur) !== next) {
        localStorage.setItem('fluxolabPendListaDetalhada', next);
        // Limpa expansões abertas para evitar estado inconsistente
        Object.keys(PEND_ROW_MIN).forEach(t => { _pendExpandedRows[t] = new Set(); });
        changed = true;
      }
    } catch(e) {}
  }

  if (state.maiorDias) {
    try {
      let cur = {};
      try { cur = JSON.parse(localStorage.getItem('fluxolabPendMaiorDias') || '{}'); } catch(e2) {}
      const next = JSON.stringify(state.maiorDias);
      if (JSON.stringify(cur) !== next) {
        localStorage.setItem('fluxolabPendMaiorDias', next);
        Object.keys(PEND_ROW_MIN).forEach(t => { _pendExpandedRows[t] = new Set(); });
        changed = true;
      }
    } catch(e) {}
  }

  if (state.sortState) {
    Object.keys(PEND_ROW_MIN).forEach(t => {
      const s = state.sortState[t];
      if (!s) return;
      if (_pendActiveSortCol[t] !== (s.activeCol || null) ||
          _pendMediaSortDir[t]  !== (s.mediaDir  || null) ||
          _pendAbertoSortDir[t] !== (s.abertoDir  || null)) {
        _pendActiveSortCol[t] = s.activeCol || null;
        _pendMediaSortDir[t]  = s.mediaDir  || null;
        _pendAbertoSortDir[t] = s.abertoDir  || null;
        changed = true;
      }
    });
    // Persiste no localStorage para sobreviver ao reload
    try {
      const ss = {};
      Object.keys(PEND_ROW_MIN).forEach(t => {
        ss[t] = {
          activeCol: _pendActiveSortCol[t] || null,
          mediaDir:  _pendMediaSortDir[t]  || null,
          abertoDir: _pendAbertoSortDir[t] || null,
        };
      });
      localStorage.setItem('fluxolabPendSortState', JSON.stringify(ss));
    } catch(e) {}
  }

  if (changed && !(opts && opts.silent)) {
    if (typeof _fluxolabActiveTab !== 'undefined' && (_fluxolabActiveTab === 'pendencias' || _fluxolabActiveTab === 'complexas' || _fluxolabActiveTab === 'termicas')) {
      fluxolabRenderPendencias();
    }
    // Sempre re-renderiza o modal do operador se estiver visível
    if (typeof window._pvRenderModalTable === 'function' && window._pvModalEl_ref && window._pvModalEl_ref.style.display === 'flex') {
      window._pvRenderModalTable();
    }
    if (typeof window._pvcRenderModalTable === 'function' && window._pvcModalEl_ref && window._pvcModalEl_ref.style.display === 'flex') {
      window._pvcRenderModalTable();
    }
  }
}

/** Salva o estado de view no Supabase imediatamente */
// OTIMIZAcAO EGRESS: o estado de view (filtros, ordenacao, colunas ocultas,
// larguras) e preferencia de tela. Antes ia para fluxolab_state e era
// retransmitido pelo Realtime para todas as abas a cada arrasto de coluna.
// Agora vive somente no localStorage do proprio usuario.
const PEND_VIEW_STATE_LS_KEY = 'fluxolabPendViewState';
const PEND_DIRTY_BACKUP_LS_KEY = 'fluxolabPendDirtyBackup_v1';
let _fluxolabPendDirty = false;
let _fluxolabPendInFlightJSON = null;
let _fluxolabPendSaveQueued = false;

function _pendClient() {
  return (typeof _supaAuthed === 'function') ? _supaAuthed() : (typeof _supa !== 'undefined' ? _supa : null);
}
function _pendCanWrite() {
  if (typeof currentUser === 'undefined' || !currentUser) return false;
  if (currentUser.sector === 'VISUALIZAÇÃO') return false;
  const opView = document.getElementById('view-operador');
  if (opView && opView.classList.contains('active') && !currentUser.isAdmin) return false;
  return true;
}
function _pendMarkLocalDirty() {
  if (!_pendCanWrite()) return;
  _fluxolabPendDirty = true;
  try {
    localStorage.setItem(PEND_DIRTY_BACKUP_LS_KEY, JSON.stringify({
      ts: Date.now(),
      state: _fluxolabPendenciasState
    }));
  } catch (e) {}
}
function _pendClearLocalDirty() {
  _fluxolabPendDirty = false;
  try { localStorage.removeItem(PEND_DIRTY_BACKUP_LS_KEY); } catch (e) {}
}

async function pendSaveViewStateNow() {
  try {
    localStorage.setItem(PEND_VIEW_STATE_LS_KEY, JSON.stringify(pendGetViewState()));
    if (_pendCanWrite() && typeof fluxolabSavePendenciasDebounced === 'function') {
      fluxolabSavePendenciasDebounced();
    }
  } catch(e) { console.warn('[pend-view] save local falhou:', e); }
}

/** Salva o estado de view com debounce de 500ms */
function pendSaveViewStateDebounced() {
  clearTimeout(_pendViewStateSaveTimer);
  _pendViewStateSaveTimer = setTimeout(() => { pendSaveViewStateNow(); }, 500);
}

function pendResortAllTables() {
  Object.keys(PEND_ROW_MIN).forEach(t => pendGroupStateByPedido(t));
  Object.keys(PEND_ROW_MIN).forEach(t => {
    const activeCol = _pendActiveSortCol[t];
    if (!activeCol) return;
    if (!pendIsListaDetalhada(t)) {
      if (activeCol === 'diasab' && _pendAbertoSortDir[t]) {
        const dir = _pendAbertoSortDir[t];
        pendApplyStateSort(t, (a, b) => {
          const da = (typeof fluxolabPlanGetChecklistStats === 'function') ? (fluxolabPlanGetChecklistStats(a.row.modelo).maxAberto || 0) : 0;
          const db = (typeof fluxolabPlanGetChecklistStats === 'function') ? (fluxolabPlanGetChecklistStats(b.row.modelo).maxAberto || 0) : 0;
          return dir === 'desc' ? (db - da) : (da - db);
        });
      } else if (activeCol === 'media' && _pendMediaSortDir[t]) {
        const dir = _pendMediaSortDir[t];
        pendApplyStateSort(t, (a, b) => {
          const sa = (typeof fluxolabPlanGetChecklistStats === 'function') ? fluxolabPlanGetChecklistStats(a.row.modelo) : {};
          const sb = (typeof fluxolabPlanGetChecklistStats === 'function') ? fluxolabPlanGetChecklistStats(b.row.modelo) : {};
          const ma = sa.maxDiasUteis || sa.media || 0;
          const mb = sb.maxDiasUteis || sb.media || 0;
          return dir === 'desc' ? (mb - ma) : (ma - mb);
        });
      }
    }
  });
  if (!_fluxolabPendDirty) {
    try { _fluxolabPendLastSavedJSON = JSON.stringify(_fluxolabPendenciasState); } catch (e) {}
  }
}
window.pendResortAllTables = pendResortAllTables;
// ── Térmicas: todo checklist importado cujo modelo (Descrição Equipamento) contém
// "térmica" cai automaticamente na tabela Térmicas (um registro por modelo). ──
function pendCollectTermicasModelos() {
  const out = new Map(); // modelo normalizado -> texto original
  try {
    if (!Array.isArray(_fluxolabChecklistsImported) || !_fluxolabChecklistsImported.length) return out;
    if (typeof _fluxolabFindKey !== 'function' || typeof _fluxolabNormModel !== 'function') return out;
    const sample = _fluxolabChecklistsImported[0];
    const k = _fluxolabFindKey(sample, 'Descrição Equipamento') || _fluxolabFindKey(sample, 'Descricao Equipamento');
    if (!k) return out;
    _fluxolabChecklistsImported.forEach(r => {
      const raw = String((r && r[k]) || '').trim();
      if (!raw) return;
      const norm = _fluxolabNormModel(raw);
      if (!norm || norm.indexOf('termica') === -1) return;
      if (!out.has(norm)) out.set(norm, raw);
    });
  } catch (e) { console.warn('[pend] coletar térmicas falhou:', e); }
  return out;
}

function pendSyncTermicas() {
  try {
    if (typeof _fluxolabPendenciasState === 'undefined' || !_fluxolabPendenciasState) return false;
    if (typeof _fluxolabPendLoaded === 'undefined' || !_fluxolabPendLoaded) return false;
    if (typeof _pendCanWrite === 'function' && !_pendCanWrite()) return false;
    const modelos = pendCollectTermicasModelos();
    if (!modelos.size) return false;
    if (!Array.isArray(_fluxolabPendenciasState.termicas)) _fluxolabPendenciasState.termicas = [];
    const list = _fluxolabPendenciasState.termicas;
    const have = new Set();
    list.forEach(r => { if (r && String(r.modelo || '').trim()) have.add(pendNormModelo(r.modelo)); });
    const toAdd = [...modelos.entries()]
      .filter(([norm]) => !have.has(pendNormModelo(norm)) && !have.has(norm))
      .sort((a, b) => a[1].localeCompare(b[1], 'pt-BR'))
      .map(([, raw]) => raw);
    if (!toAdd.length) return false;
    toAdd.forEach(raw => {
      let idx = list.findIndex(r => !String((r && r.modelo) || '').trim());
      if (idx < 0) { list.push(pendEmptyRow()); idx = list.length - 1; }
      list[idx].modelo = raw;
    });
    if (!list.length || String(list[list.length - 1].modelo || '').trim()) list.push(pendEmptyRow());
    fluxolabSavePendenciasDebounced();
    return true;
  } catch (e) {
    console.warn('[pend] sync térmicas falhou:', e);
    return false;
  }
}
window.pendSyncTermicas = pendSyncTermicas;

async function fluxolabLoadPendencias() {
  if (typeof currentUser === 'undefined' || !currentUser) return;
  const client = _pendClient();
  let restoredFromDirtyBackup = false;
  if (client) {
    try {
      const {data, error} = await client.from('fluxolab_state').select('data').eq('key', 'pendencias_mistas_complexas').maybeSingle();
      if (!error && data && data.data) {
        // Extrai _viewState antes de atribuir ao estado de dados
        const raw = Object.assign({ mistas: [], complexas: [], termicas: [] }, data.data);
        const viewState = raw._viewState || null;
        delete raw._viewState;
        _fluxolabPendenciasState = raw;
        // Aplica o viewState remoto (colunas, lista detalhada, tamanhos) sem re-renderizar antes do sort final
        if (viewState) {
          try { pendApplyViewState(viewState, { silent: true }); } catch(e) {}
        }
      }
      if (error) console.warn('[pend] load erro:', error);
    } catch(e) { console.error('Erro ao carregar pendências:', e); }

    // Se o usuário recarregou a página (F5) antes de um save pendente terminar,
    // recupera o backup local imediato e envia ao Supabase.
    try {
      const dirtyRaw = localStorage.getItem(PEND_DIRTY_BACKUP_LS_KEY);
      if (dirtyRaw && _pendCanWrite()) {
        const parsed = JSON.parse(dirtyRaw);
        if (parsed && parsed.state && parsed.ts && (Date.now() - parsed.ts < 120000)) {
          _fluxolabPendenciasState = Object.assign({ mistas: [], complexas: [], termicas: [] }, parsed.state);
          restoredFromDirtyBackup = true;
        } else {
          localStorage.removeItem(PEND_DIRTY_BACKUP_LS_KEY);
        }
      }
    } catch (e) {}

    // view state local como fallback se não veio do Supabase
    try {
      const _vsRaw = localStorage.getItem(PEND_VIEW_STATE_LS_KEY);
      if (_vsRaw) pendApplyViewState(JSON.parse(_vsRaw), { silent: true });
    } catch(e) { console.warn('[pend-view] load local falhou:', e); }

    // Realtime — nunca bloqueia o loaded se o helper falhar
    if (!_pendSyncChannel) {
      _pendSyncChannel = true;
      try {
        if (typeof window._fluxolabStateOn === 'function') {
          window._fluxolabStateOn('pendencias_mistas_complexas', payload => {
            if (payload.new && payload.new.data) {
              fluxolabApplyRemoteSyncPend(payload.new.data);
            }
          });
        } else {
          console.warn('[pend] _fluxolabStateOn indisponível — sync realtime desligado');
        }
      } catch (e) {
        console.warn('[pend] falha ao registrar realtime:', e);
      }
    }
  }

  // A tabela acompanha a quantidade de registros: corta o excesso de linhas
  // vazias no final e garante sempre uma linha livre para digitar.
  Object.keys(PEND_ROW_MIN).forEach(t => {
    if (!Array.isArray(_fluxolabPendenciasState[t])) _fluxolabPendenciasState[t] = [];
    pendTrimRows(t);
    while (_fluxolabPendenciasState[t].length < (PEND_ROW_MIN[t] || 1)) {
      _fluxolabPendenciasState[t].push(pendEmptyRow());
    }
  });

  _fluxolabPendLoaded = true;

  const _termChanged = pendSyncTermicas();
  pendResortAllTables();

  // IMPORTANTE: atualiza _fluxolabPendLastSavedJSON DEPOIS de pendGroupStateByPedido / pendApplyStateSort
  // para que abas passivas nunca fiquem com localSnap !== _fluxolabPendLastSavedJSON!
  if (!restoredFromDirtyBackup && !_termChanged) {
    try { _fluxolabPendLastSavedJSON = JSON.stringify(_fluxolabPendenciasState); } catch (e) { _fluxolabPendLastSavedJSON = null; }
  } else {
    _fluxolabPendLastSavedJSON = null;
    fluxolabSavePendenciasNow(true);
  }

  if (typeof _fluxolabActiveTab !== 'undefined' && (_fluxolabActiveTab === 'pendencias' || _fluxolabActiveTab === 'complexas' || _fluxolabActiveTab === 'termicas')) {
    fluxolabRenderPendencias();
  }
}

// Salva o estado no Supabase
const PEND_SAVE_DEBOUNCE_MS = 800;
let _fluxolabPendSaveTimer;
let _fluxolabPendLastSavedJSON = null;
let _fluxolabPendSaving = false;

async function fluxolabSavePendenciasNow(force) {
  if (!_fluxolabPendLoaded) return false;
  if (!_pendCanWrite()) return false;
  const client = _pendClient();
  if (!client) return false;
  clearTimeout(_fluxolabPendSaveTimer);
  if (_fluxolabPendSaving) {
    _fluxolabPendSaveQueued = true;
    return false;
  }
  let snap;
  try { snap = JSON.stringify(_fluxolabPendenciasState); } catch (e) { snap = null; }
  if (!force && snap && snap === _fluxolabPendLastSavedJSON) {
    _pendClearLocalDirty();
    return true;
  }
  _fluxolabPendSaving = true;
  _fluxolabPendInFlightJSON = snap;
  try {
    const payload = Object.assign({}, _fluxolabPendenciasState, { _viewState: pendGetViewState() });
    let { error } = await client.from('fluxolab_state').upsert(
      { key: 'pendencias_mistas_complexas', data: payload, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    if (error) {
      const retry = await client.from('fluxolab_state').upsert(
        { key: 'pendencias_mistas_complexas', data: payload },
        { onConflict: 'key' }
      );
      error = retry.error;
    }
    if (error) {
      console.warn('[pend] save erro:', error);
      return false;
    }
    _fluxolabPendLastSavedJSON = snap;
    const currentSnap = JSON.stringify(_fluxolabPendenciasState);
    if (currentSnap === snap) {
      _pendClearLocalDirty();
    } else {
      _fluxolabPendSaveQueued = true;
    }
    return true;
  } catch (e) {
    console.warn('[pend] save falhou:', e);
    return false;
  } finally {
    _fluxolabPendSaving = false;
    _fluxolabPendInFlightJSON = null;
    if (_fluxolabPendSaveQueued) {
      _fluxolabPendSaveQueued = false;
      setTimeout(() => { fluxolabSavePendenciasNow(true); }, 50);
    }
  }
}

function fluxolabSavePendenciasDebounced() {
  if (!_fluxolabPendLoaded || !_pendCanWrite()) return;
  _pendMarkLocalDirty();
  clearTimeout(_fluxolabPendSaveTimer);
  _fluxolabPendSaveTimer = setTimeout(() => { fluxolabSavePendenciasNow(); }, PEND_SAVE_DEBOUNCE_MS);
}

if (typeof window !== 'undefined' && !window._pendFlushBound) {
  window._pendFlushBound = true;
  window.addEventListener('beforeunload', () => {
    try { if (_fluxolabPendDirty) fluxolabSavePendenciasNow(true); } catch (e) {}
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      try { if (_fluxolabPendDirty) fluxolabSavePendenciasNow(true); } catch (e) {}
    }
  });
}

// Aplica as atualizações que vieram de outros usuários (Tempo Real)
function fluxolabApplyRemoteSyncPend(remoteData) {
  if (!_fluxolabPendLoaded || !remoteData) return;

  // Extrai e aplica o viewState remoto antes de processar os dados
  const viewState = remoteData._viewState || null;
  const cleanRemote = Object.assign({ mistas: [], complexas: [] }, remoteData);
  delete cleanRemote._viewState;
  if (viewState) {
    try { pendApplyViewState(viewState); } catch(e) {}
  }

  function _pvRefreshOperatorModals() {
    if (typeof window._pvRenderModalTable === 'function' && window._pvModalEl_ref && window._pvModalEl_ref.style.display === 'flex') {
      window._pvRenderModalTable();
    }
    if (typeof window._pvcRenderModalTable === 'function' && window._pvcModalEl_ref && window._pvcModalEl_ref.style.display === 'flex') {
      window._pvcRenderModalTable();
    }
  }

  try {
    const remoteSnap = JSON.stringify({ mistas: cleanRemote.mistas || [], complexas: cleanRemote.complexas || [], termicas: cleanRemote.termicas || [] });
    // Ignora eco do nosso próprio save
    if (remoteSnap === _fluxolabPendLastSavedJSON || remoteSnap === _fluxolabPendInFlightJSON) {
      return;
    }
    // Se ESTA aba tem uma alteração local do próprio usuário pendente/em andamento,
    // não deixa um evento antigo sobrescrever o estado local.
    if (_fluxolabPendDirty || _fluxolabPendSaving) {
      return;
    }
  } catch (e) {}

  let needRender = false;

  Object.keys(PEND_ROW_MIN).forEach(t => {
    if (!cleanRemote[t]) return;
    const prevLen = _fluxolabPendenciasState[t].length;

    for (let i = 0; i < cleanRemote[t].length; i++) {
      if (!_fluxolabPendenciasState[t][i]) _fluxolabPendenciasState[t][i] = pendEmptyRow();

      const remoteRow = cleanRemote[t][i];
      const localRow = _fluxolabPendenciasState[t][i];
      const prevAutoRem = !!localRow.chk_auto_rem;
      localRow.chk_auto_rem = !!remoteRow.chk_auto_rem;
      if (prevAutoRem !== localRow.chk_auto_rem) needRender = true;

      PEND_FIELDS.forEach(f => {
        const val = remoteRow[f] || '';
        const prevVal = localRow[f] || '';
        localRow[f] = val;

        const inpId = `pnd-${t}-r${i}-${f}`;
        const inpElem = document.getElementById(inpId);
        if (inpElem && document.activeElement !== inpElem) {
          if (f === 'chk_manual') {
            pendSyncChkInputElem(inpElem, localRow);
          } else {
            inpElem.value = val;
          }
          if (f === 'modelo') {
            needRender = true;
          }
        } else if (!inpElem && f === 'modelo' && prevVal !== val) {
          needRender = true;
        }
      });

      // Observação/Peças das linhas extras (por checklist) — sincroniza com outros usuários
      try {
        const rn = JSON.stringify(remoteRow.chk_notes || {});
        const ln = JSON.stringify(localRow.chk_notes || {});
        if (rn !== ln) {
          if (remoteRow.chk_notes) localRow.chk_notes = remoteRow.chk_notes; else delete localRow.chk_notes;
          needRender = true;
        }
      } catch (e) {}
    }
    for (let i = 0; i < cleanRemote[t].length; i++) {
      const lr = _fluxolabPendenciasState[t][i];
      if (lr && lr.modelo) pendSyncChkExcessForModel(t, lr.modelo);
    }
    pendUpdateHeaderTotals(t);
    if (cleanRemote[t].length !== prevLen || cleanRemote[t].length !== _fluxolabPendenciasState[t].length) {
      _fluxolabPendenciasState[t].length = cleanRemote[t].length;
      needRender = true;
    }
  });
  if (needRender) {
    const activeId = document.activeElement ? document.activeElement.id : null;
    if (!activeId || activeId.indexOf('pnd-') !== 0) fluxolabRenderPendencias();
    else pendScheduleRerender();
  }
  _pvRefreshOperatorModals();
  if (typeof updateActiveUsersInTables === 'function') updateActiveUsersInTables();
  try { _fluxolabPendLastSavedJSON = JSON.stringify(_fluxolabPendenciasState); } catch (e) {}
}

// Recalcula e atualiza os totais de DOCA/LAB/Checklists exibidos no cabeçalho da tabela
function pendUpdateHeaderTotals(tableName) {
  const rows = _fluxolabPendenciasState[tableName] || [];
  const seenBol = new Set();
  let totalDoca = 0, totalLab = 0;
  rows.forEach(row => {
    if (!row || !row.modelo) return;
    const norm = pendNormModelo(row.modelo);
    if (seenBol.has(norm)) return;
    seenBol.add(norm);
    const statsBol = fluxolabPlanGetBolsaoStats(row.modelo);
    totalDoca += statsBol.doca || 0;
    totalLab += statsBol.lab || 0;
  });
  const totalChk = pendTotalChkUnico(rows);
  const elDoca = document.getElementById(`pnd-${tableName}-doca-total`);
  const elLab = document.getElementById(`pnd-${tableName}-lab-total`);
  const elChk = document.getElementById(`pnd-${tableName}-chk-total`);
  if (elDoca) elDoca.innerText = `(${totalDoca})`;
  if (elLab) elLab.innerText = `(${totalLab})`;
  if (elChk) elChk.innerText = `Total Checklists: ${totalChk}`;
}

// Atualização local pelo usuário atual
function fluxolabUpdateRowElemPend(elem, tableName, field) {
  const tr = elem.closest('tr');
  if (!tr || tr.dataset.pndVirtual === '1') return;
  const index = parseInt(tr.dataset.pndIdx, 10);
  if (isNaN(index)) return;

  if (!_fluxolabPendenciasState[tableName]) return;
  if (!_fluxolabPendenciasState[tableName][index]) return;

  const oldValue = _fluxolabPendenciasState[tableName][index][field] || '';
  const value = elem.value;

  if (field === 'modelo') {
    const err = pendValidateModeloQuota(tableName, value, index);
    if (err) {
      elem.value = oldValue;
      alert(err);
      return;
    }
  }

  _fluxolabPendenciasState[tableName][index][field] = value;
  if (field === 'modelo' && oldValue !== value) {
    const row = _fluxolabPendenciasState[tableName][index];
    row.chk_manual = '';
    row.chk_auto_rem = false;
    const trimmed = String(value || '').trim();
    if (trimmed) {
      const norm = pendNormModelo(trimmed);
      const statsChk = (typeof fluxolabPlanGetChecklistStats === 'function')
        ? fluxolabPlanGetChecklistStats(trimmed)
        : { count: 0 };
      const totalCount = statsChk.count || 0;
      let allocated = 0;
      let otherCount = 0;
      (_fluxolabPendenciasState[tableName] || []).forEach((r, i) => {
        if (i === index || !r || !r.modelo) return;
        if (pendNormModelo(r.modelo) === norm) {
          otherCount++;
          allocated += pendGetRowChkCount(r, statsChk);
        }
      });
      if (otherCount > 0 && totalCount > 0 && allocated < totalCount) {
        row.chk_manual = String(totalCount - allocated);
      }
    }
  }

  const isLastRow = index === _fluxolabPendenciasState[tableName].length - 1;
  const rowHasData = pendRowHasData(_fluxolabPendenciasState[tableName][index]);

  // FIX (bug "campo de texto apaga enquanto digita no FluxoLAB > Pendências"):
  // Antes, ao completar a última linha (ou esvaziar uma), a tabela inteira era
  // reconstruída 10ms depois, num timer fixo. Se o usuário já tivesse saído do
  // campo (Tab/Enter) e começado a digitar no PRÓXIMO campo dentro desses
  // 10ms — bem comum ao preencher rapidamente — o rebuild destruía esse campo
  // no meio da digitação e recriava com o valor antigo (vazio), porque a
  // tecla digitada ainda não tinha sido salva no estado. Parecia que o campo
  // "se atualizava sozinho e apagava". Agora: se o usuário ainda estiver com
  // o foco em algum campo desta mesma tabela, adia o rebuild e tenta de novo
  // mais adiante, em vez de reconstruir por baixo dele; só força depois de
  // ~5s para não deixar a tabela permanentemente desatualizada.
  const reRender = () => {
    fluxolabSavePendenciasDebounced();
    const attempt = (retriesLeft) => {
      const active = document.activeElement;
      const stillEditingThisTable = active && active.id && active.id.indexOf(`pnd-${tableName}-`) === 0;
      if (stillEditingThisTable && retriesLeft > 0) {
        setTimeout(() => attempt(retriesLeft - 1), 250);
        return;
      }
      const activeId = active ? active.id : null;
      fluxolabRenderPendencias();
      if (activeId) {
        const el = document.getElementById(activeId);
        if (el) el.focus();
      }
    };
    setTimeout(() => attempt(20), 10);
  };

  if (isLastRow && rowHasData) {
    _fluxolabPendenciasState[tableName].push(pendEmptyRow());
    _pendMarkLocalDirty();
    fluxolabSavePendenciasNow(true);
    reRender();
    return;
  }

  // Se o usuário apagou o modelo e a linha ficou toda vazia (mesmo no meio da tabela), remove-a e salva já
  if (!rowHasData) {
    const list = _fluxolabPendenciasState[tableName];
    if (index < list.length - 1) {
      list.splice(index, 1);
    }
    pendTrimRows(tableName);
    while (list.length < (PEND_ROW_MIN[tableName] || 1)) {
      list.push(pendEmptyRow());
    }
    const last = list[list.length - 1];
    if (last && pendRowHasData(last)) {
      list.push(pendEmptyRow());
    }
    _pendMarkLocalDirty();
    fluxolabSavePendenciasNow(true);
    fluxolabRenderPendencias();
    return;
  }

  _pendMarkLocalDirty();

  if (field === 'modelo') {
    pendGroupStateByPedido(tableName);
    pendUpdateHeaderTotals(tableName);
    if (typeof updateActiveUsersInTables === 'function') updateActiveUsersInTables();
    fluxolabSavePendenciasNow(true);
    const activeId = `pnd-${tableName}-r${index}-modelo`;
    fluxolabRenderPendencias();
    const inp = document.getElementById(activeId);
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch(e){}
    }
    return;
  }

  fluxolabSavePendenciasDebounced();
}

let _pendChkCommitTimers = {};

// Edição manual da coluna Checklists (durante digitação — travada para nunca ultrapassar o total do modelo)
function pendUpdateRowChkInput(elem, tableName) {
  const tr = elem.closest('tr');
  if (!tr || tr.dataset.pndVirtual === '1') return;
  const index = parseInt(tr.dataset.pndIdx, 10);
  if (isNaN(index) || !_fluxolabPendenciasState[tableName] || !_fluxolabPendenciasState[tableName][index]) return;

  const row = _fluxolabPendenciasState[tableName][index];
  const statsChk = row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { count: 0 };
  const totalModel = statsChk.count || 0;
  const maxAllowed = pendGetMaxAllowedForRow(tableName, index, statsChk);

  let cleaned = String(elem.value || '').replace(/[^\d]/g, '');
  if (cleaned !== '') {
    const n = parseInt(cleaned, 10);
    if (!isNaN(n) && n > maxAllowed) {
      cleaned = maxAllowed > 0 ? String(maxAllowed) : '';
      _pendNotifyChkCap(maxAllowed, totalModel);
    }
  }
  if (elem.value !== cleaned) elem.value = cleaned;
  row.chk_manual = cleaned;
  row.chk_auto_rem = false;

  const eff = pendGetRowChkCount(row, statsChk);
  elem.classList.remove('plan-chk-exceeded');
  elem.style.color = !row.modelo ? 'var(--muted)' : (eff > 0 ? '#4ade80' : '#f87171');

  pendSyncChkExcessForModel(tableName, row.modelo);
  pendUpdateHeaderTotals(tableName);
  _pendMarkLocalDirty();
  fluxolabSavePendenciasDebounced();

  const timerKey = `${tableName}:${index}`;
  clearTimeout(_pendChkCommitTimers[timerKey]);
  if (cleaned !== '') {
    _pendChkCommitTimers[timerKey] = setTimeout(() => {
      pendCommitRowChkByIndex(tableName, index, true);
    }, 500);
  }
}
window.pendUpdateRowChkInput = pendUpdateRowChkInput;

// Confirmação da quantia manual de Checklists (ao sair do campo ou pressionar Enter)
function pendCommitRowChk(elem, tableName) {
  const tr = elem.closest('tr');
  if (!tr || tr.dataset.pndVirtual === '1') return;
  const index = parseInt(tr.dataset.pndIdx, 10);
  if (isNaN(index)) return;
  clearTimeout(_pendChkCommitTimers[`${tableName}:${index}`]);
  pendCommitRowChkByIndex(tableName, index, false);
}
window.pendCommitRowChk = pendCommitRowChk;

// Calcula o restante que faltou para completar o total do modelo e insere/atualiza
// automaticamente na última linha da tabela (sem nunca ultrapassar o total do modelo).
function pendCommitRowChkByIndex(tableName, index, fromDebounce) {
  const list = _fluxolabPendenciasState[tableName];
  if (!Array.isArray(list) || !list[index]) return;

  const row = list[index];
  const elem = document.getElementById(`pnd-${tableName}-r${index}-chk_manual`);
  const modeloTxt = String(row.modelo || '').trim();
  if (!modeloTxt) {
    row.chk_manual = '';
    row.chk_auto_rem = false;
    if (elem) elem.value = '';
    return;
  }

  const statsChk = fluxolabPlanGetChecklistStats(modeloTxt);
  const totalModel = statsChk.count || 0;
  let raw = String(row.chk_manual != null ? row.chk_manual : '').trim();

  if (fromDebounce && raw === '') return;

  const normTarget = pendNormModelo(modeloTxt);
  const sameIndices = [];
  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    if (pendNormModelo(r.modelo) === normTarget) sameIndices.push(i);
  });

  // Linha de restante criada automaticamente para este modelo (se já existir e não for a linha atual)
  let autoRemIdx = -1;
  for (let k = sameIndices.length - 1; k >= 0; k--) {
    const i = sameIndices[k];
    if (i !== index && list[i] && list[i].chk_auto_rem) {
      autoRemIdx = i;
      break;
    }
  }

  // Soma apenas as outras linhas do modelo que tiveram definição manual
  const otherManual = sameIndices.filter(i => {
    if (i === index) return false;
    const r = list[i];
    return r && !r.chk_auto_rem && String(r.chk_manual != null ? r.chk_manual : '').trim() !== '';
  });
  const otherManualSum = otherManual.reduce((s, i) => s + pendGetRowChkCount(list[i], statsChk), 0);
  const maxAllowed = Math.max(0, totalModel - otherManualSum);

  let val = raw !== '' ? parseInt(raw, 10) : NaN;
  if (!isNaN(val) && val > maxAllowed) {
    val = maxAllowed;
    row.chk_manual = maxAllowed > 0 ? String(maxAllowed) : '';
    raw = row.chk_manual;
    if (elem) elem.value = row.chk_manual;
    _pendNotifyChkCap(maxAllowed, totalModel);
  }

  const ensureTrailingEmpty = () => {
    pendTrimRows(tableName);
    while (list.length < (PEND_ROW_MIN[tableName] || 1)) {
      list.push(pendEmptyRow());
    }
    const last = list[list.length - 1];
    if (last && pendRowHasData(last)) {
      list.push(pendEmptyRow());
    }
  };

  const rerenderPreservingFocus = (removedIdx) => {
    const run = () => {
      const activeEl = document.activeElement;
      let activeId = activeEl && activeEl.id ? activeEl.id : null;
      if (typeof removedIdx === 'number' && removedIdx >= 0 && activeId) {
        const prefix = `pnd-${tableName}-r`;
        if (activeId.indexOf(prefix) === 0) {
          const rest = activeId.slice(prefix.length);
          const m = rest.match(/^(\d+)(-.+)$/);
          if (m) {
            const curIdx = parseInt(m[1], 10);
            if (curIdx > removedIdx) activeId = `${prefix}${curIdx - 1}${m[2]}`;
          }
        }
      }
      const selStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
      const selEnd = activeEl && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;
      fluxolabRenderPendencias();
      if (activeId) {
        const restored = document.getElementById(activeId);
        if (restored) {
          window._pendRestoringChkFocus = true;
          try { restored.focus(); } finally { window._pendRestoringChkFocus = false; }
          if (selStart !== null && typeof restored.setSelectionRange === 'function') {
            try { restored.setSelectionRange(selStart, selEnd); } catch (e) {}
          }
        }
      }
    };
    if (fromDebounce) run();
    else setTimeout(run, 10);
  };

  // Se o campo foi esvaziado ou zerado, restaura o valor automático (quando única linha) ou redistribui sem ultrapassar
  if (isNaN(val) || val <= 0) {
    if (otherManual.length === 0) {
      row.chk_manual = '';
      row.chk_auto_rem = false;
      if (elem) pendSyncChkInputElem(elem, row, statsChk);
      if (autoRemIdx >= 0) {
        if (!pendRowHasOtherFields(list[autoRemIdx])) {
          list.splice(autoRemIdx, 1);
          ensureTrailingEmpty();
          _pendMarkLocalDirty();
          fluxolabSavePendenciasNow(true);
          rerenderPreservingFocus(autoRemIdx);
          return;
        } else {
          list[autoRemIdx].chk_manual = '0';
          const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        }
      }
    } else {
      const faltante = Math.max(0, totalModel - otherManualSum);
      if (autoRemIdx >= 0) {
        row.chk_manual = '0';
        row.chk_auto_rem = false;
        if (faltante > 0) {
          list[autoRemIdx].chk_manual = String(faltante);
          const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        } else if (!pendRowHasOtherFields(list[autoRemIdx])) {
          list.splice(autoRemIdx, 1);
          ensureTrailingEmpty();
          _pendMarkLocalDirty();
          fluxolabSavePendenciasNow(true);
          rerenderPreservingFocus(autoRemIdx);
          return;
        } else {
          list[autoRemIdx].chk_manual = '0';
          const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        }
        if (elem) pendSyncChkInputElem(elem, row, statsChk, 0);
      } else if (faltante > 0) {
        row.chk_manual = String(faltante);
        row.chk_auto_rem = true;
        if (elem) pendSyncChkInputElem(elem, row, statsChk, 0);
      } else if (!pendRowHasOtherFields(row) && index !== sameIndices[0]) {
        list.splice(index, 1);
        ensureTrailingEmpty();
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        rerenderPreservingFocus(index);
        return;
      } else {
        row.chk_manual = '0';
        row.chk_auto_rem = false;
        if (elem) pendSyncChkInputElem(elem, row, statsChk, 0);
      }
    }
    pendSyncChkExcessForModel(tableName, modeloTxt);
    pendUpdateHeaderTotals(tableName);
    _pendMarkLocalDirty();
    fluxolabSavePendenciasDebounced();
    return;
  }

  row.chk_auto_rem = false;

  // Se é a única definição manual e o valor digitado já é igual ao total do modelo, volta ao automático sem criar linha extra
  if (otherManual.length === 0 && val === totalModel) {
    row.chk_manual = '';
    if (elem) pendSyncChkInputElem(elem, row, statsChk, 0);
    if (autoRemIdx >= 0) {
      if (!pendRowHasOtherFields(list[autoRemIdx])) {
        list.splice(autoRemIdx, 1);
        ensureTrailingEmpty();
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        rerenderPreservingFocus(autoRemIdx);
        return;
      } else {
        list[autoRemIdx].chk_manual = '0';
        const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
      }
    }
    pendSyncChkExcessForModel(tableName, modeloTxt);
    pendUpdateHeaderTotals(tableName);
    _pendMarkLocalDirty();
    fluxolabSavePendenciasDebounced();
    return;
  }

  if (totalModel > 0) {
    const sumManual = otherManualSum + val;
    const faltante = Math.max(0, totalModel - sumManual);

    if (faltante > 0) {
      if (autoRemIdx >= 0) {
        // Já existe uma linha automática de restante para este modelo: atualiza a quantia faltante nela
        list[autoRemIdx].chk_manual = String(faltante);
        const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
        pendSyncChkExcessForModel(tableName, modeloTxt);
        pendUpdateHeaderTotals(tableName);
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        return;
      } else {
        // Insere automaticamente na última linha preenchida da tabela com a quantia faltante
        let lastFilledIdx = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (pendRowHasData(list[i])) { lastFilledIdx = i; break; }
        }
        const insertPos = lastFilledIdx + 1;
        const remainderRow = {
          modelo: row.modelo,
          chk_manual: String(faltante),
          chk_auto_rem: true,
          qtd_wms: '',
          sugestao: '',
          obs: '',
          pecas: ''
        };
        if (insertPos < list.length && !pendRowHasData(list[insertPos])) {
          list[insertPos] = remainderRow;
        } else {
          list.splice(insertPos, 0, remainderRow);
        }
        ensureTrailingEmpty();
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        rerenderPreservingFocus();
        return;
      }
    } else if (autoRemIdx >= 0) {
      if (!pendRowHasOtherFields(list[autoRemIdx])) {
        list.splice(autoRemIdx, 1);
        ensureTrailingEmpty();
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        rerenderPreservingFocus(autoRemIdx);
        return;
      } else {
        list[autoRemIdx].chk_manual = '0';
        const remEl = document.getElementById(`pnd-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) pendSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
        pendSyncChkExcessForModel(tableName, modeloTxt);
        pendUpdateHeaderTotals(tableName);
        _pendMarkLocalDirty();
        fluxolabSavePendenciasNow(true);
        return;
      }
    }
  }

  pendSyncChkExcessForModel(tableName, modeloTxt);
  pendUpdateHeaderTotals(tableName);
  _pendMarkLocalDirty();
  fluxolabSavePendenciasDebounced();
}

function fluxolabClearPendTable(tableName) {
  const label = tableName === 'mistas' ? 'Pendências Mistas' : (tableName === 'termicas' ? 'Térmicas' : 'Complexas');
  if (confirm(`Tem certeza que deseja limpar a lista ${label}? Os ajustes de tamanho da tabela não serão perdidos.`)) {
    _fluxolabPendenciasState[tableName] = [pendEmptyRow()];
    _pendMarkLocalDirty();
    fluxolabSavePendenciasNow(true);
    fluxolabRenderPendencias();
  }
}

function pendExpandBtnHtml(tableName, idx, count, isFilled, isExpanded, themeColor) {
  if (!isFilled || !count) return '';
  const color = themeColor || (tableName === 'complexas' ? '#f472b6' : (tableName === 'termicas' ? '#fb923c' : '#fbbf24'));
  return `<button type="button" id="pnd-${tableName}-r${idx}-expand-btn" class="pend-expand-btn"
    onclick="event.stopPropagation();pendToggleExpand('${tableName}', ${idx})"
    title="Clique para expandir os ${count} pedido(s) / checklist(s) deste modelo"
    style="background:transparent;border:none;outline:none;color:${color};cursor:pointer;user-select:none;padding:5px 6px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;line-height:1"
    onmouseover="this.style.background='rgba(255,255,255,0.08)'"
    onmouseout="this.style.background='transparent'">
    <span id="pnd-${tableName}-r${idx}-expand-arr" style="font-size:13px;display:inline-block;transition:transform .2s;${isExpanded ? 'transform:rotate(180deg)' : ''}">▾</span>
  </button>`;
}

// HTML da célula Checklists — editável (permite dividir a quantia)
function pendChkCellHtml(row, statsChk, tableName, idx, isFilled) {
  const hasManualChk = String(row.chk_manual != null ? row.chk_manual : '').trim() !== '';
  const effChk = pendGetRowChkCount(row, statsChk);
  const excedente = isFilled ? pendGetChkExcess(tableName, idx) : 0;
  const chkDisplayVal = !isFilled ? '' : (hasManualChk ? row.chk_manual : (statsChk.count || '-'));
  const chkColor = !isFilled ? 'var(--muted)' : (excedente > 0 ? '#f87171' : (effChk > 0 ? '#4ade80' : '#f87171'));
  const inpStyle = `width:100%;height:100%;min-height:36px;border:none;background:transparent;text-align:center;font-weight:900;outline:none;font-family:var(--font);font-size:18px;color:${chkColor};transition:all .2s;display:block;flex:1;min-width:0;max-width:100%;padding:0;box-sizing:border-box;${!isFilled ? 'cursor:default' : 'cursor:text'}`;
  return `<div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%">
    <div style="display:flex;align-items:center;justify-content:center;width:100%;padding:0 2px;box-sizing:border-box">
      <input id="pnd-${tableName}-r${idx}-chk_manual" type="text" size="1" inputmode="numeric" value="${esc(chkDisplayVal)}"
             class="${excedente > 0 ? 'plan-chk-exceeded' : ''}"
             ${!isFilled ? 'readonly' : ''}
             title="${isFilled ? 'Clique para definir/dividir a quantidade de checklists manualmente (total do modelo: ' + (statsChk.count || 0) + ')' : ''}"
             onfocus="this.style.background='rgba(255,255,255,0.05)';if(!window._pendRestoringChkFocus){this._justFocused=true;if(this.value&&this.value!=='-')this.select();setTimeout(()=>{this._justFocused=false;},250)}"
             onmouseup="if(this._justFocused){this._justFocused=false;return false;}"
             onblur="this.style.background='transparent';pendCommitRowChk(this, '${tableName}')"
             onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur();}"
             oninput="pendUpdateRowChkInput(this, '${tableName}')"
             style="${inpStyle}" />
    </div>
    <div id="pnd-${tableName}-r${idx}-chk-exc" class="plan-chk-exc" title="${excedente > 0 ? 'Quantidade excedente: +' + excedente + ' acima do total do modelo (' + (statsChk.count || 0) + ')' : ''}" style="display:${excedente > 0 ? 'block' : 'none'};font-size:9px;font-weight:900;color:#f87171;line-height:1.1;padding:0 2px 3px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${excedente > 0 ? '+' + excedente + ' excedente' : ''}</div>
  </div>`;
}

// Texto/HTML da célula "Dias em Aberto" (maior valor entre os checklists do modelo)
function pendDiasAbertoHtml(stats) {
  if (!stats || !stats.count || !stats.maxAberto) return '-';
  const dias = stats.maxAberto;
  const color = dias > 19 ? '#ef4444' : '#ffffff';
  return `<span style="font-size:18px;font-weight:900;color:${color};font-family:var(--mono);line-height:1">${dias}d</span>`;
}

// Texto/HTML da coluna "Dias Úteis Andamento"
function pendDiasUteisHtml(stats) {
  if (!stats || !stats.count) return '-';
  const max = stats.maxDiasUteis || stats.media || 0;
  if (!max && !stats.media) return '-';
  const color = max > 19 ? '#ef4444' : '#ffffff';
  return `<span style="font-size:18px;font-weight:900;color:${color};font-family:var(--mono);line-height:1">${max}d</span>`;
}

function pendDiasUteisItemHtml(itemStats) {
  if (!itemStats) return '-';
  const dias = itemStats.diasUteis;
  if (dias == null || isNaN(dias)) return '-';
  const color = dias > 19 ? '#ef4444' : '#ffffff';
  return `<span style="font-size:18px;font-weight:900;color:${color};font-family:var(--mono);line-height:1">${dias}d</span>`;
}

function pendDiasAbertoItemHtml(itemStats) {
  if (!itemStats || !itemStats.diasAberto) return '-';
  const dias = itemStats.diasAberto;
  const color = dias > 19 ? '#ef4444' : '#ffffff';
  return `<span style="font-size:18px;font-weight:900;color:${color};font-family:var(--mono);line-height:1">${dias}d</span>`;
}

function pendRenderChecklistDetalhes(stats) {
  if (typeof window !== 'undefined' && typeof window.fluxolabRenderChecklistDetalhes === 'function') {
    return window.fluxolabRenderChecklistDetalhes(stats);
  }
  if (!stats || !stats.rows || !stats.rows.length) {
    return '<div class="plan-det-wrap"><div class="plan-det-box" style="color:var(--muted);font-size:12px">Nenhum pedido / checklist encontrado para este modelo.</div></div>';
  }
  const sample = stats.rows[0];
  const fk = (label, ...alts) => {
    if (typeof _fluxolabFindKey !== 'function') return null;
    return _fluxolabFindKey(sample, label) || alts.map(a => _fluxolabFindKey(sample, a)).find(Boolean) || null;
  };
  const dk = (typeof _fluxolabDetectChecklistKeys === 'function') ? _fluxolabDetectChecklistKeys(sample) : {};
  const kPedido    = (stats.keys && stats.keys.kPedido) || dk.pedido || fk('Pedido');
  const kCliente   = dk.cliente || fk('Razão Social', 'Razao Social', 'Cliente');
  const kCustomer  = dk.customer || fk('Customer', 'Contato', 'Nome Contato');
  const kTelefone  = dk.telefone || fk('Telefone', 'Tel', 'Fone', 'Celular');
  let kTipoDet     = (stats.keys && stats.keys.kTipo) || dk.tipo || fk('Tipo');
  const kDiasAb    = (stats.keys && stats.keys.kAberto) || dk.diasAb || fk('Dias Aberto', 'Dias em Aberto', 'Dias Abertos');
  const kDiasUteis = (stats.keys && stats.keys.kDias) || dk.diasUteis || fk('Dias Úteis Andamento', 'Dias Uteis Andamento', 'Dias Úteis', 'Dias Uteis');
  const kStatus    = dk.status || fk('Status Checklist', 'Status');
  if (!kTipoDet) {
    const kSt = Object.keys(sample).find(k => k.trim().toLowerCase() === 'status');
    if (kSt && kSt !== kStatus) kTipoDet = kSt;
  }
  const kObs       = dk.obs || fk('Observação Comercial', 'Observacao Comercial', 'Observação', 'Observacao', 'OBS', 'Obs');

  const headers = [
    ['PEDIDO', kPedido],
    ['CLIENTE', kCliente],
    ['CUSTOMER - TEL', (kCustomer || kTelefone) ? '__CUST_TEL__' : null],
    ['TIPO', kTipoDet],
    ['DIAS ABERTO', kDiasAb],
    ['DIAS ÚTEIS ANDAMENTO', kDiasUteis],
    ['STATUS CHECKLIST', kStatus],
    ['OBS', kObs],
  ].filter(([, key]) => key);

  const ths = headers.map(([h]) =>
    `<th style="padding:6px 10px;text-align:left;font-size:10px;font-weight:800;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--border2);white-space:nowrap">${h}</th>`
  ).join('');

  const trs = stats.rows.map(r => {
    const tds = headers.map(([, key]) => {
      let val = '—';
      let titleAttr = '';
      let extraStyle = ';white-space:nowrap';
      if (key === '__CUST_TEL__') {
        const nome = kCustomer && r[kCustomer] != null ? String(r[kCustomer]).trim() : '';
        const tel = kTelefone && r[kTelefone] != null ? String(r[kTelefone]).trim() : '';
        if (nome || tel) {
          titleAttr = ` title="${esc([nome, tel].filter(Boolean).join(' - '))}"`;
          val = nome && tel ? `${esc(nome)} <span style="color:var(--muted);font-size:11px">· ${esc(tel)}</span>` : esc(nome || tel);
          extraStyle = ';white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis';
        }
      } else if (key === kDiasAb || key === kDiasUteis) {
        const rawNum = r[key] != null ? String(r[key]).replace(',', '.').trim() : '';
        const n = rawNum !== '' ? parseFloat(rawNum) : NaN;
        if (!isNaN(n)) {
          val = String(Number.isInteger(n) ? n : n.toFixed(1).replace('.', ','));
          if (n > 19) extraStyle += ';color:#ef4444;font-weight:800';
        }
      } else if (r[key] != null && String(r[key]).trim() !== '') {
        const rawTxt = String(r[key]).trim();
        val = esc(rawTxt);
        if (key === kPedido) extraStyle += ';font-family:var(--mono);font-weight:800';
        else if (key === kCliente || key === kObs) {
          titleAttr = ` title="${esc(rawTxt)}"`;
          extraStyle = `;white-space:nowrap;max-width:${key === kCliente ? '260px' : '340px'};overflow:hidden;text-overflow:ellipsis`;
        }
      }
      let _cellBadgeDet = '';
      if (key && key === kTipoDet && typeof _fluxolabRowEhTT === 'function' && _fluxolabRowEhTT(r, kTipoDet)) _cellBadgeDet = _fluxolabBadgeTT(1, 'xs');
      if (key && key === kStatus && typeof _fluxolabRowStatusUrg === 'function') {
        const _stDet = _fluxolabRowStatusUrg(r);
        _cellBadgeDet = _stDet === 'TT' ? _fluxolabBadgeURGTT(1, 'xs') : (_stDet === 'URG' ? _fluxolabBadgeURG(1, 'xs') : '');
      }
      if (_cellBadgeDet) {
        val = `<span style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap"><span>${val}</span>${_cellBadgeDet}</span>`;
      }
      return `<td${titleAttr} style="padding:6px 10px;font-size:12px;line-height:1.25;color:var(--text);border-bottom:1px solid var(--border);vertical-align:middle;text-align:left${extraStyle}">${val}</td>`;
    }).join('');
    return `<tr>${tds}</tr>`;
  }).join('');

  return `<div class="plan-det-wrap"><div class="plan-det-box">
    <div style="font-size:10px;font-weight:800;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">${stats.rows.length} pedido(s) / checklist(s) deste modelo</div>
    <div style="overflow-x:auto">
      <table>
        <thead><tr>${ths}</tr></thead>
        <tbody>${trs}</tbody>
      </table>
    </div>
  </div></div>`;
}

function pendToggleExpand(tableName, idx) {
  if (!_pendExpandedRows[tableName]) _pendExpandedRows[tableName] = new Set();
  const detId = `pnd-${tableName}-det-${idx}`;
  const det = document.getElementById(detId);
  const arr = document.getElementById(`pnd-${tableName}-r${idx}-expand-arr`);
  if (!det) return;
  const open = det.style.display !== 'none';
  if (!open) {
    const td = det.querySelector('td');
    if (td) {
      const row = (_fluxolabPendenciasState[tableName] || [])[idx];
      const statsChk = row && row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { rows: [] };
      td.innerHTML = pendRenderChecklistDetalhes(statsChk);
    }
  }
  det.style.display = open ? 'none' : '';
  if (arr) {
    arr.style.display = 'inline-block';
    arr.style.transition = 'transform .2s';
    arr.style.transform = open ? '' : 'rotate(180deg)';
  }
  if (open) _pendExpandedRows[tableName].delete(idx);
  else _pendExpandedRows[tableName].add(idx);
}

/** Salva o estado de ordenação atual no localStorage para sobreviver a reloads */
function pendPersistSortState() {
  try {
    const ss = {};
    Object.keys(PEND_ROW_MIN).forEach(t => {
      ss[t] = {
        activeCol: _pendActiveSortCol[t] || null,
        mediaDir:  _pendMediaSortDir[t]  || null,
        abertoDir: _pendAbertoSortDir[t] || null,
      };
    });
    localStorage.setItem('fluxolabPendSortState', JSON.stringify(ss));
  } catch(e) {}
}

// Ordena a tabela pela coluna "Dias em Aberto" (clique alterna maior→menor / menor→maior)
function fluxolabSortPendByDiasAberto(tableName) {
  const list = _fluxolabPendenciasState[tableName];
  if (!list || !list.length) return;

  const currentDir = _pendAbertoSortDir[tableName];
  const nextDir = currentDir === 'desc' ? 'asc' : 'desc';
  _pendAbertoSortDir[tableName] = nextDir;
  _pendActiveSortCol[tableName] = 'diasab';
  pendPersistSortState();

  if (pendIsListaDetalhada(tableName)) {
    fluxolabRenderPendencias();
    pendSaveViewStateDebounced();
    return;
  }

  pendApplyStateSort(tableName, (a, b) => {
    const da = fluxolabPlanGetChecklistStats(a.row.modelo).maxAberto || 0;
    const db = fluxolabPlanGetChecklistStats(b.row.modelo).maxAberto || 0;
    return nextDir === 'desc' ? (db - da) : (da - db);
  });

  fluxolabSavePendenciasDebounced();
  pendSaveViewStateDebounced();
  fluxolabRenderPendencias();
}

// Ordena a tabela pela coluna "Média Dias" (clique alterna maior→menor / menor→maior)
function fluxolabSortPendByMedia(tableName) {
  const list = _fluxolabPendenciasState[tableName];
  if (!list || !list.length) return;

  const currentDir = _pendMediaSortDir[tableName];
  const nextDir = currentDir === 'desc' ? 'asc' : 'desc';
  _pendMediaSortDir[tableName] = nextDir;
  _pendActiveSortCol[tableName] = 'media';
  pendPersistSortState();

  if (pendIsListaDetalhada(tableName)) {
    fluxolabRenderPendencias();
    pendSaveViewStateDebounced();
    return;
  }

  pendApplyStateSort(tableName, (a, b) => {
    const sa = fluxolabPlanGetChecklistStats(a.row.modelo);
    const sb = fluxolabPlanGetChecklistStats(b.row.modelo);
    const ma = sa.maxDiasUteis || sa.media || 0;
    const mb = sb.maxDiasUteis || sb.media || 0;
    return nextDir === 'desc' ? (mb - ma) : (ma - mb);
  });

  fluxolabSavePendenciasDebounced();
  pendSaveViewStateDebounced();
  fluxolabRenderPendencias();
}

// DRAG & DROP
let _pendDraggedTr = null;
let _pendDraggedTableName = null;

function pendDragStartTr(e, tableName) {
  _pendDraggedTr = e.currentTarget;
  _pendDraggedTableName = tableName;
  e.dataTransfer.effectAllowed = 'move';
  setTimeout(() => _pendDraggedTr.style.opacity = '0.4', 0);
}
function pendDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  e.currentTarget.style.borderTop = '2px solid var(--accent)';
}
function pendDragLeave(e) {
  e.currentTarget.style.borderTop = '';
}
function pendDropTr(e, tableName) {
  e.preventDefault();
  const dropTr = e.currentTarget;
  dropTr.style.borderTop = '';

  if (_pendDraggedTableName !== tableName || !_pendDraggedTr || _pendDraggedTr === dropTr) return;
  if (_pendDraggedTr.dataset.pndVirtual === '1' || dropTr.dataset.pndVirtual === '1') return;
  if (pendIsListaDetalhada(tableName)) return;

  let oldIdx = parseInt(_pendDraggedTr.dataset.pndIdx, 10);
  let newIdx = parseInt(dropTr.dataset.pndIdx, 10);
  if (isNaN(oldIdx) || isNaN(newIdx) || oldIdx === newIdx) return;

  const list = _fluxolabPendenciasState[tableName];
  const expSet = _pendExpandedRows[tableName];
  const expRefs = (expSet && expSet.size && Array.isArray(list))
    ? new Set(Array.from(expSet).map(i => list[i]).filter(Boolean))
    : null;
  const item = list.splice(oldIdx, 1)[0];
  list.splice(newIdx, 0, item);
  if (expRefs) {
    const nextExp = new Set();
    list.forEach((r, i) => { if (expRefs.has(r)) nextExp.add(i); });
    _pendExpandedRows[tableName] = nextExp;
  }

  pendClearSortState(tableName);
  fluxolabSavePendenciasDebounced();
  fluxolabRenderPendencias();
}
function pendDragEnd(e) {
  e.target.style.opacity = '1';
  e.target.setAttribute('draggable', 'false');
}

// ─── Larguras de coluna: alça na borda (sem CSS resize — evitava “puxar de volta”) ───
let _pendResizeObserver = null;
let _pendColDrag = null; // { id, startX, startW, minW }
let _pendRenderQueued = false;
const PEND_SIZES_VER = 3; // bump quando o formato/comportamento de larguras mudar

function pendMigrateColSizes() {
  try {
    const ver = parseInt(localStorage.getItem('fluxolabPendSizesVer') || '0', 10) || 0;
    if (ver >= PEND_SIZES_VER) return;
    const saved = JSON.parse(localStorage.getItem('fluxolabPendSizes') || '{}');
    Object.keys(saved).forEach(k => {
      if (/^ph-pnd-/.test(k)) delete saved[k];
    });
    localStorage.setItem('fluxolabPendSizes', JSON.stringify(saved));
    localStorage.setItem('fluxolabPendSizesVer', String(PEND_SIZES_VER));
  } catch (e) {
    try { localStorage.setItem('fluxolabPendSizesVer', String(PEND_SIZES_VER)); } catch (e2) {}
  }
}

function pendGetSavedSizes() {
  pendMigrateColSizes();
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('fluxolabPendSizes') || '{}'); } catch (e) { saved = {}; }
  let changed = false;
  Object.keys(saved).forEach(id => {
    if (!/^ph-pnd-/.test(id)) return; // textareas usam outros ids
    const n = parseInt(saved[id], 10);
    const def = PEND_COL_DEFS.find(c => id.endsWith('-' + c.rz));
    const min = def ? (parseInt(def.min, 10) || 40) : 40;
    const fallback = def ? (parseInt(def.w, 10) || 80) : 80;
    if (!n || n < min || n > 1200) {
      saved[id] = fallback + 'px';
      changed = true;
    }
  });
  if (changed) {
    try { localStorage.setItem('fluxolabPendSizes', JSON.stringify(saved)); } catch (e) {}
  }
  return saved;
}

function pendSetSavedSize(id, wPx) {
  const saved = pendGetSavedSizes();
  saved[id] = wPx;
  try { localStorage.setItem('fluxolabPendSizes', JSON.stringify(saved)); } catch (e) {}
}

function pendApplyColWidth(resizerId, wPx) {
  const colEl = Array.from(document.querySelectorAll('col[data-rz]')).find(c => c.getAttribute('data-rz') === resizerId);
  if (colEl) colEl.style.width = wPx;
  const th = document.querySelector(`th[data-rz="${resizerId}"]`);
  if (th) {
    th.style.width = wPx;
    th.style.minWidth = wPx;
    th.style.maxWidth = wPx;
  }
  const label = document.getElementById(resizerId);
  if (label) label.style.width = '100%';
  const tbl = (colEl && colEl.closest('table')) || (th && th.closest('table'));
  if (tbl) {
    let total = 0;
    tbl.querySelectorAll('colgroup col').forEach(c => {
      if (c.style.display === 'none') return;
      const cw = parseInt(c.style.width, 10);
      if (cw) total += cw;
    });
    if (total) tbl.style.width = total + 'px';
  }
}

function pendColDragStart(e, resizerId, minPx) {
  e.preventDefault();
  e.stopPropagation();
  const colEl = Array.from(document.querySelectorAll('col[data-rz]')).find(c => c.getAttribute('data-rz') === resizerId);
  const startW = (colEl && parseInt(colEl.style.width, 10)) || minPx || 40;
  _pendColDrag = {
    id: resizerId,
    startX: e.clientX,
    startW,
    minW: minPx || 40,
  };
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}

function pendColDragMove(e) {
  if (!_pendColDrag) return;
  const dx = e.clientX - _pendColDrag.startX;
  const w = Math.max(_pendColDrag.minW, Math.min(1200, Math.round(_pendColDrag.startW + dx)));
  pendApplyColWidth(_pendColDrag.id, w + 'px');
}

function pendColDragEnd() {
  if (!_pendColDrag) return;
  const colEl = Array.from(document.querySelectorAll('col[data-rz]')).find(c => c.getAttribute('data-rz') === _pendColDrag.id);
  const w = (colEl && parseInt(colEl.style.width, 10)) || _pendColDrag.startW;
  pendSetSavedSize(_pendColDrag.id, w + 'px');
  pendSaveViewStateDebounced();
  _pendColDrag = null;
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  if (_pendRenderQueued) {
    _pendRenderQueued = false;
    fluxolabRenderPendencias();
  }
}

if (typeof window !== 'undefined' && !window._pendColDragBound) {
  window._pendColDragBound = true;
  window.addEventListener('mousemove', pendColDragMove);
  window.addEventListener('mouseup', pendColDragEnd);
  window.addEventListener('blur', pendColDragEnd);
}

/** Só textareas (altura) — persistido via mouseup sem ResizeObserver pesado em centenas de linhas. */
function pendInitResizeObserver() {
  if (_pendResizeObserver) {
    _pendResizeObserver.disconnect();
    _pendResizeObserver = null;
  }
}
if (typeof window !== 'undefined' && !window._pendTextareaMouseupBound) {
  window._pendTextareaMouseupBound = true;
  window.addEventListener('mouseup', e => {
    const t = e.target;
    if (t && t.id && t.classList && t.classList.contains('pend-textarea') && t.style.height) {
      try {
        const savedSizes = JSON.parse(localStorage.getItem('fluxolabPendSizes') || '{}');
        if (savedSizes[t.id] !== t.style.height) {
          savedSizes[t.id] = t.style.height;
          localStorage.setItem('fluxolabPendSizes', JSON.stringify(savedSizes));
        }
      } catch (_e) {}
    }
  });
}

function pendResetColWidths(tableName) {
  try {
    const saved = JSON.parse(localStorage.getItem('fluxolabPendSizes') || '{}');
    const prefix = tableName ? `ph-pnd-${tableName}-` : 'ph-pnd-';
    Object.keys(saved).forEach(k => {
      if (k.startsWith(prefix)) delete saved[k];
    });
    localStorage.setItem('fluxolabPendSizes', JSON.stringify(saved));
    localStorage.setItem('fluxolabPendSizesVer', String(PEND_SIZES_VER));
  } catch (e) {
    try { localStorage.removeItem('fluxolabPendSizes'); } catch (e2) {}
  }
  fluxolabRenderPendencias();
}

// Badge visual ao lado do modelo: indica se existe checklist importado para ele
function pendBadgeHtml(count, filled, modelo) {
  let html = '';
  if (filled) {
    if (count > 0) {
      html += `<span style="background:rgba(74,222,128,0.15);color:#4ade80;font-size:13px;font-weight:900;padding:2px 8px;border-radius:10px;white-space:nowrap;flex-shrink:0;line-height:1.2" title="Possui checklist">✓</span>`;
    } else {
      html += `<span style="background:rgba(248,113,113,0.15);color:#f87171;font-size:9px;font-weight:800;padding:3px 7px;border-radius:10px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em">✗ SEM CHECKLIST</span>`;
    }
    if (pendIsAcessorio(modelo)) html += pendAcessorioBadgeHtml();
  }
  return html;
}

// Monta os "pills" da coluna Bolsão: em qual(is) bolsão(ões) específico(s)
// (Complexa, Linha 3, Doca 1 etc.) o modelo está fisicamente agora.
function pendBolsaoLocaisHtml(modeloName) {
  if (typeof fluxolabPlanGetBolsaoLocais !== 'function') return '<span style="color:var(--muted)">-</span>';
  const locais = fluxolabPlanGetBolsaoLocais(modeloName);
  if (!locais.length) return '<span style="color:var(--muted)">-</span>';
  return locais.map(l =>
    `<span style="display:inline-block;background:${l.color}18;color:${l.color};border:1px solid ${l.color}40;font-size:13px;font-weight:800;padding:3px 9px;border-radius:8px;white-space:nowrap;margin:2px">${esc(l.label)}${l.count > 1 ? ` (${l.count})` : ''}</span>`
  ).join(' ');
}

// Badge visual ao lado do modelo: mostra o(s) operador(es) que estão AGORA
// com aquele modelo em andamento (rodando = verde) ou pausado (amarelo).
// Lê o estado global (users/wstate/getEquipName) já usado pelo resto do app.
// Chamada: (1) após render/re-render das tabelas, (2) sempre que o campo
// modelo é editado localmente, (3) a partir de updateSummary() em app.js —
// que já é disparado em todo start/pause/resume/finish, local ou remoto.
function updateActiveUsersInTables() {
  if (typeof users === 'undefined' || typeof wstate === 'undefined' || typeof getEquipName !== 'function') return;

  const badges = document.querySelectorAll('.active-users-badge[data-modelo]');
  if (!badges.length) return;

  // Agrupa operadores ativos por modelo (normalizado em maiúsculas), uma única
  // varredura de users/wstate para todas as linhas visíveis.
  const porModelo = {};
  users.forEach(u => {
    if (!u || u.hidden) return;
    const s = wstate[u.id];
    if (!s || (s.status !== 'running' && s.status !== 'paused')) return;
    const modelo = s.selb ? getEquipName(s.selb) : '';
    if (!modelo) return;
    const key = modelo.trim().toUpperCase();
    if (!porModelo[key]) porModelo[key] = [];
    porModelo[key].push({ name: u.name || 'Operador', status: s.status });
  });

  badges.forEach(badge => {
    const modeloKey = (badge.dataset.modelo || '').trim().toUpperCase();
    const ops = modeloKey ? porModelo[modeloKey] : null;
    if (!ops || !ops.length) { badge.innerHTML = ''; return; }

    const cor = '#00e5ff'; // azul fluorescente — mesmo tom para running e paused
    badge.innerHTML = ops.map(op => {
      const statusLabel = op.status === 'running' ? 'running' : 'paused';
      const primeiroNome = (op.name || 'Operador').trim().split(' ')[0] || 'Operador';
      return `<span title="${esc(op.name)} (${statusLabel})" style="display:inline-flex;align-items:center;gap:5px;background:${cor}22;border:1px solid ${cor}77;color:${cor};font-size:13px;font-weight:800;padding:3px 9px;border-radius:10px;white-space:nowrap;margin-left:4px;text-shadow:0 0 6px ${cor}90">` +
        `<span style="width:8px;height:8px;border-radius:50%;background:${cor};box-shadow:0 0 6px ${cor},0 0 2px ${cor};flex-shrink:0"></span>${esc(primeiroNome)}</span>`;
    }).join('');
  });
}

// Helpers de cálculo — reaproveita as funções já existentes em planejamento.js
// (fluxolabPlanGetChecklistStats / fluxolabPlanGetBolsaoStats)

const PEND_SAME_MODEL_PALETTE = [
  { bg: 'rgba(59, 130, 246, 0.14)', border: '#60a5fa', lightBg: '#eff6ff' },
  { bg: 'rgba(245, 158, 11, 0.14)', border: '#fbbf24', lightBg: '#fffbeb' },
  { bg: 'rgba(16, 185, 129, 0.14)', border: '#34d399', lightBg: '#ecfdf5' },
  { bg: 'rgba(168, 85, 247, 0.14)', border: '#c084fc', lightBg: '#faf5ff' },
  { bg: 'rgba(236, 72, 153, 0.14)', border: '#f472b6', lightBg: '#fdf2f8' },
  { bg: 'rgba(6, 182, 212, 0.14)',  border: '#22d3ee', lightBg: '#ecfeff' },
];

function pendBuildSameModelColorMap(displayList) {
  const counts = new Map();
  (displayList || []).forEach(d => {
    const m = d && d.row && d.row.modelo ? pendNormModelo(d.row.modelo) : '';
    if (!m) return;
    counts.set(m, (counts.get(m) || 0) + 1);
  });
  const map = new Map();
  let paletteIdx = 0;
  (displayList || []).forEach(d => {
    const m = d && d.row && d.row.modelo ? pendNormModelo(d.row.modelo) : '';
    if (!m || (counts.get(m) || 0) < 2 || map.has(m)) return;
    map.set(m, PEND_SAME_MODEL_PALETTE[paletteIdx % PEND_SAME_MODEL_PALETTE.length]);
    paletteIdx++;
  });
  return map;
}

function fluxolabRenderPendTable(title, tableName, titleColor, themeColor) {
  pendReconcileChkSplits(tableName, true);
  const rows = _fluxolabPendenciasState[tableName] || [];
  const savedSizes = pendGetSavedSizes();

  // Totais atuais de DOCA, LAB e Checklists (DOCA/LAB deduplicados por modelo quando dividido)
  const seenBol = new Set();
  let totalDoca = 0, totalLab = 0;
  rows.forEach(row => {
    if (!row || !row.modelo) return;
    const norm = pendNormModelo(row.modelo);
    if (seenBol.has(norm)) return;
    seenBol.add(norm);
    const statsBol = fluxolabPlanGetBolsaoStats(row.modelo);
    totalDoca += statsBol.doca || 0;
    totalLab += statsBol.lab || 0;
  });
  const totalChk = pendTotalChkUnico(rows);

  // ── Colunas visíveis / larguras ──
  const hid = k => (pendIsColHidden(tableName, k) ? ';display:none' : '');
  const colId = c => `ph-pnd-${tableName}-${c.rz}`;
  const colW = c => savedSizes[colId(c)] || c.w;
  const visibleCols = PEND_COL_DEFS.filter(c => !pendIsColHidden(tableName, c.k));
  const totalW = visibleCols.reduce((s, c) => s + (parseInt(colW(c), 10) || 0), 0);

  // table-layout:fixed => a largura definida no cabeçalho MANDA na coluna
  // (o conteúdo do Bolsão quebra a linha em vez de esticar a tabela).
  const tableStyle = `width:${totalW}px;table-layout:fixed;border-collapse:separate;border-spacing:0;font-family:var(--font);font-size:14px;text-align:center;border-radius:12px;overflow:hidden;background:transparent;border:1px solid var(--border2);box-shadow:0 8px 32px rgba(0,0,0,0.3)`;
  const thStyle = 'border-bottom:1px solid var(--border2);border-right:1px solid var(--border2);padding:0;font-weight:800;vertical-align:middle;background:#0b0e16;overflow:visible';
  const tdStyle = 'border-bottom:1px solid var(--border2);border-right:1px solid var(--border2);padding:0;vertical-align:middle;overflow:hidden';
  const tdLastStyle = tdStyle;

  const resizableHeader = (content, id, defWidth, minWidth, color) => {
    const minPx = parseInt(minWidth, 10) || 40;
    return `<div style="position:relative;width:100%;height:100%;min-height:36px;box-sizing:border-box">
      <div id="${id}" class="pend-header-label" style="padding:12px 10px 12px 6px;color:${color || 'var(--muted)'};font-size:11px;text-transform:uppercase;letter-spacing:0.05em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${content}</div>
      <div class="pend-col-grip" title="Arraste para ajustar largura" onmousedown="pendColDragStart(event,'${id}',${minPx})"
           style="position:absolute;top:0;right:-2px;width:12px;height:100%;cursor:col-resize;z-index:5;background:linear-gradient(90deg,transparent 40%,rgba(255,255,255,.18) 100%)"></div>
    </div>`;
  };

  const activeSortCol = _pendActiveSortCol[tableName] || 'media';
  const mediaSortDir = _pendMediaSortDir[tableName] || null;
  const mediaSortArrow = activeSortCol === 'media' ? (mediaSortDir === 'desc' ? ' ↓' : (mediaSortDir === 'asc' ? ' ↑' : '')) : '';
  const mediaHeaderContent = `<span onclick="fluxolabSortPendByMedia('${tableName}')" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:2px" title="Ordenar por Dias Úteis Andamento (maior → menor)">⏱ Dias Úteis Andamento${mediaSortArrow}</span>`;

  const abertoSortDir = _pendAbertoSortDir[tableName] || null;
  const abertoSortArrow = activeSortCol === 'diasab' ? (abertoSortDir === 'desc' ? ' ↓' : (abertoSortDir === 'asc' ? ' ↑' : '')) : '';
  const abertoHeaderContent = `<span onclick="fluxolabSortPendByDiasAberto('${tableName}')" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:2px" title="Ordenar por Dias em Aberto (maior → menor)">Dias em Aberto${abertoSortArrow}</span>`;

  const labTooltipHdr = (typeof window.FLUXOLAB_LAB_TOOLTIP_HEADER === 'string')
    ? window.FLUXOLAB_LAB_TOOLTIP_HEADER
    : 'Conta no LAB: Limpeza, Bolsão Montagem, Montagem, Linhas 1 a 9, Complexa, AG. 3D, Eletrônica, Gaiola LAB, Gaiola Ag. peças, Bolsão Qualidade, Liberados Qualidade e Scrap (exclui apenas Doca 1 e Retorno Estoque).';
  const docaHeaderContent = `DOCA <span id="pnd-${tableName}-doca-total" style="font-weight:900">(${totalDoca})</span>`;
  const labHeaderContent = `<span title="${esc(labTooltipHdr)}" style="cursor:help">LAB <span id="pnd-${tableName}-lab-total" style="font-weight:900">(${totalLab})</span></span>`;

  const headerContent = {
    ord: 'Ord', lote: 'Lote', modelo: 'MODELO', chk: 'Checklists',
    media: mediaHeaderContent, diasab: abertoHeaderContent, qtd_wms: 'Qtd WMS', sugestao: 'Baixar estoque',
    doca: docaHeaderContent, lab: labHeaderContent, bolsao: 'Bolsão',
    obs: 'Observação', pecas: 'Peças', del: '✕',
  };
  const headerColor = { modelo: 'var(--text)', doca: '#22d3ee', lab: '#a78bfa', diasab: '#fbbf24' };

  const colgroupHtml = PEND_COL_DEFS.map(c =>
    `<col data-rz="${colId(c)}" style="width:${colW(c)}${hid(c.k)}">`
  ).join('');

  const theadColsHtml = PEND_COL_DEFS.map(c =>
    `<th data-rz="${colId(c)}" style="${thStyle};width:${colW(c)};min-width:${colW(c)};max-width:${colW(c)};position:relative${hid(c.k)}">${resizableHeader(headerContent[c.k], colId(c), c.w, c.min, headerColor[c.k])}</th>`
  ).join('');

  // Menu "Colunas" — permite ocultar/exibir qualquer coluna
  const colMenuDropdownHtml = `
    <div id="pnd-${tableName}-colmenu" style="display:${_pendColMenuOpen[tableName] ? 'block' : 'none'};position:absolute;right:0;top:30px;z-index:50;background:var(--bg2);border:1px solid var(--border2);border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,0.55);padding:8px;min-width:190px;text-align:left">
      ${PEND_COL_DEFS.map(c => `
        <label style="display:flex;align-items:center;gap:8px;padding:5px 7px;border-radius:6px;cursor:pointer;font-size:12px;font-weight:600;color:var(--text)">
          <input type="checkbox" ${pendIsColHidden(tableName, c.k) ? '' : 'checked'} onchange="pendToggleCol('${tableName}','${c.k}')" style="width:14px;height:14px;accent-color:var(--accent);cursor:pointer" />
          <span>${c.label}</span>
        </label>`).join('')}
      <button onclick="pendShowAllCols('${tableName}')" style="width:100%;margin-top:6px;background:var(--bg3);color:var(--muted);border:1px solid var(--border2);border-radius:6px;padding:5px;font-size:10px;font-weight:800;cursor:pointer;text-transform:uppercase">Mostrar todas</button>
    </div>`;

  const displayList = pendBuildDisplayRows(tableName, rows);
  const listaDetalhada = pendIsListaDetalhada(tableName);
  const maiorDias = pendIsMaiorDias(tableName);
  const regCount = displayList.filter(d => d.row.modelo).length;

  let html = `
    <div style="margin-bottom:32px;overflow-x:auto;padding-bottom:14px">
      <table style="${tableStyle}">
        <colgroup>${colgroupHtml}</colgroup>
        <thead class="fx-sticky-thead" style="position:relative;z-index:45">
          <tr>
            <th colspan="${PEND_COL_DEFS.length}" style="background:#111622;color:${titleColor};padding:14px;font-size:14px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;border-bottom:1px solid var(--border2);text-shadow:0 0 12px ${titleColor}50;position:relative;overflow:visible">
              <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${titleColor};margin-right:8px;box-shadow:0 0 8px ${titleColor}"></span>
              ${title}
              <span style="font-size:10px;color:var(--muted);font-weight:700;margin-left:8px;text-transform:none;letter-spacing:normal">(${regCount} ${listaDetalhada ? 'linhas' : 'registros'})</span>
              <span id="pnd-${tableName}-chk-total" style="position:absolute;left:14px;top:50%;transform:translateY(-50%);background:rgba(74,222,128,0.12);color:#4ade80;border:1px solid rgba(74,222,128,0.35);border-radius:6px;padding:5px 12px;font-size:11px;font-weight:800;letter-spacing:0.04em;text-transform:none;text-shadow:none">Total Checklists: ${totalChk}</span>
              <label title="Mostra todos os checklists, um por linha (sem agrupar modelos iguais), ordenados por Dias em Aberto do maior para o menor" style="position:absolute;right:330px;top:10px;z-index:55;display:inline-flex;align-items:center;gap:6px;background:var(--bg3);border:1px solid ${maiorDias ? 'rgba(248,113,113,.55)' : 'var(--border2)'};border-radius:6px;padding:4px 10px;font-size:10px;font-weight:800;color:${maiorDias ? '#f87171' : 'var(--muted)'};cursor:pointer;text-transform:uppercase;letter-spacing:0.04em;user-select:none">
                <input type="checkbox" ${maiorDias ? 'checked' : ''} onchange="pendToggleMaiorDias('${tableName}', this.checked)" style="width:13px;height:13px;accent-color:#f87171;cursor:pointer" />
                Maior dias
              </label>
              <label style="position:absolute;right:168px;top:10px;z-index:55;display:inline-flex;align-items:center;gap:6px;background:var(--bg3);border:1px solid ${listaDetalhada ? 'rgba(79,142,247,.5)' : 'var(--border2)'};border-radius:6px;padding:4px 10px;font-size:10px;font-weight:800;color:${listaDetalhada ? 'var(--accent)' : 'var(--muted)'};cursor:pointer;text-transform:uppercase;letter-spacing:0.04em;user-select:none">
                <input type="checkbox" ${listaDetalhada ? 'checked' : ''} onchange="pendToggleListaDetalhada('${tableName}', this.checked)" style="width:13px;height:13px;accent-color:var(--accent);cursor:pointer" />
                Ver lista detalhada
              </label>
              <span style="position:absolute;right:82px;top:10px;z-index:55">
                <button onclick="pendToggleColMenu('${tableName}')" style="background:var(--bg3);color:var(--text);border:1px solid var(--border2);border-radius:6px;padding:4px 10px;font-size:10px;font-weight:800;cursor:pointer;text-transform:uppercase;letter-spacing:0.05em">⚙ Colunas</button>
                ${colMenuDropdownHtml}
              </span>
              <button onclick="fluxolabClearPendTable('${tableName}')" style="position:absolute;right:14px;top:10px;background:var(--danger);color:#fff;border:none;border-radius:6px;padding:4px 10px;font-size:10px;font-weight:800;cursor:pointer;text-transform:uppercase;letter-spacing:0.05em">Limpar</button>
            </th>
          </tr>
          <tr>
            ${theadColsHtml}
          </tr>
        </thead>
        <tbody>
  `;


  let lastFilledPedido = '';
  const visibleColCount = PEND_COL_DEFS.filter(c => !pendIsColHidden(tableName, c.k)).length;
  const sameModelColorMap = pendBuildSameModelColorMap(displayList);

  displayList.forEach((disp, dispIdx) => {
    const row = disp.row;
    const idx = disp.stateIdx;
    const statsChk = disp.stats || (row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { count: 0, media: 0 });
    const statsBol = row.modelo ? fluxolabPlanGetBolsaoStats(row.modelo) : { doca: 0, lab: 0 };
    const urgQtd = (row.modelo && typeof _fluxolabModeloUrgenteQtd === 'function') ? _fluxolabModeloUrgenteQtd(row.modelo) : 0;
    const urgCor = (urgQtd && row.modelo && typeof _fluxolabModeloUrgenteCor === 'function') ? _fluxolabModeloUrgenteCor(row.modelo) : (urgQtd ? 'red' : '');
    const urgBadgeHtml = (row.modelo && typeof _fluxolabModeloUrgBadgesHtml === 'function')
      ? _fluxolabModeloUrgBadgesHtml(row.modelo)
      : ((urgQtd && typeof _fluxolabUrgBadge === 'function') ? _fluxolabUrgBadge(urgQtd, null, urgCor) : '');
    const okBadgeHtml = (row.modelo && typeof window._fluxolabModeloOkBadgeHtml === 'function')
      ? window._fluxolabModeloOkBadgeHtml(row.modelo)
      : '';

    const isVirtual = !!disp.virtual;
    const isDetailed = listaDetalhada && disp.chkIdx != null;
    const isFilled = !!row.modelo;
    const pedAtual = isFilled ? (pendGetDispPedido(disp) || pendGetRowPedido(row)) : '';
    const pedAnterior = lastFilledPedido;
    if (isFilled) lastFilledPedido = pedAtual;
    const pedGroupBorder = (!maiorDias && pedAtual && pedAnterior && pendNormPedido(pedAtual) !== pendNormPedido(pedAnterior))
      ? 'border-top:2px solid rgba(79,142,247,.45);' : '';
    const _urgTrocaPend = urgCor === 'laranja';
    const sameModelGrp = isFilled ? sameModelColorMap.get(pendNormModelo(row.modelo)) : null;
    const rowBg = sameModelGrp ? sameModelGrp.bg : 'transparent';
    const canExpand = !listaDetalhada && !isVirtual && isFilled && (statsChk.count || 0) > 0;
    const isExpanded = canExpand && (_pendExpandedRows[tableName] || new Set()).has(idx);

    const inpBase = 'width:100%;height:100%;min-height:36px;border:none;background:transparent;text-align:center;font-weight:800;outline:none;font-family:var(--font);font-size:18px;color:var(--text);display:block';
    const inpFocus = 'this.style.background="rgba(255,255,255,0.05)"';
    const inpBlur = 'this.style.background="transparent"';
    const dragHandle = isVirtual ? '' : 'cursor:grab;';

    const idObs = `pnda-${tableName}-r${idx}-obs`;
    const hObs = savedSizes[idObs] || '36px';
    const idPecas = `pnda-${tableName}-r${idx}-pecas`;
    const hPecas = savedSizes[idPecas] || '36px';
    const rowBorderLeft = sameModelGrp ? `box-shadow:inset 3px 0 0 ${sameModelGrp.border};` : '';
    const rowLightVar = sameModelGrp ? `--same-model-light-bg:${sameModelGrp.lightBg};` : '';
    const rowClassAttr = sameModelGrp ? ' class="pend-same-model"' : '';
    const virtualBg = '';

    const chkHtml = (isDetailed || listaDetalhada)
      ? (!isFilled ? '' : (isDetailed ? `<span style="font-size:11px;font-weight:800;color:var(--muted)">${disp.chkSeq}/${statsChk.count}</span>` : (statsChk.count || '-')))
      : pendChkCellHtml(row, statsChk, tableName, idx, isFilled);
    const mediaHtml = !isFilled ? '' : (
      isDetailed ? pendDiasUteisItemHtml(disp.itemStats) : pendDiasUteisHtml(statsChk)
    );
    const diasAbHtml = !isFilled ? '' : (
      isDetailed ? pendDiasAbertoItemHtml(disp.itemStats) : pendDiasAbertoHtml(statsChk)
    );

    const modeloCell = isVirtual
      ? `<div style="padding:0 8px 0 12px;text-align:left;font-weight:800;font-size:14px;color:#ffffff;opacity:.88;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
           <span>${esc(row.modelo)}</span>
           <span style="font-size:10px;color:var(--muted);font-weight:700">· checklist ${disp.chkSeq}/${statsChk.count}</span>
           ${pendIsAcessorio(row.modelo) ? pendAcessorioBadgeHtml() : ''}
         </div>`
      : `<div style="display:flex;align-items:center;gap:6px;height:100%;padding:0 8px 0 12px">
           <input id="pnd-${tableName}-r${idx}-modelo" class="pend-modelo-inp" type="text" list="modelos-lista" data-has-chk="${canExpand ? '1' : '0'}" placeholder="Digite..." value="${esc(row.modelo || '')}"
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="fluxolabUpdateRowElemPend(this, '${tableName}', 'modelo')"
                  style="flex:1;min-width:0;height:100%;min-height:36px;border:none;background:transparent;text-align:left;font-weight:800;outline:none;font-family:var(--font);font-size:15px;color:#ffffff;padding:0" />
           <span id="pnd-${tableName}-r${idx}-expand-wrap" style="display:inline-flex;align-items:center">${canExpand ? pendExpandBtnHtml(tableName, idx, statsChk.count, isFilled, isExpanded, themeColor) : ''}</span>
           <span id="pnd-${tableName}-r${idx}-badge" style="display:flex;align-items:center;gap:4px;flex-wrap:wrap">${pendBadgeHtml(statsChk.count, isFilled, row.modelo)}${urgBadgeHtml}${okBadgeHtml}</span>
           <span class="active-users-badge" id="pnd-${tableName}-r${idx}-active-users" data-modelo="${row.modelo || ''}" style="display:flex;align-items:center"></span>
         </div>`;

    const editFields = isVirtual
      ? `<td style="${tdStyle};color:var(--muted);font-size:14px${hid('qtd_wms')}">—</td>
         <td style="${tdStyle};color:var(--muted);font-size:14px${hid('sugestao')}">—</td>`
      : `<td style="${tdStyle}${hid('qtd_wms')}">
           <input id="pnd-${tableName}-r${idx}-qtd_wms" type="text" value="${row.qtd_wms || ''}"
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="fluxolabUpdateRowElemPend(this, '${tableName}', 'qtd_wms')"
                  style="${inpBase};min-width:0;box-sizing:border-box" />
         </td>
         <td style="${tdStyle}${hid('sugestao')}">
           <input id="pnd-${tableName}-r${idx}-sugestao" type="text" value="${row.sugestao || ''}"
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="fluxolabUpdateRowElemPend(this, '${tableName}', 'sugestao')"
                  style="${inpBase};min-width:0;box-sizing:border-box;color:var(--accent)" />
         </td>`;

    const chkKeyV = (isVirtual && disp.chkIdx != null) ? pendChkNoteKey(disp.stats, disp.chkIdx) : '';
    const chkKeyDom = chkKeyV.replace(/[^A-Za-z0-9_-]/g, '_');
    const mkChkNote = (field, valid, tdSt, hid_) => {
      const idN = `pnd-${tableName}-r${idx}-c${chkKeyDom}-${field}`;
      const hN = savedSizes[idN] || '36px';
      return `<td style="${tdSt};padding:4px${hid_}">
            <textarea id="${idN}" class="pend-textarea" rows="1" placeholder="..." data-chk-key="${esc(chkKeyV)}"
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="pendUpdateChkNote(this, '${tableName}', '${field}')"
                  style="${inpBase};height:${hN};padding-top:10px;font-weight:500;text-transform:uppercase;color:var(--text);resize:vertical;max-width:100%">${esc(pendGetChkNote(row, chkKeyV, field))}</textarea>
         </td>`;
    };
    const obsPecas = isVirtual
      ? mkChkNote('obs', true, tdStyle, hid('obs')) + mkChkNote('pecas', true, tdLastStyle, hid('pecas'))
      : `<td style="${tdStyle};padding:4px${hid('obs')}">
           <textarea id="pnd-${tableName}-r${idx}-obs" class="pend-textarea" rows="1" placeholder="..."
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="fluxolabUpdateRowElemPend(this, '${tableName}', 'obs')"
                  style="${inpBase};height:${hObs};padding-top:10px;font-weight:500;text-transform:uppercase;color:var(--text);resize:vertical;max-width:100%">${esc(row.obs || '')}</textarea>
         </td>
         <td style="${tdLastStyle};padding:4px${hid('pecas')}">
           <textarea id="pnd-${tableName}-r${idx}-pecas" class="pend-textarea" rows="1" placeholder="..."
                  onfocus="${inpFocus}" onblur="${inpBlur}"
                  onchange="fluxolabUpdateRowElemPend(this, '${tableName}', 'pecas')"
                  style="${inpBase};height:${hPecas};padding-top:10px;font-weight:500;text-transform:uppercase;color:var(--text);resize:vertical;max-width:100%">${esc(row.pecas || '')}</textarea>
         </td>`;

    const dragAttrs = isVirtual ? '' : `
          ondragstart="pendDragStartTr(event, '${tableName}')"
          ondragover="pendDragOver(event)"
          ondragleave="pendDragLeave(event)"
          ondrop="pendDropTr(event, '${tableName}')"
          ondragend="pendDragEnd(event)"`;

    const dragTd = isVirtual ? '' : `
            onmousedown="this.parentNode.setAttribute('draggable','true')"
            onmouseup="this.parentNode.setAttribute('draggable','false')"
            onmouseleave="this.parentNode.setAttribute('draggable','false')"`;

    html += `
      <tr${rowClassAttr} data-pnd-idx="${idx}" data-pnd-virtual="${isVirtual ? '1' : '0'}" data-pnd-pedido="${esc(pedAtual)}"
          style="background:${rowBg};transition:background .2s;${rowBorderLeft}${rowLightVar}${virtualBg}${pedGroupBorder}"
          ${dragAttrs}
          onmouseover="this.style.background='rgba(255,255,255,0.05)'"
          onmouseout="this.style.background='${rowBg}'">

        <td style="${tdStyle};padding:4px;text-align:center${hid('del')}">
          ${isVirtual ? '' : `<button type="button" class="pend-row-del-btn" onclick="pendRemoveRow('${tableName}', ${idx})" title="Remover linha"
            style="width:26px;height:26px;border-radius:6px;border:1px solid rgba(242,87,87,0.35);background:rgba(242,87,87,0.10);color:var(--danger);font-size:12px;font-weight:900;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;line-height:1;transition:all .15s"
            onmouseover="this.style.background='var(--danger)';this.style.color='#fff'"
            onmouseout="this.style.background='rgba(242,87,87,0.10)';this.style.color='var(--danger)'">✕</button>`}
        </td>

        <td style="${tdStyle};color:var(--muted);font-weight:800;font-size:15px;${dragHandle}${hid('ord')}"
            title="${isVirtual ? '' : (pedAtual ? 'Pedido ' + esc(pedAtual) + ' — arraste para reordenar' : 'Arraste para reordenar')}"${dragTd}>
          ${isVirtual ? '' : '<span style="opacity:0.4;margin-right:4px">≡</span>'}${dispIdx + 1}º
        </td>
        <td style="${tdStyle};color:var(--muted);font-weight:800;font-size:15px${hid('lote')}">${dispIdx + 1}</td>

        <td style="${tdStyle}${hid('modelo')}">${modeloCell}</td>

        <td id="pnd-${tableName}-r${idx}-chk" class="chk-cell" style="${tdStyle};color:${!isFilled ? 'var(--muted)' : (statsChk.count > 0 ? '#4ade80' : '#f87171')};font-weight:900;font-size:18px${hid('chk')}">
          ${chkHtml}
        </td>
        <td id="pnd-${tableName}-r${idx}-media" class="media-cell" title="${isDetailed ? 'Dias Úteis Andamento deste checklist' : 'Maior valor de Dias Úteis Andamento entre os checklists deste modelo'}" style="${tdStyle};font-weight:900;font-size:18px${hid('media')}">
          ${mediaHtml}
        </td>

        <td id="pnd-${tableName}-r${idx}-diasab" class="diasab-cell" title="${isDetailed ? 'Dias em Aberto deste checklist' : 'Maior tempo em aberto entre os checklists deste modelo'}" style="${tdStyle};font-weight:900;font-size:18px${hid('diasab')}">
          ${diasAbHtml}
        </td>

        ${editFields}

        <td id="pnd-${tableName}-r${idx}-doca" class="doca-cell" style="${tdStyle};color:#22d3ee;font-weight:900;font-size:18px;text-shadow:0 0 8px rgba(34,211,238,0.4)${hid('doca')}">
          ${isFilled && !isVirtual ? (statsBol.doca || '-') : (isFilled && isVirtual ? '—' : '')}
        </td>
        <td id="pnd-${tableName}-r${idx}-lab" class="lab-cell" title="${esc(isFilled && typeof fluxolabPlanGetLabTooltip === 'function' ? fluxolabPlanGetLabTooltip(row.modelo) : labTooltipHdr)}" style="${tdStyle};color:#a78bfa;font-weight:900;font-size:18px;text-shadow:0 0 8px rgba(167,139,250,0.4);cursor:help${hid('lab')}">
          ${isFilled && !isVirtual ? (statsBol.lab || '-') : (isFilled && isVirtual ? '—' : '')}
        </td>

        <td id="pnd-${tableName}-r${idx}-bolsao" class="bolsao-cell" style="${tdStyle};padding:4px 6px;white-space:normal;word-break:break-word${hid('bolsao')}">
          ${isFilled && !isVirtual ? pendBolsaoLocaisHtml(row.modelo) : ''}
        </td>

        ${obsPecas}

      </tr>
    `;

    if (canExpand) {
      html += `
      <tr id="pnd-${tableName}-det-${idx}" class="plan-det-row" style="display:${isExpanded ? '' : 'none'}">
        <td colspan="${visibleColCount}" style="padding:0;border-bottom:1px solid var(--border2)">${isExpanded ? pendRenderChecklistDetalhes(statsChk) : ''}</td>
      </tr>`;
    }
  });

  html += `
        </tbody>
      </table>
    </div>
  `;
  if (typeof _pendInjectLightCss === 'function') _pendInjectLightCss();
  return html;
}

// ── Fundo da tabela: escuro (padrão) ou branco com fontes pretas ────────────
// Preferência salva no navegador. Só afeta a aparência (classe .pend-light no painel).
function pendIsLightBg(){
  try { return localStorage.getItem('pend_light_bg') === '1'; } catch(e){ return false; }
}
function _pendInjectLightCss(){
  if (typeof document === 'undefined' || !document.head || document.getElementById('pend-light-css')) return;
  const st = document.createElement('style');
  st.id = 'pend-light-css';
  st.textContent = `
    input.pend-modelo-inp[data-has-chk="1"]::-webkit-calendar-picker-indicator{display:none !important;opacity:0 !important}
    .pend-expand-btn:focus,.pend-expand-btn:focus-visible{outline:none !important;box-shadow:none !important}
    .plan-det-wrap{width:0;min-width:100%;max-width:100%;overflow:hidden;box-sizing:border-box}
    .plan-det-box{background:rgba(0,0,0,.28);padding:8px 12px 10px;border-top:1px dashed var(--border2);text-align:left;width:100%;box-sizing:border-box}
    .plan-det-box table{width:100%;border-collapse:collapse;box-shadow:none !important;border-radius:6px;overflow:hidden}
    .plan-det-box thead tr{background:rgba(0,0,0,.25)}
    .plan-det-box tbody tr:hover td{background:rgba(255,255,255,0.04)}
    .pend-light table{background:#fff !important;border-color:#cbd5e1 !important;box-shadow:0 4px 18px rgba(0,0,0,.12) !important}
    .pend-light table th,.pend-light table td{background:#fff !important;border-color:#cbd5e1 !important}
    .pend-light table tbody tr.pend-same-model{background:var(--same-model-light-bg) !important}
    .pend-light table tbody tr.pend-same-model td{background:transparent !important}
    .pend-light table tbody tr.pend-same-model textarea,.pend-light table tbody tr.pend-same-model input:not([type=checkbox]),.pend-light table tbody tr.pend-same-model select{background:transparent !important}
    .pend-light table thead tr:first-child th{background:#f1f5f9 !important}
    .pend-light table thead tr:nth-child(2) th{background:#e2e8f0 !important}
    .pend-light table tbody tr:hover td{background:#f8fafc !important}
    .pend-light table,.pend-light table *{color:#000 !important;text-shadow:none !important}
    .pend-light table textarea,.pend-light table input:not([type=checkbox]),.pend-light table select{background:#fff !important;color:#000 !important}
    .pend-light table ::placeholder{color:#64748b !important;opacity:1}
    .pend-light table button,.pend-light table label{background:#f1f5f9 !important;border-color:#94a3b8 !important}
    .pend-light table button[onclick^="fluxolabClearPendTable"]{background:#dc2626 !important;color:#fff !important;border-color:#dc2626 !important}
    .pend-light table button.pend-expand-btn{background:transparent !important;border-color:transparent !important}
    .pend-light table button.pend-expand-btn:hover{background:#e2e8f0 !important}
    .pend-light table tr.plan-det-row > td,.pend-light table .plan-det-box{background:#f8fafc !important;border-color:#cbd5e1 !important}
    .pend-light table .plan-det-box thead tr:first-child th{background:#e2e8f0 !important}
    .pend-light table .plan-det-box tbody td{background:transparent !important;border-color:#cbd5e1 !important}
    .pend-light table .plan-det-box tbody tr:hover td{background:#f1f5f9 !important}
    .pend-light table .plan-chk-exc,.pend-light table input.plan-chk-exceeded{color:#dc2626 !important}
    .pend-light table [id$="-colmenu"]{background:#fff !important;border-color:#94a3b8 !important;box-shadow:0 12px 32px rgba(0,0,0,.25) !important}
  `;
  document.head.appendChild(st);
}
function pendToggleLightBg(){
  try { localStorage.setItem('pend_light_bg', pendIsLightBg() ? '0' : '1'); } catch(e){}
  fluxolabRenderPendencias();
}
window.pendToggleLightBg = pendToggleLightBg;

function fluxolabRenderPendencias() {
  if (_pendColDrag) {
    _pendRenderQueued = true;
    return;
  }
  const _activeTabNow = (typeof _fluxolabActiveTab !== 'undefined') ? _fluxolabActiveTab : '';
  const isComplexasTab = _activeTabNow === 'complexas';
  const isTermicasTab  = _activeTabNow === 'termicas';
  const panelId = isTermicasTab ? 'fluxolab-tab-termicas-panel' : (isComplexasTab ? 'fluxolab-tab-complexas-panel' : 'fluxolab-tab-pendencias-panel');
  const panel = document.getElementById(panelId);
  if (!panel) return;
  _pendInjectLightCss();
  panel.classList.toggle('pend-light', pendIsLightBg());
  if (typeof window._fluxolabEnsureModelosDatalist === 'function') {
    window._fluxolabEnsureModelosDatalist();
  }

  const headerIcon  = isTermicasTab ? '🔥' : (isComplexasTab ? '⚙️' : '🧩');
  const headerTitle = isTermicasTab ? 'Térmicas' : (isComplexasTab ? 'Complexas' : 'Pendências Mistas');
  const tblKey      = isTermicasTab ? 'termicas' : (isComplexasTab ? 'complexas' : 'mistas');
  const tblLabel    = isTermicasTab ? 'TÉRMICAS' : (isComplexasTab ? 'COMPLEXAS' : 'PENDÊNCIAS MISTAS');
  const tblColor    = isTermicasTab ? '#fb923c' : (isComplexasTab ? '#f472b6' : '#fbbf24');

  let html = `
    <div style="margin-bottom:24px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;justify-content:space-between">
      <div style="display:flex;align-items:center;gap:14px">
        <div style="background:var(--bg3);padding:10px;border-radius:12px;border:1px solid var(--border2);display:inline-flex;align-items:center;justify-content:center;box-shadow:inset 0 2px 10px rgba(0,0,0,0.3)">
          <span style="font-size:24px;line-height:1">${headerIcon}</span>
        </div>
        <div>
          <h2 style="font-size:22px;font-weight:900;color:var(--text);margin:0;letter-spacing:-0.02em">${headerTitle} <span style="font-size:10px;background:#4ade8022;color:#4ade80;padding:2px 6px;border-radius:4px;margin-left:6px;vertical-align:middle;text-transform:uppercase">Online</span></h2>
          <p style="font-size:13px;color:var(--muted);margin:4px 0 0">Modo Multiplayer: Qualquer alteração feita por você ou por outros usuários atualiza a tela em tempo real sem conflitos. Arraste a borda direita do cabeçalho para ajustar largura.</p>
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button type="button" onclick="pendToggleLightBg()" title="Alterna o fundo da tabela entre escuro e branco (fontes pretas)" style="background:var(--bg3);color:var(--muted);border:1px solid var(--border2);border-radius:8px;padding:8px 12px;font-size:11px;font-weight:800;cursor:pointer;font-family:var(--font)">${pendIsLightBg() ? '🌙 Fundo escuro' : '☀️ Fundo branco'}</button>
      <button type="button" onclick="pendResetColWidths('${tblKey}')" style="background:var(--bg3);color:var(--muted);border:1px solid var(--border2);border-radius:8px;padding:8px 12px;font-size:11px;font-weight:800;cursor:pointer;font-family:var(--font)">↺ Restaurar larguras</button>
      </div>
    </div>
  `;

  html += fluxolabRenderPendTable(tblLabel, tblKey, tblColor, tblColor);

  panel.innerHTML = html;
  pendInitResizeObserver();
  if (typeof updateActiveUsersInTables === 'function') updateActiveUsersInTables();
  if (typeof fluxolabSyncStickyTheads === 'function') fluxolabSyncStickyTheads();
}

function pendRefreshBolsoesLive() {
  if (typeof _fluxolabPendLoaded === 'undefined' || !_fluxolabPendLoaded || typeof _fluxolabPendenciasState === 'undefined') return;
  const _activeTabNow2 = (typeof _fluxolabActiveTab !== 'undefined') ? _fluxolabActiveTab : '';
  const tableName = _activeTabNow2 === 'termicas' ? 'termicas' : (_activeTabNow2 === 'complexas' ? 'complexas' : 'mistas');
  const rows = _fluxolabPendenciasState[tableName] || [];
  const labTooltipHdr = (typeof window.FLUXOLAB_LAB_TOOLTIP_HEADER === 'string') ? window.FLUXOLAB_LAB_TOOLTIP_HEADER : '';
  rows.forEach((row, idx) => {
    const isFilled = !!(row && row.modelo);
    const badgeEl = document.getElementById(`pnd-${tableName}-r${idx}-badge`);
    if (badgeEl) {
      const statsChk = isFilled ? fluxolabPlanGetChecklistStats(row.modelo) : { count: 0, media: 0 };
      const urgQtd = (isFilled && typeof _fluxolabModeloUrgenteQtd === 'function') ? _fluxolabModeloUrgenteQtd(row.modelo) : 0;
      const urgCor = (urgQtd && isFilled && typeof _fluxolabModeloUrgenteCor === 'function') ? _fluxolabModeloUrgenteCor(row.modelo) : (urgQtd ? 'red' : '');
      const urgBadgeHtml = (isFilled && typeof _fluxolabModeloUrgBadgesHtml === 'function')
        ? _fluxolabModeloUrgBadgesHtml(row.modelo)
        : ((urgQtd && typeof _fluxolabUrgBadge === 'function') ? _fluxolabUrgBadge(urgQtd, null, urgCor) : '');
      const okBadgeHtml = (isFilled && typeof window._fluxolabModeloOkBadgeHtml === 'function')
        ? window._fluxolabModeloOkBadgeHtml(row.modelo)
        : '';
      badgeEl.innerHTML = pendBadgeHtml(statsChk.count, isFilled, row.modelo) + urgBadgeHtml + okBadgeHtml;
    }
    const tr = (badgeEl && badgeEl.closest) ? badgeEl.closest('tr') : null;
    if (tr && tr.dataset.pndVirtual === '1') return;
    const statsBol = isFilled ? fluxolabPlanGetBolsaoStats(row.modelo) : { doca: 0, lab: 0 };
    const docaEl = document.getElementById(`pnd-${tableName}-r${idx}-doca`);
    if (docaEl) docaEl.textContent = isFilled ? (statsBol.doca || '-') : '';
    const labEl = document.getElementById(`pnd-${tableName}-r${idx}-lab`);
    if (labEl) {
      labEl.textContent = isFilled ? (statsBol.lab || '-') : '';
      labEl.title = (isFilled && typeof fluxolabPlanGetLabTooltip === 'function') ? fluxolabPlanGetLabTooltip(row.modelo) : labTooltipHdr;
    }
    const bolEl = document.getElementById(`pnd-${tableName}-r${idx}-bolsao`);
    if (bolEl) bolEl.innerHTML = isFilled ? pendBolsaoLocaisHtml(row.modelo) : '';
  });
  pendUpdateHeaderTotals(tableName);
  if (typeof updateActiveUsersInTables === 'function') updateActiveUsersInTables();
}
window.pendRefreshBolsoesLive = pendRefreshBolsoesLive;
// OTIMIZAÇÃO EGRESS/REALTIME: Pendências carrega sob demanda ao abrir a aba ou o modal flutuante.

