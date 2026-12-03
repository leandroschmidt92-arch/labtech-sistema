// ════════════════════════════════════════════════════════════════
// PLANEJAMENTO DO DIA (STATE, DRAG & DROP E MULTIPLAYER REALTIME)
// ════════════════════════════════════════════════════════════════
let _fluxolabPlanejamentoState = { tabela1: [], tabela2: [], tabela3: [] };
let _fluxolabPlanLoaded = false;
let _planSyncChannel = null;
let _planMediaSortDir = { tabela1: null, tabela2: null, tabela3: null }; // null | 'desc' | 'asc'
let _planMaiorDiaSortDir = { tabela1: null, tabela2: null, tabela3: null }; // null | 'desc' | 'asc'
var _planExpandedRows = typeof _planExpandedRows !== 'undefined'
  ? _planExpandedRows
  : { tabela1: new Set(), tabela2: new Set(), tabela3: new Set() };

function _planGetTrIndex(tr) {
  if (!tr) return -1;
  const attr = tr.getAttribute ? tr.getAttribute('data-plan-idx') : null;
  if (attr !== null && attr !== '') {
    const n = parseInt(attr, 10);
    if (!isNaN(n)) return n;
  }
  const tbody = tr.parentNode;
  if (!tbody) return -1;
  return Array.from(tbody.children).filter(c => !c.classList || !c.classList.contains('plan-det-row')).indexOf(tr);
}

function _planCaptureExpandedRows(tableName, list) {
  const exp = _planExpandedRows[tableName];
  if (!exp || !exp.size || !Array.isArray(list)) return null;
  const refs = new Set();
  exp.forEach(idx => {
    if (list[idx]) refs.add(list[idx]);
  });
  return refs;
}

function _planRestoreExpandedRows(tableName, refs, newList) {
  const next = new Set();
  if (refs && refs.size && Array.isArray(newList)) {
    newList.forEach((r, i) => {
      if (refs.has(r)) next.add(i);
    });
  }
  _planExpandedRows[tableName] = next;
}

// Quantidade mínima de linhas de cada tabela. Todas as tabelas são expansíveis:
// começam enxutas e mantêm sempre 1 linha vazia extra no final após a última
// linha preenchida, crescendo conforme novos modelos são digitados e retraindo
// automaticamente quando linhas são removidas/esvaziadas.
const FLUXOLAB_PLAN_MIN_ROWS = { tabela1: 1, tabela2: 1, tabela3: 1 };
const FLUXOLAB_PLAN_TABLE_LABELS = {
  tabela1: 'PROGRAMAÇÃO ENTRADA EM LOTE LABORATÓRIO',
  tabela2: 'PROJETOS',
  tabela3: 'PRIORIDADE DE SAÍDA'
};

// Uma linha "tem dado" se qualquer campo dela foi preenchido
function fluxolabPlanRowHasData(row) {
  return !!(row && (
    String(row.modelo || '').trim() !== '' ||
    String(row.chk_manual || '').trim() !== '' ||
    String(row.qtd_wms || '').trim() !== '' ||
    String(row.sugestao || '').trim() !== '' ||
    String(row.obs || '').trim() !== '' ||
    String(row.pecas || '').trim() !== ''
  ));
}

// Quantidade efetiva de checklists da linha (usa chk_manual quando definido, senão o total do modelo)
function fluxolabGetRowChkCount(row, statsChk) {
  if (!row || !String(row.modelo || '').trim()) return 0;
  const manual = String(row.chk_manual != null ? row.chk_manual : '').trim();
  if (manual !== '') {
    const n = parseInt(manual, 10);
    if (!isNaN(n) && n >= 0) return n;
  }
  const st = statsChk || fluxolabPlanGetChecklistStats(row.modelo);
  return st.count || 0;
}

function _planNormModel(m) {
  return (typeof _fluxolabNormModel === 'function')
    ? _fluxolabNormModel(m)
    : String(m || '').toUpperCase().replace(/\s+/g, '');
}

function _planRowHasOtherFields(r) {
  return !!(r && (
    String(r.qtd_wms || '').trim() !== '' ||
    String(r.sugestao || '').trim() !== '' ||
    String(r.obs || '').trim() !== '' ||
    String(r.pecas || '').trim() !== ''
  ));
}

// Quantidade máxima permitida na linha (nunca ultrapassa o total de checklists do modelo)
function fluxolabPlanGetMaxAllowedForRow(tableName, rowIdx, statsChk) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!Array.isArray(list) || !list[rowIdx]) return 0;
  const row = list[rowIdx];
  const mVal = String(row.modelo || '').trim();
  if (!mVal) return 0;
  const st = statsChk || fluxolabPlanGetChecklistStats(mVal);
  const totalModel = st.count || 0;
  const normTarget = _planNormModel(mVal);

  let otherManualSum = 0;
  list.forEach((r, i) => {
    if (i === rowIdx || !r || r.chk_auto_rem) return;
    if (String(r.chk_manual != null ? r.chk_manual : '').trim() === '') return;
    const rm = String(r.modelo || '').trim();
    if (!rm) return;
    if (_planNormModel(rm) === normTarget) {
      otherManualSum += fluxolabGetRowChkCount(r, st);
    }
  });

  return Math.max(0, totalModel - otherManualSum);
}

let _planCapToastAt = 0;
function _planNotifyChkCap(maxAllowed, totalModel) {
  const now = Date.now();
  if (now - _planCapToastAt < 1400) return;
  _planCapToastAt = now;
  const msg = totalModel <= 0
    ? 'Este modelo não possui checklists disponíveis (total: 0).'
    : `A divisão não pode ultrapassar o total do modelo (máximo disponível: ${maxAllowed} de ${totalModel}).`;
  if (typeof toast === 'function') toast(msg);
  else if (typeof showToast === 'function') showToast(msg, 'warn');
}

// Garante que nenhuma combinação de linhas (ou redução posterior de checklists) ultrapasse o total do modelo
function fluxolabPlanReconcileChkSplits(tableName, saveIfChanged) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!Array.isArray(list) || !list.length) return false;
  let changed = false;
  const byModel = new Map();

  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    const norm = _planNormModel(r.modelo);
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
          if (capped === 0 && !_planRowHasOtherFields(r)) {
            indicesToRemove.push(i);
            changed = true;
          } else if (String(capped) !== String(r.chk_manual)) {
            r.chk_manual = String(capped);
            changed = true;
          }
        } else {
          if (!_planRowHasOtherFields(r)) {
            indicesToRemove.push(i);
            changed = true;
          } else if (String(r.chk_manual) !== '0') {
            r.chk_manual = '0';
            changed = true;
          }
        }
      });
    } else if (unsplitIdx.length > 1) {
      for (let k = 1; k < unsplitIdx.length; k++) {
        list[unsplitIdx[k]].chk_manual = '0';
        changed = true;
      }
    }
  });

  if (indicesToRemove.length > 0) {
    indicesToRemove.sort((a, b) => b - a).forEach(idx => list.splice(idx, 1));
    fluxolabCompactPlanTable(tableName);
  }
  if (changed && saveIfChanged && _planCanWrite()) {
    _planMarkLocalDirty();
    fluxolabSavePlanejamentoDebounced();
  }
  return changed;
}

// Mantida por compatibilidade — divisão nunca ultrapassa o total
function fluxolabGetChkExcess() {
  return 0;
}

// Atualiza visualmente o aviso (sempre oculto pois a divisão é travada no total)
function fluxolabSyncChkExcessForModel(tableName, modeloName) {
  const list = _fluxolabPlanejamentoState[tableName];
  const mVal = String(modeloName || '').trim();
  if (!Array.isArray(list) || !mVal) return;
  const normTarget = _planNormModel(mVal);
  const statsChk = fluxolabPlanGetChecklistStats(mVal);

  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    if (_planNormModel(r.modelo) !== normTarget) return;

    const inpChk = document.getElementById(`plan-${tableName}-r${i}-chk_manual`);
    const excEl = document.getElementById(`plan-${tableName}-r${i}-chk-exc`);
    if (inpChk) {
      const eff = fluxolabGetRowChkCount(r, statsChk);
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
function fluxolabSyncChkInputElem(inpChk, rowObj, statsChk, excedente) {
  if (!inpChk) return;
  const mVal = rowObj && rowObj.modelo ? String(rowObj.modelo).trim() : '';
  const st = statsChk || (mVal ? fluxolabPlanGetChecklistStats(mVal) : { count: 0 });
  const hasMan = rowObj && String(rowObj.chk_manual != null ? rowObj.chk_manual : '').trim() !== '';
  inpChk.value = mVal ? (hasMan ? rowObj.chk_manual : (st.count || '-')) : '';
  const eff = fluxolabGetRowChkCount(rowObj, st);
  const exc = Number(excedente || 0);
  inpChk.classList.toggle('plan-chk-exceeded', exc > 0);
  inpChk.style.color = !mVal ? 'var(--muted)' : (exc > 0 ? '#f87171' : (eff > 0 ? '#4ade80' : '#f87171'));
  inpChk.readOnly = !mVal;
  inpChk.style.cursor = !mVal ? 'default' : 'text';
  inpChk.title = mVal ? `Clique para definir a quantidade de checklists manualmente (total do modelo: ${st.count || 0})` : '';
}

// Ajusta a tabela removendo linhas vazias extras do final ou adicionando a
// linha vazia final, respeitando o mínimo configurado (FLUXOLAB_PLAN_MIN_ROWS)
// e mantendo sempre 1 linha vazia extra após a última linha preenchida
// (para o usuário continuar digitando e expandir a tabela).
// Retorna true se o tamanho da lista foi alterado.
function fluxolabCompactPlanTable(tableName) {
  if (!Array.isArray(_fluxolabPlanejamentoState[tableName])) {
    _fluxolabPlanejamentoState[tableName] = [];
  }
  const list = _fluxolabPlanejamentoState[tableName];
  const minRows = FLUXOLAB_PLAN_MIN_ROWS[tableName] || 1;

  let lastFilledIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (fluxolabPlanRowHasData(list[i])) { lastFilledIdx = i; break; }
  }

  const desiredLength = Math.max(minRows, lastFilledIdx + 2);
  if (list.length > desiredLength) {
    _fluxolabPlanejamentoState[tableName] = list.slice(0, desiredLength);
    return true;
  }
  if (list.length < desiredLength) {
    while (list.length < desiredLength) {
      list.push({ modelo: '', chk_manual: '', chk_auto_rem: false, qtd_wms: '', sugestao: '', obs: '', pecas: '' });
    }
    return true;
  }
  return false;
}

// Re-renderiza a tabela sem apagar o campo em que o usuário ainda está
// digitando (adia enquanto o foco estiver dentro da mesma tabela).
function fluxolabScheduleRerender(tableName, retriesLeft) {
  if (retriesLeft === undefined) retriesLeft = 20;
  const active = document.activeElement;
  const stillEditingThisTable = active && active.id && active.id.indexOf(`plan-${tableName}-`) === 0;
  if (stillEditingThisTable && retriesLeft > 0) {
    setTimeout(() => fluxolabScheduleRerender(tableName, retriesLeft - 1), 250);
    return;
  }
  const activeId = active ? active.id : null;
  fluxolabRenderPlanejamento();
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) el.focus();
  }
}

const PLAN_DIRTY_BACKUP_LS_KEY = 'fluxolabPlanDirtyBackup_v1';
let _fluxolabPlanDirty = false;
let _fluxolabPlanInFlightJSON = null;
let _fluxolabPlanSaveQueued = false;

function _planClient() {
  return (typeof _supaAuthed === 'function') ? _supaAuthed() : (typeof _supa !== 'undefined' ? _supa : null);
}
function _planCanWrite() {
  if (typeof currentUser === 'undefined' || !currentUser) return false;
  if (currentUser.sector === 'VISUALIZAÇÃO') return false;
  const opView = document.getElementById('view-operador');
  if (opView && opView.classList.contains('active') && !currentUser.isAdmin) return false;
  return true;
}
function _planMarkLocalDirty() {
  if (!_planCanWrite()) return;
  _fluxolabPlanDirty = true;
  try {
    localStorage.setItem(PLAN_DIRTY_BACKUP_LS_KEY, JSON.stringify({
      ts: Date.now(),
      state: _fluxolabPlanejamentoState
    }));
  } catch (e) {}
}
function _planClearLocalDirty() {
  _fluxolabPlanDirty = false;
  try { localStorage.removeItem(PLAN_DIRTY_BACKUP_LS_KEY); } catch (e) {}
}

// Carrega o estado do Supabase
async function fluxolabLoadPlanejamento() {
  if (typeof currentUser === 'undefined' || !currentUser) return;
  const client = _planClient();
  let restoredFromDirtyBackup = false;
  if (client) {
    try {
      const {data, error} = await client.from('fluxolab_state').select('data').eq('key', 'planejamento_lote_dia').maybeSingle();
      if (!error && data && data.data) {
        _fluxolabPlanejamentoState = Object.assign({ tabela1: [], tabela2: [], tabela3: [] }, data.data);
      }
      if (error) console.warn('[plan] load erro:', error);
    } catch(e) { console.error('Erro ao carregar planejamento:', e); }

    try {
      const dirtyRaw = localStorage.getItem(PLAN_DIRTY_BACKUP_LS_KEY);
      if (dirtyRaw && _planCanWrite()) {
        const parsed = JSON.parse(dirtyRaw);
        if (parsed && parsed.state && parsed.ts && (Date.now() - parsed.ts < 120000)) {
          _fluxolabPlanejamentoState = Object.assign({ tabela1: [], tabela2: [], tabela3: [] }, parsed.state);
          restoredFromDirtyBackup = true;
        } else {
          localStorage.removeItem(PLAN_DIRTY_BACKUP_LS_KEY);
        }
      }
    } catch (e) {}
    
    // Configura o sincronismo em tempo real (Multiplayer) — nunca bloqueia o loaded
    if (!_planSyncChannel) {
      _planSyncChannel = true;
      try {
        if (typeof window._fluxolabStateOn === 'function') {
          window._fluxolabStateOn('planejamento_lote_dia', payload => {
            if (payload.new && payload.new.data) {
              fluxolabApplyRemoteSync(payload.new.data);
            }
          });
        } else {
          console.warn('[plan] _fluxolabStateOn indisponível — sync realtime desligado');
        }
      } catch (e) {
        console.warn('[plan] falha ao registrar realtime:', e);
      }
    }
  }
  
  // Garantir linhas mínimas
  ['tabela1', 'tabela2', 'tabela3'].forEach(t => {
    if (!Array.isArray(_fluxolabPlanejamentoState[t])) _fluxolabPlanejamentoState[t] = [];
    const minRows = FLUXOLAB_PLAN_MIN_ROWS[t] || 5;
    while (_fluxolabPlanejamentoState[t].length < minRows) {
      _fluxolabPlanejamentoState[t].push({ modelo: '', chk_manual: '', chk_auto_rem: false, qtd_wms: '', sugestao: '', obs: '', pecas: '' });
    }
    fluxolabCompactPlanTable(t);
  });
  
  _fluxolabPlanLoaded = true;
  if (!restoredFromDirtyBackup) {
    try { _fluxolabPlanLastSavedJSON = JSON.stringify(_fluxolabPlanejamentoState); } catch (e) { _fluxolabPlanLastSavedJSON = null; }
  } else {
    _fluxolabPlanLastSavedJSON = null;
    fluxolabSavePlanejamentoNow(true);
  }
  
  if (typeof _fluxolabActiveTab !== 'undefined' && _fluxolabActiveTab === 'planejamento') {
    fluxolabRenderPlanejamento();
  }
}

// Salva o estado no Supabase
const FLUXOLAB_SAVE_DEBOUNCE_MS = 800;
let _fluxolabPlanSaveTimer;
let _fluxolabPlanLastSavedJSON = null;
let _fluxolabPlanSaving = false;

async function fluxolabSavePlanejamentoNow(force) {
  if (!_fluxolabPlanLoaded) return false;
  if (!_planCanWrite()) return false;
  const client = _planClient();
  if (!client) return false;
  clearTimeout(_fluxolabPlanSaveTimer);
  if (_fluxolabPlanSaving) {
    _fluxolabPlanSaveQueued = true;
    return false;
  }
  let snap;
  try { snap = JSON.stringify(_fluxolabPlanejamentoState); } catch (e) { snap = null; }
  if (!force && snap && snap === _fluxolabPlanLastSavedJSON) {
    _planClearLocalDirty();
    return true;
  }
  _fluxolabPlanSaving = true;
  _fluxolabPlanInFlightJSON = snap;
  try {
    let { error } = await client.from('fluxolab_state').upsert(
      { key: 'planejamento_lote_dia', data: _fluxolabPlanejamentoState, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    if (error) {
      const retry = await client.from('fluxolab_state').upsert(
        { key: 'planejamento_lote_dia', data: _fluxolabPlanejamentoState },
        { onConflict: 'key' }
      );
      error = retry.error;
    }
    if (error) {
      console.warn('[plan] save erro:', error);
      return false;
    }
    _fluxolabPlanLastSavedJSON = snap;
    const currentSnap = JSON.stringify(_fluxolabPlanejamentoState);
    if (currentSnap === snap) {
      _planClearLocalDirty();
    } else {
      _fluxolabPlanSaveQueued = true;
    }
    return true;
  } catch (e) {
    console.warn('[plan] save falhou:', e);
    return false;
  } finally {
    _fluxolabPlanSaving = false;
    _fluxolabPlanInFlightJSON = null;
    if (_fluxolabPlanSaveQueued) {
      _fluxolabPlanSaveQueued = false;
      setTimeout(() => { fluxolabSavePlanejamentoNow(true); }, 50);
    }
  }
}

function fluxolabSavePlanejamentoDebounced() {
  if (!_fluxolabPlanLoaded || !_planCanWrite()) return;
  _planMarkLocalDirty();
  clearTimeout(_fluxolabPlanSaveTimer);
  _fluxolabPlanSaveTimer = setTimeout(() => { fluxolabSavePlanejamentoNow(); }, FLUXOLAB_SAVE_DEBOUNCE_MS);
}

// Garante flush ao sair / ocultar a página
if (typeof window !== 'undefined' && !window._planFlushBound) {
  window._planFlushBound = true;
  window.addEventListener('beforeunload', () => {
    try {
      if (_fluxolabPlanLoaded && _fluxolabPlanDirty) {
        fluxolabSavePlanejamentoNow(true);
      }
    } catch (e) {}
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      try { if (_fluxolabPlanDirty) fluxolabSavePlanejamentoNow(true); } catch (e) {}
    }
  });
}

// Aplica as atualizações que vieram de outros usuários (Tempo Real)
function fluxolabApplyRemoteSync(remoteData) {
  if (!_fluxolabPlanLoaded || !remoteData) return;

  try {
    const remoteSnap = JSON.stringify(Object.assign({ tabela1: [], tabela2: [], tabela3: [] }, remoteData));
    if (remoteSnap === _fluxolabPlanLastSavedJSON || remoteSnap === _fluxolabPlanInFlightJSON) return;
    if (_fluxolabPlanDirty || _fluxolabPlanSaving) return;
  } catch (e) {}
  
  ['tabela1', 'tabela2', 'tabela3'].forEach(t => {
    if (!remoteData[t]) return;
    
    // Se outro usuário removeu ou adicionou linhas, sincroniza o tamanho da tabela local
    if (_fluxolabPlanejamentoState[t].length > remoteData[t].length) {
      _fluxolabPlanejamentoState[t].length = remoteData[t].length;
      if (typeof _fluxolabActiveTab !== 'undefined' && _fluxolabActiveTab === 'planejamento') {
        fluxolabScheduleRerender(t);
      }
    } else if (_fluxolabPlanejamentoState[t].length < remoteData[t].length) {
      if (typeof _fluxolabActiveTab !== 'undefined' && _fluxolabActiveTab === 'planejamento') {
        fluxolabScheduleRerender(t);
      }
    }
    
    for (let i = 0; i < remoteData[t].length; i++) {
      if (!_fluxolabPlanejamentoState[t][i]) _fluxolabPlanejamentoState[t][i] = { modelo: '', chk_manual: '', chk_auto_rem: false, qtd_wms: '', sugestao: '', obs: '', pecas: '' };
      
      const remoteRow = remoteData[t][i];
      const localRow = _fluxolabPlanejamentoState[t][i];
      localRow.chk_auto_rem = !!remoteRow.chk_auto_rem;
      
      ['modelo', 'chk_manual', 'qtd_wms', 'sugestao', 'obs', 'pecas'].forEach(f => {
        const val = remoteRow[f] || '';
        localRow[f] = val; // Atualiza a memória local
        
        // Atualiza a tela discretamente, APENAS se o usuário não estiver digitando neste campo agora
        const inpId = `plan-${t}-r${i}-${f}`;
        const inpElem = document.getElementById(inpId);
        if (inpElem && document.activeElement !== inpElem) {
          if (f === 'chk_manual') {
            fluxolabSyncChkInputElem(inpElem, localRow);
          } else {
            inpElem.value = val;
          }
          
          // Se for modelo, precisa recalcular Checklists/Bolsões visualmente
          if (f === 'modelo') {
            const statsChk = val ? fluxolabPlanGetChecklistStats(val) : { count: 0, media: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
            const statsBol = val ? fluxolabPlanGetBolsaoStats(val) : { doca: 0, lab: 0, qual: 0 };
            
            const inpChk = document.getElementById(`plan-${t}-r${i}-chk_manual`);
            const cellMedia = document.getElementById(`plan-${t}-r${i}-media`);
            const cellMaiorDia = document.getElementById(`plan-${t}-r${i}-maiordia`);
            const cellDoca = document.getElementById(`plan-${t}-r${i}-doca`);
            const cellLab = document.getElementById(`plan-${t}-r${i}-lab`);
            const cellQual = document.getElementById(`plan-${t}-r${i}-qual`);
            const cellBadge = document.getElementById(`plan-${t}-r${i}-badge`);
            
            if (inpChk && document.activeElement !== inpChk) {
              fluxolabSyncChkInputElem(inpChk, localRow, statsChk);
            }
            if (cellMedia) { cellMedia.innerText = val ? (statsChk.media || '-') : ''; cellMedia.style.color = statsChk.count > 0 ? 'var(--text)' : 'var(--muted)'; }
            if (cellMaiorDia) {
              cellMaiorDia.innerHTML = val ? planMaiorDiaHtml(statsChk) : '';
              cellMaiorDia.title = val ? planMaiorDiaTooltip(statsChk) : '';
            }
            if (cellDoca) cellDoca.innerText = val ? (statsBol.doca || '-') : '';
            if (cellLab) {
              cellLab.innerText = val ? (statsBol.lab || '-') : '';
              cellLab.title = val ? fluxolabPlanGetLabTooltip(val) : FLUXOLAB_LAB_TOOLTIP_HEADER;
            }
            if (cellQual) cellQual.innerText = val ? (statsBol.qual || '-') : '';
            if (cellBadge) cellBadge.innerHTML = planBadgeHtml(statsChk.count, !!val, statsChk.urgencias, statsChk.trocas, statsChk.urgenciasTT, val);
            planSyncRowExpandState(t, i, localRow, statsChk);
          }
        }
      });
    }
    for (let i = 0; i < remoteData[t].length; i++) {
      const lr = _fluxolabPlanejamentoState[t][i];
      if (lr && lr.modelo) fluxolabSyncChkExcessForModel(t, lr.modelo);
    }
    if (fluxolabCompactPlanTable(t)) {
      if (typeof _fluxolabActiveTab !== 'undefined' && _fluxolabActiveTab === 'planejamento') {
        fluxolabScheduleRerender(t);
      }
    }
    fluxolabUpdateTotalChk(t);
  });

  try { _fluxolabPlanLastSavedJSON = JSON.stringify(_fluxolabPlanejamentoState); } catch (e) {}
}

// Atualização local pelo usuário atual
function fluxolabUpdateRowElem(elem, tableName, field, isCommit) {
  const tr = elem.closest('tr');
  if (!tr) return;
  const tbody = tr.parentNode;
  const index = _planGetTrIndex(tr);
  
  if (!_fluxolabPlanejamentoState[tableName]) return;
  if (!_fluxolabPlanejamentoState[tableName][index]) return;
  
  const value = elem.value;
  const prevValue = _fluxolabPlanejamentoState[tableName][index][field] || '';
  let needColorRerender = false;
  if (field === 'modelo' && prevValue !== value && String(value || '').trim()) {
    const norm = _planNormModel(value);
    const statsChk = fluxolabPlanGetChecklistStats(value);
    const totalCount = statsChk.count || 0;
    let otherCount = 0;
    let allocated = 0;
    (_fluxolabPlanejamentoState[tableName] || []).forEach((r, i) => {
      if (i === index || !r || !r.modelo) return;
      if (_planNormModel(r.modelo) === norm) {
        otherCount++;
        allocated += fluxolabGetRowChkCount(r, statsChk);
      }
    });
    if (otherCount > 0) {
      if (allocated >= totalCount) {
        if (isCommit) {
          elem.value = '';
          _fluxolabPlanejamentoState[tableName][index].modelo = '';
          _fluxolabPlanejamentoState[tableName][index].chk_manual = '';
          _fluxolabPlanejamentoState[tableName][index].chk_auto_rem = false;
          alert(`Este modelo já está na tabela com toda a quantidade de checklists alocada (${totalCount}).\n\nPara dividir a quantidade, altere o número diretamente na coluna Checklists.`);
          fluxolabCompactPlanTable(tableName);
          fluxolabSavePlanejamentoNow(true);
          fluxolabRenderPlanejamento();
          return;
        }
        _fluxolabPlanejamentoState[tableName][index][field] = value;
        _fluxolabPlanejamentoState[tableName][index].chk_manual = '0';
        _fluxolabPlanejamentoState[tableName][index].chk_auto_rem = false;
      } else {
        _fluxolabPlanejamentoState[tableName][index][field] = value;
        _fluxolabPlanejamentoState[tableName][index].chk_manual = String(totalCount - allocated);
        _fluxolabPlanejamentoState[tableName][index].chk_auto_rem = false;
        needColorRerender = true;
      }
    } else {
      _fluxolabPlanejamentoState[tableName][index][field] = value;
      _fluxolabPlanejamentoState[tableName][index].chk_manual = '';
      _fluxolabPlanejamentoState[tableName][index].chk_auto_rem = false;
    }
  } else {
    _fluxolabPlanejamentoState[tableName][index][field] = value;
    if (field === 'modelo' && prevValue !== value) {
      _fluxolabPlanejamentoState[tableName][index].chk_manual = '';
      _fluxolabPlanejamentoState[tableName][index].chk_auto_rem = false;
    }
  }
  
  const isLastRow = index === _fluxolabPlanejamentoState[tableName].length - 1;
  const rowHasData = fluxolabPlanRowHasData(_fluxolabPlanejamentoState[tableName][index]);

  if (isLastRow && rowHasData) {
    // Tabela EXPANDE: última linha foi preenchida, adiciona uma nova linha
    // vazia no final imediatamente no estado e no DOM sem perder o foco do campo atual.
    const newIdx = _fluxolabPlanejamentoState[tableName].length;
    const newRow = { modelo: '', chk_manual: '', chk_auto_rem: false, qtd_wms: '', sugestao: '', obs: '', pecas: '' };
    _fluxolabPlanejamentoState[tableName].push(newRow);
    try {
      const savedSizes = JSON.parse(localStorage.getItem('fluxolabPlanSizes') || '{}');
      const themeColor = tableName === 'tabela1' ? '#22d3ee' : (tableName === 'tabela2' ? '#a78bfa' : '#fb923c');
      tbody.insertAdjacentHTML('beforeend', fluxolabBuildPlanRowHtml(tableName, newRow, newIdx, themeColor, savedSizes));
    } catch (e) {
      setTimeout(() => fluxolabScheduleRerender(tableName), 10);
    }
  }
  
  fluxolabSavePlanejamentoDebounced();
  
  // Tabela RETRAI: se ao editar este campo a linha ficou vazia (ex.: usuário
  // apagou o modelo), remove linhas vazias sobrando no final, sem nunca
  // descer abaixo do mínimo configurado (FLUXOLAB_PLAN_MIN_ROWS).
  if (!rowHasData) {
    const compacted = fluxolabCompactPlanTable(tableName);
    if (compacted) {
      setTimeout(() => fluxolabScheduleRerender(tableName), 10);
    }
  }
  
  if (field === 'modelo') {
    const statsChk = value ? fluxolabPlanGetChecklistStats(value) : { count: 0, media: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
    const statsBol = value ? fluxolabPlanGetBolsaoStats(value) : { doca: 0, lab: 0, qual: 0 };
    const rowObj = _fluxolabPlanejamentoState[tableName][index];
    
    const inpChk = document.getElementById(`plan-${tableName}-r${index}-chk_manual`);
    const cellMedia = document.getElementById(`plan-${tableName}-r${index}-media`);
    const cellMaiorDia = document.getElementById(`plan-${tableName}-r${index}-maiordia`);
    const cellDoca = document.getElementById(`plan-${tableName}-r${index}-doca`);
    const cellLab = document.getElementById(`plan-${tableName}-r${index}-lab`);
    const cellQual = document.getElementById(`plan-${tableName}-r${index}-qual`);
    const cellBadge = document.getElementById(`plan-${tableName}-r${index}-badge`);
    
    fluxolabSyncChkInputElem(inpChk, rowObj, statsChk);
    if (cellMedia) { cellMedia.innerText = value ? (statsChk.media || '-') : ''; cellMedia.style.color = statsChk.count > 0 ? 'var(--text)' : 'var(--muted)'; }
    if (cellMaiorDia) {
      cellMaiorDia.innerHTML = value ? planMaiorDiaHtml(statsChk) : '';
      cellMaiorDia.title = value ? planMaiorDiaTooltip(statsChk) : '';
    }
    if (cellDoca) cellDoca.innerText = value ? (statsBol.doca || '-') : '';
    if (cellLab) {
      cellLab.innerText = value ? (statsBol.lab || '-') : '';
      cellLab.title = value ? fluxolabPlanGetLabTooltip(value) : FLUXOLAB_LAB_TOOLTIP_HEADER;
    }
    if (cellQual) cellQual.innerText = value ? (statsBol.qual || '-') : '';
    if (cellBadge) cellBadge.innerHTML = planBadgeHtml(statsChk.count, !!value, statsChk.urgencias, statsChk.trocas, statsChk.urgenciasTT, value);
    planSyncRowExpandState(tableName, index, rowObj, statsChk);
    fluxolabUpdateTotalChk(tableName);
    if (needColorRerender) {
      setTimeout(() => fluxolabScheduleRerender(tableName), 10);
    }
  }
}

let _planChkCommitTimers = {};

// Edição manual da coluna Checklists (durante digitação — travada para nunca ultrapassar o total do modelo)
function fluxolabUpdateRowChkInput(elem, tableName) {
  const tr = elem.closest('tr');
  if (!tr) return;
  const index = _planGetTrIndex(tr);
  if (!_fluxolabPlanejamentoState[tableName] || !_fluxolabPlanejamentoState[tableName][index]) return;

  const row = _fluxolabPlanejamentoState[tableName][index];
  const statsChk = row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { count: 0 };
  const totalModel = statsChk.count || 0;
  const maxAllowed = fluxolabPlanGetMaxAllowedForRow(tableName, index, statsChk);

  let cleaned = String(elem.value || '').replace(/[^\d]/g, '');
  if (cleaned !== '') {
    const n = parseInt(cleaned, 10);
    if (!isNaN(n) && n > maxAllowed) {
      cleaned = maxAllowed > 0 ? String(maxAllowed) : '';
      _planNotifyChkCap(maxAllowed, totalModel);
    }
  }
  if (elem.value !== cleaned) elem.value = cleaned;
  row.chk_manual = cleaned;
  row.chk_auto_rem = false;

  const eff = fluxolabGetRowChkCount(row, statsChk);
  elem.classList.remove('plan-chk-exceeded');
  elem.style.color = !row.modelo ? 'var(--muted)' : (eff > 0 ? '#4ade80' : '#f87171');

  fluxolabSyncChkExcessForModel(tableName, row.modelo);
  fluxolabUpdateTotalChk(tableName);
  fluxolabSavePlanejamentoDebounced();

  const timerKey = `${tableName}:${index}`;
  clearTimeout(_planChkCommitTimers[timerKey]);
  if (cleaned !== '') {
    _planChkCommitTimers[timerKey] = setTimeout(() => {
      fluxolabCommitRowChkByIndex(tableName, index, true);
    }, 500);
  }
}

// Confirmação da quantia manual de Checklists (ao sair do campo ou pressionar Enter)
function fluxolabCommitRowChk(elem, tableName) {
  const tr = elem.closest('tr');
  if (!tr) return;
  const index = _planGetTrIndex(tr);
  clearTimeout(_planChkCommitTimers[`${tableName}:${index}`]);
  fluxolabCommitRowChkByIndex(tableName, index, false);
}

// Calcula o restante que faltou para completar o total do modelo e insere/atualiza
// automaticamente na última linha da tabela (sem nunca ultrapassar o total do modelo).
function fluxolabCommitRowChkByIndex(tableName, index, fromDebounce) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!Array.isArray(list) || !list[index]) return;

  const row = list[index];
  const elem = document.getElementById(`plan-${tableName}-r${index}-chk_manual`);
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

  const normTarget = _planNormModel(modeloTxt);
  const sameIndices = [];
  list.forEach((r, i) => {
    if (!r || !String(r.modelo || '').trim()) return;
    if (_planNormModel(r.modelo) === normTarget) sameIndices.push(i);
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

  const otherManual = sameIndices.filter(i => {
    if (i === index) return false;
    const r = list[i];
    return r && !r.chk_auto_rem && String(r.chk_manual != null ? r.chk_manual : '').trim() !== '';
  });
  const otherManualSum = otherManual.reduce((s, i) => s + fluxolabGetRowChkCount(list[i], statsChk), 0);
  const maxAllowed = Math.max(0, totalModel - otherManualSum);

  let val = raw !== '' ? parseInt(raw, 10) : NaN;
  if (!isNaN(val) && val > maxAllowed) {
    val = maxAllowed;
    row.chk_manual = maxAllowed > 0 ? String(maxAllowed) : '';
    raw = row.chk_manual;
    if (elem) elem.value = row.chk_manual;
    _planNotifyChkCap(maxAllowed, totalModel);
  }

  const rowHasOtherFields = _planRowHasOtherFields;

  const rerenderPreservingFocus = (removedIdx) => {
    const run = () => {
      const activeEl = document.activeElement;
      let activeId = activeEl && activeEl.id ? activeEl.id : null;
      if (typeof removedIdx === 'number' && removedIdx >= 0 && activeId) {
        const prefix = `plan-${tableName}-r`;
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
      fluxolabRenderPlanejamento();
      if (activeId) {
        const restored = document.getElementById(activeId);
        if (restored) {
          window._planRestoringChkFocus = true;
          try { restored.focus(); } finally { window._planRestoringChkFocus = false; }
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
      if (elem) fluxolabSyncChkInputElem(elem, row, statsChk);
      if (autoRemIdx >= 0) {
        if (!rowHasOtherFields(list[autoRemIdx])) {
          list.splice(autoRemIdx, 1);
          fluxolabCompactPlanTable(tableName);
          fluxolabSavePlanejamentoNow();
          rerenderPreservingFocus(autoRemIdx);
          return;
        } else {
          list[autoRemIdx].chk_manual = '0';
          const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        }
      }
    } else {
      const faltante = Math.max(0, totalModel - otherManualSum);
      if (autoRemIdx >= 0) {
        row.chk_manual = '0';
        row.chk_auto_rem = false;
        if (faltante > 0) {
          list[autoRemIdx].chk_manual = String(faltante);
          const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        } else if (!rowHasOtherFields(list[autoRemIdx])) {
          list.splice(autoRemIdx, 1);
          fluxolabCompactPlanTable(tableName);
          fluxolabSavePlanejamentoNow();
          rerenderPreservingFocus(autoRemIdx);
          return;
        } else {
          list[autoRemIdx].chk_manual = '0';
          const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
          if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk);
        }
        if (elem) fluxolabSyncChkInputElem(elem, row, statsChk, 0);
      } else if (faltante > 0) {
        row.chk_manual = String(faltante);
        row.chk_auto_rem = true;
        if (elem) fluxolabSyncChkInputElem(elem, row, statsChk, 0);
      } else if (!rowHasOtherFields(row) && index !== sameIndices[0]) {
        list.splice(index, 1);
        fluxolabCompactPlanTable(tableName);
        fluxolabSavePlanejamentoNow();
        rerenderPreservingFocus(index);
        return;
      } else {
        row.chk_manual = '0';
        row.chk_auto_rem = false;
        if (elem) fluxolabSyncChkInputElem(elem, row, statsChk, 0);
      }
    }
    fluxolabSyncChkExcessForModel(tableName, modeloTxt);
    fluxolabUpdateTotalChk(tableName);
    fluxolabSavePlanejamentoDebounced();
    return;
  }

  row.chk_auto_rem = false;

  // Se é a única definição manual e o valor digitado já é igual ao total do modelo, volta ao automático sem criar linha extra
  if (otherManual.length === 0 && val === totalModel) {
    row.chk_manual = '';
    if (elem) fluxolabSyncChkInputElem(elem, row, statsChk, 0);
    if (autoRemIdx >= 0) {
      if (!rowHasOtherFields(list[autoRemIdx])) {
        list.splice(autoRemIdx, 1);
        fluxolabCompactPlanTable(tableName);
        fluxolabSavePlanejamentoNow();
        rerenderPreservingFocus(autoRemIdx);
        return;
      } else {
        list[autoRemIdx].chk_manual = '0';
        const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
      }
    }
    fluxolabSyncChkExcessForModel(tableName, modeloTxt);
    fluxolabUpdateTotalChk(tableName);
    fluxolabSavePlanejamentoDebounced();
    return;
  }

  if (totalModel > 0) {
    const sumManual = otherManualSum + val;
    const faltante = Math.max(0, totalModel - sumManual);

    if (faltante > 0) {
      if (autoRemIdx >= 0) {
        // Já existe uma linha automática de restante para este modelo: atualiza a quantia faltante nela
        list[autoRemIdx].chk_manual = String(faltante);
        const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
        fluxolabSyncChkExcessForModel(tableName, modeloTxt);
        fluxolabUpdateTotalChk(tableName);
        fluxolabSavePlanejamentoNow();
        return;
      } else {
        // Insere automaticamente na última linha preenchida da tabela com a quantia faltante
        let lastFilledIdx = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (fluxolabPlanRowHasData(list[i])) { lastFilledIdx = i; break; }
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
        if (insertPos < list.length && !fluxolabPlanRowHasData(list[insertPos])) {
          list[insertPos] = remainderRow;
        } else {
          list.splice(insertPos, 0, remainderRow);
        }
        fluxolabCompactPlanTable(tableName);
        fluxolabSavePlanejamentoNow();
        rerenderPreservingFocus();
        return;
      }
    } else if (autoRemIdx >= 0) {
      if (!rowHasOtherFields(list[autoRemIdx])) {
        list.splice(autoRemIdx, 1);
        fluxolabCompactPlanTable(tableName);
        fluxolabSavePlanejamentoNow();
        rerenderPreservingFocus(autoRemIdx);
        return;
      } else {
        list[autoRemIdx].chk_manual = '0';
        const remEl = document.getElementById(`plan-${tableName}-r${autoRemIdx}-chk_manual`);
        if (remEl) fluxolabSyncChkInputElem(remEl, list[autoRemIdx], statsChk, 0);
        fluxolabSyncChkExcessForModel(tableName, modeloTxt);
        fluxolabUpdateTotalChk(tableName);
        fluxolabSavePlanejamentoNow();
        return;
      }
    }
  }

  fluxolabSyncChkExcessForModel(tableName, modeloTxt);
  fluxolabUpdateTotalChk(tableName);
  fluxolabSavePlanejamentoDebounced();
}

function fluxolabClearPlanTable(tableName) {
  const label = FLUXOLAB_PLAN_TABLE_LABELS[tableName] || tableName;
  if (confirm(`Tem certeza que deseja limpar a tabela "${label}"? Os ajustes de tamanho das colunas não serão perdidos.`)) {
    // Ao limpar tudo, não sobra nenhum modelo adicionado, então a tabela
    // retrai direto para o mínimo configurado.
    const minRows = FLUXOLAB_PLAN_MIN_ROWS[tableName] || 1;
    _fluxolabPlanejamentoState[tableName] = [];
    for (let i = 0; i < minRows; i++) {
      _fluxolabPlanejamentoState[tableName].push({ modelo: '', chk_manual: '', qtd_wms: '', sugestao: '', obs: '', pecas: '' });
    }
    _planExpandedRows[tableName] = new Set();
    _planMarkLocalDirty();
    fluxolabSavePlanejamentoNow(true);
    fluxolabRenderPlanejamento();
  }
}

function fluxolabRemovePlanRow(tableName, idx) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!Array.isArray(list) || idx < 0 || idx >= list.length) return;
  const row = list[idx] || {};
  const modeloTxt = String(row.modelo || '').trim();
  const msg = modeloTxt
    ? `Tem certeza que deseja remover a ${idx + 1}ª linha (${modeloTxt})?`
    : `Tem certeza que deseja remover a ${idx + 1}ª linha?`;
  if (!confirm(msg)) return;

  const expRefs = _planCaptureExpandedRows(tableName, list);
  list.splice(idx, 1);

  const minRows = FLUXOLAB_PLAN_MIN_ROWS[tableName] || 1;
  while (list.length < minRows) {
    list.push({ modelo: '', chk_manual: '', qtd_wms: '', sugestao: '', obs: '', pecas: '' });
  }
  fluxolabCompactPlanTable(tableName);
  _planRestoreExpandedRows(tableName, expRefs, list);
  _planMarkLocalDirty();
  fluxolabSavePlanejamentoNow(true);
  fluxolabRenderPlanejamento();
}

// Ordena a tabela pela coluna "Média Dias" (clique alterna maior→menor / menor→maior)
function fluxolabSortPlanByMedia(tableName) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!list || !list.length) return;

  const expRefs = _planCaptureExpandedRows(tableName, list);
  const currentDir = _planMediaSortDir[tableName];
  const nextDir = currentDir === 'desc' ? 'asc' : 'desc';
  _planMediaSortDir[tableName] = nextDir;

  // Separa linhas preenchidas das vazias — vazias permanecem sempre no final
  const filled = [];
  const empty = [];
  list.forEach(row => {
    if (row.modelo) {
      filled.push({ row, media: fluxolabPlanGetChecklistStats(row.modelo).media || 0 });
    } else {
      empty.push(row);
    }
  });

  filled.sort((a, b) => nextDir === 'desc' ? (b.media - a.media) : (a.media - b.media));

  _fluxolabPlanejamentoState[tableName] = filled.map(x => x.row).concat(empty);
  _planRestoreExpandedRows(tableName, expRefs, _fluxolabPlanejamentoState[tableName]);

  fluxolabSavePlanejamentoDebounced();
  fluxolabRenderPlanejamento();
}

// Ordena a tabela pela coluna "Maior Dia" (maior tempo em aberto entre os checklists do modelo)
function fluxolabSortPlanByMaiorDia(tableName) {
  const list = _fluxolabPlanejamentoState[tableName];
  if (!list || !list.length) return;

  const expRefs = _planCaptureExpandedRows(tableName, list);
  const currentDir = _planMaiorDiaSortDir[tableName];
  const nextDir = currentDir === 'desc' ? 'asc' : 'desc';
  _planMaiorDiaSortDir[tableName] = nextDir;

  const filled = [];
  const empty = [];
  list.forEach(row => {
    if (row.modelo) {
      const st = fluxolabPlanGetChecklistStats(row.modelo);
      filled.push({ row, maxAberto: st.maxAberto || 0, media: st.media || 0 });
    } else {
      empty.push(row);
    }
  });

  filled.sort((a, b) => {
    const diff = nextDir === 'desc' ? (b.maxAberto - a.maxAberto) : (a.maxAberto - b.maxAberto);
    if (diff !== 0) return diff;
    return nextDir === 'desc' ? (b.media - a.media) : (a.media - b.media);
  });

  _fluxolabPlanejamentoState[tableName] = filled.map(x => x.row).concat(empty);
  _planRestoreExpandedRows(tableName, expRefs, _fluxolabPlanejamentoState[tableName]);

  fluxolabSavePlanejamentoDebounced();
  fluxolabRenderPlanejamento();
}
window.fluxolabSortPlanByMaiorDia = fluxolabSortPlanByMaiorDia;

// HTML e tooltip da célula "Maior Dia" (pedido com maior Dias em Aberto entre os agrupados)
function planMaiorDiaHtml(stats) {
  if (!stats || !stats.count || !stats.maxAberto) return '-';
  const dias = stats.maxAberto;
  const color = dias > 19 ? '#ef4444' : '#ffffff';
  return `<span style="font-size:18px;font-weight:900;color:${color};font-family:var(--mono);line-height:1">${dias}d</span>`;
}

function planMaiorDiaTooltip(stats) {
  if (!stats || !stats.count || !stats.maxAberto) return 'Maior tempo em aberto entre os checklists deste modelo';
  let pedMax = '';
  if (Array.isArray(stats.rows) && stats.keys && stats.keys.kAberto) {
    const kAb = stats.keys.kAberto;
    const kPed = stats.keys.kPedido;
    for (let i = 0; i < stats.rows.length; i++) {
      const r = stats.rows[i];
      if (parseInt(r[kAb], 10) === stats.maxAberto) {
        if (kPed && r[kPed]) pedMax = String(r[kPed]).trim();
        break;
      }
    }
  }
  return pedMax
    ? `Pedido com maior tempo em aberto deste modelo: Pedido ${pedMax} (${stats.maxAberto}d)`
    : `Maior tempo em aberto entre os checklists deste modelo: ${stats.maxAberto}d`;
}

// DRAG & DROP
let _planDraggedTr = null;
let _planDraggedTableName = null;

function planDragStartTr(e, tableName) {
  if (!e.currentTarget || (e.currentTarget.classList && e.currentTarget.classList.contains('plan-det-row')) || e.currentTarget.getAttribute('data-plan-idx') === null) return;
  _planDraggedTr = e.currentTarget;
  _planDraggedTableName = tableName;
  e.dataTransfer.effectAllowed = 'move';
  setTimeout(() => { if (_planDraggedTr) _planDraggedTr.style.opacity = '0.4'; }, 0);
}
function planDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  e.currentTarget.style.borderTop = '2px solid var(--accent)';
}
function planDragLeave(e) {
  e.currentTarget.style.borderTop = '';
}
function planDropTr(e, tableName) {
  e.preventDefault();
  const dropTr = e.currentTarget;
  dropTr.style.borderTop = '';
  
  if (_planDraggedTableName === tableName && _planDraggedTr && _planDraggedTr !== dropTr) {
    const oldIdx = _planGetTrIndex(_planDraggedTr);
    const newIdx = _planGetTrIndex(dropTr);
    const list = _fluxolabPlanejamentoState[tableName];
    if (Array.isArray(list) && oldIdx >= 0 && newIdx >= 0 && oldIdx !== newIdx && oldIdx < list.length && newIdx < list.length) {
      const expRefs = _planCaptureExpandedRows(tableName, list);
      const item = list.splice(oldIdx, 1)[0];
      list.splice(newIdx, 0, item);
      fluxolabCompactPlanTable(tableName);
      _planRestoreExpandedRows(tableName, expRefs, list);
      fluxolabRenderPlanejamento();
      fluxolabSavePlanejamentoDebounced();
    }
  }
}
function planDragEnd(e) {
  e.target.style.opacity = '1';
  e.target.setAttribute('draggable', 'false');
}

// Salvamento de Larguras e Alturas no LocalStorage (otimizado: sem ResizeObserver em centenas de textareas)
let _planResizeObserver = null;
function planInitResizeObserver() {
  if (_planResizeObserver) _planResizeObserver.disconnect();
  
  _planResizeObserver = new ResizeObserver(entries => {
    let savedSizes = JSON.parse(localStorage.getItem('fluxolabPlanSizes') || '{}');
    let changed = false;
    for (let entry of entries) {
      if (entry.target.id && entry.target.classList.contains('plan-header-resizer')) {
        if (entry.target.style.width && savedSizes[entry.target.id] !== entry.target.style.width) {
          savedSizes[entry.target.id] = entry.target.style.width;
          changed = true;
        }
      }
    }
    if (changed) localStorage.setItem('fluxolabPlanSizes', JSON.stringify(savedSizes));
  });
  
  document.querySelectorAll('.plan-header-resizer').forEach(el => _planResizeObserver.observe(el));
}
if (typeof window !== 'undefined' && !window._planTextareaMouseupBound) {
  window._planTextareaMouseupBound = true;
  window.addEventListener('mouseup', e => {
    const t = e.target;
    if (t && t.id && t.classList && t.classList.contains('plan-textarea') && t.style.height) {
      try {
        const saved = JSON.parse(localStorage.getItem('fluxolabPlanSizes') || '{}');
        if (saved[t.id] !== t.style.height) {
          saved[t.id] = t.style.height;
          localStorage.setItem('fluxolabPlanSizes', JSON.stringify(saved));
        }
      } catch (_e) {}
    }
  });
}

// Datalist compartilhada única no DOM (evita recriar milhares de <option> a cada render)
let _modelosDatalistLastSig = '';
function _fluxolabEnsureModelosDatalist() {
  try {
    const eqObj = (typeof equipamentos !== 'undefined' && equipamentos) ? equipamentos : {};
    const maObj = (typeof _maquinasAEquip !== 'undefined' && _maquinasAEquip) ? _maquinasAEquip : {};
    const chkArr = (typeof _fluxolabChecklistsImported !== 'undefined' && Array.isArray(_fluxolabChecklistsImported)) ? _fluxolabChecklistsImported : [];
    const bolData = (typeof _fluxolabData !== 'undefined' && _fluxolabData && typeof _fluxolabData === 'object') ? _fluxolabData : {};

    const sig = `${Object.keys(eqObj).length}|${Object.keys(maObj).length}|${chkArr.length}|${Object.keys(bolData).length}`;
    let dl = document.getElementById('modelos-lista');
    if (dl && _modelosDatalistLastSig === sig) return;
    _modelosDatalistLastSig = sig;

    const seen = new Map();
    const addModel = (val) => {
      const s = String(val || '').trim();
      if (!s) return;
      const up = s.toUpperCase();
      if (!seen.has(up)) seen.set(up, s);
    };

    Object.values(eqObj).forEach(addModel);
    Object.values(maObj).forEach(addModel);

    if (chkArr.length) {
      const sample = chkArr[0];
      const kMod = (typeof _fluxolabFindKey === 'function')
        ? (_fluxolabFindKey(sample, 'Descrição Equipamento') || _fluxolabFindKey(sample, 'Descricao Equipamento') || _fluxolabFindKey(sample, 'Modelo') || _fluxolabFindKey(sample, 'Equipamento'))
        : Object.keys(sample || {}).find(k => /descri|equipamento|modelo/i.test(k));
      if (kMod) {
        for (let i = 0; i < chkArr.length; i++) addModel(chkArr[i][kMod]);
      }
    }

    for (const [bolsao, items] of Object.entries(bolData)) {
      if (!bolsao || bolsao.charAt(0) === '_' || !items || typeof items !== 'object') continue;
      for (const item of Object.values(items)) {
        if (item && typeof item === 'object' && item.equipamento) addModel(item.equipamento);
      }
    }

    const modelosUnicos = Array.from(seen.values());
    modelosUnicos.sort((a, b) => a.localeCompare(b));
    if (!dl) {
      dl = document.createElement('datalist');
      dl.id = 'modelos-lista';
      document.body.appendChild(dl);
    }
    dl.innerHTML = modelosUnicos.map(m => `<option value="${String(m).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></option>`).join('');
  } catch (e) {}
}
window._fluxolabEnsureModelosDatalist = _fluxolabEnsureModelosDatalist;

// Badge visual ao lado do modelo: indica se existe checklist importado para ele
// e exibe badges pequenos só com o número (quantidade) de Urgências (vermelho), Trocas Técnicas (amarelo/laranja)
// e o badge pequeno compacto "Urgência TT" (do tamanho de ✓ CHECKLIST)
function planBadgeHtml(count, filled, urgencias, trocas, urgenciasTT, modelo) {
  if (!filled) return '';
  let html = '';
  const nUrg = Number(urgencias || 0);
  const nTroca = Number(trocas || 0);
  const nUrgTT = Number(urgenciasTT || 0);
  if (nTroca > 0) {
    html += `<span title="Troca Técnica" style="background:rgba(234,179,8,0.20);color:#fde047;border:1px solid rgba(234,179,8,0.55);font-size:13px;font-weight:900;padding:3px 10px;border-radius:12px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em;line-height:1.2">TT${nTroca > 1 ? ' (' + nTroca + ')' : ''}</span>`;
  }
  if (nUrgTT > 0) {
    html += `<span title="Urgência TT" style="background:rgba(249,115,22,0.20);color:#fb923c;border:1px solid rgba(249,115,22,0.55);font-size:13px;font-weight:900;padding:3px 10px;border-radius:12px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em;line-height:1.2">URG.TT${nUrgTT > 1 ? ' (' + nUrgTT + ')' : ''}</span>`;
  }
  if (nUrg > 0) {
    html += `<span title="Urgência" style="background:rgba(239,68,68,0.20);color:#f87171;border:1px solid rgba(239,68,68,0.55);font-size:13px;font-weight:900;padding:3px 10px;border-radius:12px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em;line-height:1.2">URG.${nUrg > 1 ? ' (' + nUrg + ')' : ''}</span>`;
  }
  if (modelo && typeof window._fluxolabModeloOkBadgeHtml === 'function') {
    html += window._fluxolabModeloOkBadgeHtml(modelo);
  }
  if (count > 0) {
    html += `<span style="background:rgba(74,222,128,0.15);color:#4ade80;font-size:13px;font-weight:900;padding:2px 8px;border-radius:10px;white-space:nowrap;flex-shrink:0;line-height:1.2" title="Possui checklist">✓</span>`;
  } else {
    html += `<span style="background:rgba(248,113,113,0.15);color:#f87171;font-size:9px;font-weight:800;padding:3px 7px;border-radius:10px;white-space:nowrap;flex-shrink:0;letter-spacing:0.03em">✗ SEM CHECKLIST</span>`;
  }
  return html;
}

// Helpers de cálculo (usa índice O(1) pré-computado em app.js)
function fluxolabPlanGetChecklistStats(modeloName) {
  if (typeof window._fluxolabGetChecklistStatsFast === 'function') {
    return window._fluxolabGetChecklistStatsFast(modeloName);
  }
  if (!modeloName || typeof _fluxolabChecklistsImported === 'undefined' || !_fluxolabChecklistsImported.length) return { count: 0, media: 0, mediaAberto: 0, maxAberto: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
  const sample = _fluxolabChecklistsImported[0];
  const kModelo = (typeof _fluxolabFindKey === 'function') ? (_fluxolabFindKey(sample, 'Descrição Equipamento') || _fluxolabFindKey(sample, 'Descricao Equipamento') || _fluxolabFindKey(sample, 'Modelo') || _fluxolabFindKey(sample, 'Equipamento')) : null;
  const kDias = (typeof _fluxolabFindKey === 'function') ? (_fluxolabFindKey(sample, 'Dias Úteis Andamento') || _fluxolabFindKey(sample, 'Dias Uteis Andamento') || _fluxolabFindKey(sample, 'Dias Úteis') || _fluxolabFindKey(sample, 'Dias Uteis')) : null;
  
  // Coluna "Dias Aberto" da planilha de checklists importada (coluna F)
  const kAberto = (typeof _fluxolabFindKey === 'function') ? (_fluxolabFindKey(sample, 'Dias Aberto') || _fluxolabFindKey(sample, 'Dias em Aberto') || _fluxolabFindKey(sample, 'Dias Abertos')) : null;
  const kPedido = (typeof _fluxolabFindKey === 'function') ? _fluxolabFindKey(sample, 'Pedido') : null;
  const kStatus = (typeof _fluxolabFindKey === 'function') ? (_fluxolabFindKey(sample, 'Status Checklist') || _fluxolabFindKey(sample, 'Status')) : null;
  let kTipo = (typeof _fluxolabFindKey === 'function') ? _fluxolabFindKey(sample, 'Tipo') : null;
  if (!kTipo) {
    const kSt = Object.keys(sample).find(k => k.trim().toLowerCase() === 'status');
    if (kSt && kSt !== kStatus) kTipo = kSt;
  }

  if (!kModelo) return { count: 0, media: 0, mediaAberto: 0, maxAberto: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
  
  const normAlvo = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(modeloName) : modeloName.toUpperCase().replace(/\s+/g,'');
  
  let count = 0;
  let somaDias = 0;
  let somaAberto = 0;
  let countAberto = 0;
  let maxAberto = 0;
  let maxDiasUteis = 0;
  let minDiasUteis = Infinity;
  let urgencias = 0;
  let trocas = 0;
  let urgenciasTT = 0;
  const rows = [];
  for (const r of _fluxolabChecklistsImported) {
    const rowM = r[kModelo] || '';
    const rm = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(rowM) : rowM.toUpperCase().replace(/\s+/g,'');
    if (rm === normAlvo) {
      count++;
      rows.push(r);
      const _st = (typeof _fluxolabRowStatusUrg === 'function') ? _fluxolabRowStatusUrg(r) : '';
      if (_st === 'TT') urgenciasTT++;
      else if (_st === 'URG') urgencias++;
      if (typeof _fluxolabRowEhTT === 'function' && _fluxolabRowEhTT(r, kTipo)) trocas++;
      if (kDias) {
        let d = parseInt(r[kDias]);
        if (!isNaN(d)) {
          somaDias += d;
          if (d > maxDiasUteis) maxDiasUteis = d;
          if (d < minDiasUteis) minDiasUteis = d;
        }
      }
      if (kAberto) {
        let a = parseInt(r[kAberto]);
        if (!isNaN(a)) {
          somaAberto += a;
          countAberto++;
          if (a > maxAberto) maxAberto = a;
        }
      }
    }
  }
  return {
    count,
    media: count > 0 ? Math.round(somaDias / count) : 0,
    mediaAberto: countAberto > 0 ? Math.round(somaAberto / countAberto) : 0,
    maxAberto,
    maxDiasUteis,
    minDiasUteis: minDiasUteis === Infinity ? 0 : minDiasUteis,
    urgencias,
    trocas,
    urgenciasTT,
    rows,
    keys: { kModelo, kDias, kAberto, kPedido, kTipo },
  };
}

// ── Índice O(1) de Bolsões por Modelo (evita varrer _fluxolabData a cada célula) ──
let _fluxolabBolsaoIdxCache = null;
let _fluxolabBolsaoIdxSig = '';
const _EMPTY_BOLSAO_STATS = Object.freeze({ doca: 0, lab: 0, qual: 0 });
const _EMPTY_BOLSAO_LOCAIS = Object.freeze([]);

function _fluxolabGetBolsaoMasterIndex() {
  if (typeof _fluxolabData === 'undefined' || !_fluxolabData) return null;
  let sig = '';
  const entries = Object.entries(_fluxolabData);
  for (let i = 0; i < entries.length; i++) {
    const bKey = entries[i][0];
    const items = entries[i][1];
    if (!items) continue;
    const ks = Object.keys(items);
    sig += bKey + ':' + ks.length + (ks.length ? ':' + ks[0] + ':' + ks[ks.length - 1] : '') + ';';
  }
  if (_fluxolabBolsaoIdxCache && _fluxolabBolsaoIdxSig === sig && _fluxolabBolsaoIdxCache.dataRef === _fluxolabData) {
    return _fluxolabBolsaoIdxCache;
  }

  const byModel = new Map();
  const bolsaoDefs = {};
  if (typeof FLUXOLAB_BOLSOES !== 'undefined' && Array.isArray(FLUXOLAB_BOLSOES)) {
    for (let i = 0; i < FLUXOLAB_BOLSOES.length; i++) {
      bolsaoDefs[FLUXOLAB_BOLSOES[i].key] = FLUXOLAB_BOLSOES[i];
    }
  }

  for (let i = 0; i < entries.length; i++) {
    const bolsao = entries[i][0];
    const items = entries[i][1];
    if (!items) continue;
    const vals = Object.values(items);
    for (let j = 0; j < vals.length; j++) {
      const v = vals[j];
      if (!v) continue;
      const code = String(v.selb || '').trim();
      const _eqStored = v.equipamento && v.equipamento !== 'DESCONHECIDO' ? v.equipamento : '';
      const m = _eqStored || (typeof getEquipName === 'function' ? getEquipName(code) : '') || '';
      if (!m) continue;
      const normM = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(m) : m.toUpperCase().replace(/\s+/g, '');
      if (!normM) continue;

      let entry = byModel.get(normM);
      if (!entry) {
        entry = { doca: 0, lab: 0, qual: 0, porBolsao: {}, locais: null };
        byModel.set(normM, entry);
      }
      entry.porBolsao[bolsao] = (entry.porBolsao[bolsao] || 0) + 1;
      if (bolsao === 'DOCA_1') {
        entry.doca++;
      } else if (bolsao === 'QUALIDADE') {
        entry.qual++;
        entry.lab++;
      } else if (bolsao !== 'RETORNO_ESTOQUE') {
        // Inclui todos os bolsões do laboratório, além de Liberados Qualidade (LIBERADAS) e Scrap (SCRAP)
        entry.lab++;
      }
    }
  }

  for (const [, entry] of byModel) {
    entry.locais = Object.entries(entry.porBolsao).map(([key, count]) => {
      const def = bolsaoDefs[key] || null;
      return { key, label: def ? def.label : key, color: def ? def.color : 'var(--muted)', count };
    }).sort((a, b) => b.count - a.count);
  }

  _fluxolabBolsaoIdxSig = sig;
  _fluxolabBolsaoIdxCache = { dataRef: _fluxolabData, byModel };
  return _fluxolabBolsaoIdxCache;
}

const FLUXOLAB_LAB_TOOLTIP_HEADER = 'Conta no LAB: Limpeza, Bolsão Montagem, Montagem, Linhas 1 a 9, Complexa, AG. 3D, Eletrônica, Gaiola LAB, Gaiola Ag. peças, Bolsão Qualidade, Liberados Qualidade e Scrap (exclui apenas Doca 1 e Retorno Estoque).';

function fluxolabPlanGetLabTooltip(modeloName) {
  if (!modeloName) return FLUXOLAB_LAB_TOOLTIP_HEADER;
  const master = _fluxolabGetBolsaoMasterIndex();
  if (!master) return FLUXOLAB_LAB_TOOLTIP_HEADER;
  const normAlvo = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(modeloName) : String(modeloName).toUpperCase().replace(/\s+/g, '');
  const entry = master.byModel.get(normAlvo);
  if (!entry || !entry.lab || !Array.isArray(entry.locais)) {
    return `Nenhum equipamento deste modelo no LAB.\n${FLUXOLAB_LAB_TOOLTIP_HEADER}`;
  }
  const labLocais = entry.locais.filter(l => l.key !== 'DOCA_1' && l.key !== 'RETORNO_ESTOQUE');
  const resumo = labLocais.map(l => `${l.label}: ${l.count}`).join(' · ');
  return `LAB (${entry.lab}): ${resumo}\n${FLUXOLAB_LAB_TOOLTIP_HEADER}`;
}
window.fluxolabPlanGetLabTooltip = fluxolabPlanGetLabTooltip;
window.FLUXOLAB_LAB_TOOLTIP_HEADER = FLUXOLAB_LAB_TOOLTIP_HEADER;

function fluxolabPlanGetBolsaoStats(modeloName) {
  if (!modeloName || typeof _fluxolabData === 'undefined' || !_fluxolabData) return _EMPTY_BOLSAO_STATS;
  const master = _fluxolabGetBolsaoMasterIndex();
  if (!master) return _EMPTY_BOLSAO_STATS;
  const normAlvo = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(modeloName) : modeloName.toUpperCase().replace(/\s+/g,'');
  return master.byModel.get(normAlvo) || _EMPTY_BOLSAO_STATS;
}

// Retorna EM QUAL(IS) bolsão(ões) específico(s) o modelo está fisicamente agora
// (ex.: "Complexa", "Linha 3"), diferente de fluxolabPlanGetBolsaoStats que só
// soma totais de Doca/Lab. Usado pela coluna "Bolsão" das tabelas de Pendências.
function fluxolabPlanGetBolsaoLocais(modeloName) {
  if (!modeloName || typeof _fluxolabData === 'undefined' || !_fluxolabData) return _EMPTY_BOLSAO_LOCAIS;
  const master = _fluxolabGetBolsaoMasterIndex();
  if (!master) return _EMPTY_BOLSAO_LOCAIS;
  const normAlvo = (typeof _fluxolabNormModel === 'function') ? _fluxolabNormModel(modeloName) : modeloName.toUpperCase().replace(/\s+/g,'');
  const entry = master.byModel.get(normAlvo);
  return entry ? entry.locais : _EMPTY_BOLSAO_LOCAIS;
}

const PLAN_SAME_MODEL_PALETTE = [
  { bg: 'rgba(59, 130, 246, 0.14)', border: '#60a5fa', lightBg: '#eff6ff' },
  { bg: 'rgba(245, 158, 11, 0.14)', border: '#fbbf24', lightBg: '#fffbeb' },
  { bg: 'rgba(16, 185, 129, 0.14)', border: '#34d399', lightBg: '#ecfdf5' },
  { bg: 'rgba(168, 85, 247, 0.14)', border: '#c084fc', lightBg: '#faf5ff' },
  { bg: 'rgba(236, 72, 153, 0.14)', border: '#f472b6', lightBg: '#fdf2f8' },
  { bg: 'rgba(6, 182, 212, 0.14)',  border: '#22d3ee', lightBg: '#ecfeff' },
];

function planBuildSameModelColorMap(rows) {
  const counts = new Map();
  (rows || []).forEach(r => {
    const m = r && r.modelo ? _planNormModel(r.modelo) : '';
    if (!m) return;
    counts.set(m, (counts.get(m) || 0) + 1);
  });
  const map = new Map();
  let paletteIdx = 0;
  (rows || []).forEach(r => {
    const m = r && r.modelo ? _planNormModel(r.modelo) : '';
    if (!m || (counts.get(m) || 0) < 2 || map.has(m)) return;
    map.set(m, PLAN_SAME_MODEL_PALETTE[paletteIdx % PLAN_SAME_MODEL_PALETTE.length]);
    paletteIdx++;
  });
  return map;
}

// Soma os checklists de todos os modelos preenchidos numa tabela (nunca ultrapassa o total do modelo)
function fluxolabCalcTotalChk(tableName) {
  const rows = _fluxolabPlanejamentoState[tableName] || [];
  const byModel = new Map();
  rows.forEach(row => {
    if (!row || !row.modelo) return;
    const norm = _planNormModel(row.modelo);
    const hasManual = String(row.chk_manual != null ? row.chk_manual : '').trim() !== '';
    let entry = byModel.get(norm);
    if (!entry) {
      entry = { max: fluxolabPlanGetChecklistStats(row.modelo).count || 0, manualSum: 0, hasAuto: false };
      byModel.set(norm, entry);
    }
    if (hasManual) entry.manualSum += fluxolabGetRowChkCount(row);
    else entry.hasAuto = true;
  });
  let total = 0;
  byModel.forEach(e => {
    const raw = e.manualSum + (e.hasAuto ? e.max : 0);
    total += Math.min(e.max, raw);
  });
  return total;
}

// Atualiza só o badge do total na tela, sem redesenhar a tabela inteira
function fluxolabUpdateTotalChk(tableName) {
  const el = document.getElementById(`plan-total-chk-${tableName}`);
  if (el) el.innerText = `Total Checklists: ${fluxolabCalcTotalChk(tableName)}`;
}

function _planThemeColor(tableName) {
  return tableName === 'tabela1' ? '#22d3ee' : (tableName === 'tabela2' ? '#a78bfa' : '#fb923c');
}

function fluxolabRenderChecklistDetalhes(stats) {
  if (!stats || !stats.rows || !stats.rows.length) {
    return '<div class="plan-det-wrap"><div class="plan-det-box" style="color:var(--muted);font-size:12px">Nenhum pedido / checklist encontrado para este modelo.</div></div>';
  }
  const safeEsc = typeof esc === 'function' ? esc : (s => String(s || '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])));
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
          const full = [nome, tel].filter(Boolean).join(' - ');
          titleAttr = ` title="${safeEsc(full)}"`;
          val = nome && tel
            ? `${safeEsc(nome)} <span style="color:var(--muted);font-size:11px">· ${safeEsc(tel)}</span>`
            : safeEsc(nome || tel);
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
        val = safeEsc(rawTxt);
        if (key === kPedido) {
          extraStyle += ';font-family:var(--mono);font-weight:800';
        } else if (key === kCliente || key === kObs) {
          titleAttr = ` title="${safeEsc(rawTxt)}"`;
          const maxW = key === kCliente ? '260px' : '340px';
          extraStyle = `;white-space:nowrap;max-width:${maxW};overflow:hidden;text-overflow:ellipsis`;
        }
      }

      let cellBadge = '';
      if (key === kTipoDet && typeof _fluxolabRowEhTT === 'function' && _fluxolabRowEhTT(r, kTipoDet) && typeof _fluxolabBadgeTT === 'function') {
        cellBadge = _fluxolabBadgeTT(1, 'xs');
      }
      if (key === kStatus && typeof _fluxolabRowStatusUrg === 'function') {
        const stDet = _fluxolabRowStatusUrg(r);
        if (stDet === 'TT' && typeof _fluxolabBadgeURGTT === 'function') cellBadge = _fluxolabBadgeURGTT(1, 'xs');
        else if (stDet === 'URG' && typeof _fluxolabBadgeURG === 'function') cellBadge = _fluxolabBadgeURG(1, 'xs');
      }
      if (cellBadge) {
        val = `<span style="display:inline-flex;align-items:center;gap:6px;white-space:nowrap"><span>${val}</span>${cellBadge}</span>`;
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
window.fluxolabRenderChecklistDetalhes = fluxolabRenderChecklistDetalhes;

function planExpandBtnHtml(tableName, idx, count, isFilled, isExpanded, themeColor) {
  if (!isFilled || !count) return '';
  const color = themeColor || _planThemeColor(tableName);
  return `<button type="button" id="plan-${tableName}-r${idx}-expand-btn" class="plan-expand-btn"
    onclick="event.stopPropagation();planToggleExpand('${tableName}', ${idx})"
    title="Clique para expandir os ${count} pedido(s) / checklist(s) deste modelo"
    style="background:transparent;border:none;outline:none;color:${color};cursor:pointer;user-select:none;padding:5px 6px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;line-height:1"
    onmouseover="this.style.background='rgba(255,255,255,0.08)'"
    onmouseout="this.style.background='transparent'">
    <span id="plan-${tableName}-r${idx}-expand-arr" style="font-size:13px;display:inline-block;transition:transform .2s;${isExpanded ? 'transform:rotate(180deg)' : ''}">▾</span>
  </button>`;
}

function planSyncRowExpandState(tableName, idx, rowObj, statsChk) {
  const canExpand = !!(rowObj && rowObj.modelo && statsChk && statsChk.count > 0);
  const inpMod = document.getElementById(`plan-${tableName}-r${idx}-modelo`);
  if (inpMod) inpMod.dataset.hasChk = canExpand ? '1' : '0';

  if (!canExpand && _planExpandedRows[tableName]) _planExpandedRows[tableName].delete(idx);
  const isExpanded = canExpand && !!(_planExpandedRows[tableName] && _planExpandedRows[tableName].has(idx));

  const wrap = document.getElementById(`plan-${tableName}-r${idx}-expand-wrap`);
  if (wrap) wrap.innerHTML = planExpandBtnHtml(tableName, idx, statsChk ? statsChk.count : 0, !!(rowObj && rowObj.modelo), isExpanded, _planThemeColor(tableName));

  let detTr = document.getElementById(`plan-${tableName}-det-${idx}`);
  if (!canExpand) {
    if (detTr && detTr.parentNode) detTr.parentNode.removeChild(detTr);
    return;
  }
  if (!detTr && inpMod) {
    const mainTr = inpMod.closest('tr');
    if (mainTr) {
      mainTr.insertAdjacentHTML('afterend', `<tr id="plan-${tableName}-det-${idx}" class="plan-det-row" data-plan-det-for="${idx}" style="display:${isExpanded ? '' : 'none'}"><td colspan="13" style="padding:0;border-bottom:1px solid var(--border2)"></td></tr>`);
      detTr = document.getElementById(`plan-${tableName}-det-${idx}`);
    }
  }
  if (detTr) {
    const td = detTr.querySelector('td');
    detTr.style.display = isExpanded ? '' : 'none';
    if (td) td.innerHTML = isExpanded ? fluxolabRenderChecklistDetalhes(statsChk) : '';
  }
}

function planToggleExpand(tableName, idx) {
  if (!_planExpandedRows[tableName]) _planExpandedRows[tableName] = new Set();
  const det = document.getElementById(`plan-${tableName}-det-${idx}`);
  const arr = document.getElementById(`plan-${tableName}-r${idx}-expand-arr`);
  if (!det) return;
  const open = det.style.display !== 'none';
  if (!open) {
    const td = det.querySelector('td');
    const row = (_fluxolabPlanejamentoState[tableName] || [])[idx];
    const statsChk = row && row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { rows: [] };
    if (td) td.innerHTML = fluxolabRenderChecklistDetalhes(statsChk);
  }
  det.style.display = open ? 'none' : '';
  if (arr) {
    arr.style.display = 'inline-block';
    arr.style.transition = 'transform .2s';
    arr.style.transform = open ? '' : 'rotate(180deg)';
  }
  if (open) _planExpandedRows[tableName].delete(idx);
  else _planExpandedRows[tableName].add(idx);
}
window.planToggleExpand = planToggleExpand;

function fluxolabBuildPlanRowHtml(tableName, row, idx, themeColor, savedSizes, sameModelColorMap) {
  const tdStyle = 'border-bottom:1px solid var(--border2);border-right:1px solid var(--border2);padding:0;vertical-align:middle';
  const tdLastStyle = 'border-bottom:1px solid var(--border2);padding:0;vertical-align:middle';

  const statsChk = row.modelo ? fluxolabPlanGetChecklistStats(row.modelo) : { count: 0, media: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
  const statsBol = row.modelo ? fluxolabPlanGetBolsaoStats(row.modelo) : { doca: 0, lab: 0, qual: 0 };
  
  const isFilled = row.modelo ? true : false;
  const canExpand = isFilled && (statsChk.count || 0) > 0;
  const isExpanded = canExpand && !!(_planExpandedRows[tableName] && _planExpandedRows[tableName].has(idx));
  const sameModelGrp = (isFilled && sameModelColorMap) ? sameModelColorMap.get(_planNormModel(row.modelo)) : null;
  const rowBg = sameModelGrp ? sameModelGrp.bg : 'transparent';
  const rowBorderLeft = sameModelGrp ? `box-shadow:inset 3px 0 0 ${sameModelGrp.border};` : '';
  const rowLightVar = sameModelGrp ? `--same-model-light-bg:${sameModelGrp.lightBg};` : '';
  const rowClassAttr = sameModelGrp ? ' class="plan-same-model"' : '';
  
  const inpBase = 'width:100%;height:100%;min-height:36px;border:none;background:transparent;text-align:center;font-weight:800;outline:none;font-family:var(--font);font-size:18px;color:var(--text);transition:all .2s;display:block';
  const inpFocus = 'this.style.background="rgba(255,255,255,0.05)"';
  const inpBlur = 'this.style.background="transparent"';
  const dragHandle = `cursor:grab;`;
  
  const idObs = `pta-${tableName}-r${idx}-obs`;
  const hObs = savedSizes[idObs] || '36px';
  
  const idPecas = `pta-${tableName}-r${idx}-pecas`;
  const hPecas = savedSizes[idPecas] || '36px';
  
  const hasManualChk = String(row.chk_manual != null ? row.chk_manual : '').trim() !== '';
  const effChk = fluxolabGetRowChkCount(row, statsChk);
  const excedente = isFilled ? fluxolabGetChkExcess(tableName, idx) : 0;
  const chkDisplayVal = !isFilled ? '' : (hasManualChk ? row.chk_manual : (statsChk.count || '-'));
  const chkColor = !isFilled ? 'var(--muted)' : (excedente > 0 ? '#f87171' : (effChk > 0 ? '#4ade80' : '#f87171'));
  
  let rowHtml = `
      <tr${rowClassAttr} data-plan-idx="${idx}" style="background:${rowBg};transition:background .2s;${rowBorderLeft}${rowLightVar}" 
          ondragstart="planDragStartTr(event, '${tableName}')" 
          ondragover="planDragOver(event)" 
          ondragleave="planDragLeave(event)"
          ondrop="planDropTr(event, '${tableName}')" 
          ondragend="planDragEnd(event)"
          onmouseover="this.style.background='rgba(255,255,255,0.05)'" 
          onmouseout="this.style.background='${rowBg}'">
          
        <td style="${tdStyle};width:42px;min-width:42px;max-width:42px;padding:4px;text-align:center">
          <button type="button" class="plan-row-del-btn" onclick="fluxolabRemovePlanRow('${tableName}', ${idx})" title="Remover linha"
            style="width:26px;height:26px;border-radius:6px;border:1px solid rgba(242,87,87,0.35);background:rgba(242,87,87,0.10);color:var(--danger);font-size:12px;font-weight:900;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;line-height:1;transition:all .15s"
            onmouseover="this.style.background='var(--danger)';this.style.color='#fff'"
            onmouseout="this.style.background='rgba(242,87,87,0.10)';this.style.color='var(--danger)'">✕</button>
        </td>
        <td class="plan-ord-cell" style="${tdStyle};color:var(--muted);font-weight:700;font-size:13px;${dragHandle}" 
            title="Arraste para reordenar"
            onmousedown="this.parentNode.setAttribute('draggable','true')"
            onmouseup="this.parentNode.setAttribute('draggable','false')"
            onmouseleave="this.parentNode.setAttribute('draggable','false')">
          <span style="opacity:0.4;margin-right:4px">≡</span>${idx + 1}º
        </td>
        
        <td style="${tdStyle}">
          <div style="display:flex;align-items:center;gap:6px;height:100%;padding:0 8px 0 12px">
            <input id="plan-${tableName}-r${idx}-modelo" class="plan-modelo-inp" type="text" list="modelos-lista" data-has-chk="${canExpand ? '1' : '0'}" placeholder="Digite..." value="${String(row.modelo || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" 
                   onfocus="${inpFocus}" onblur="${inpBlur}" 
                   oninput="fluxolabUpdateRowElem(this, '${tableName}', 'modelo', false)"
                   onchange="fluxolabUpdateRowElem(this, '${tableName}', 'modelo', true)" 
                   style="flex:1;min-width:0;height:100%;min-height:36px;border:none;background:transparent;text-align:left;font-weight:800;outline:none;font-family:var(--font);font-size:15px;color:${themeColor};padding:0" />
            <span id="plan-${tableName}-r${idx}-expand-wrap" style="display:inline-flex;align-items:center">${planExpandBtnHtml(tableName, idx, statsChk.count, isFilled, isExpanded, themeColor)}</span>
            <span id="plan-${tableName}-r${idx}-badge" style="display:flex;align-items:center;gap:4px">${planBadgeHtml(statsChk.count, isFilled, statsChk.urgencias, statsChk.trocas, statsChk.urgenciasTT, row.modelo)}</span>
          </div>
        </td>
        
        <td id="plan-${tableName}-r${idx}-chk" class="chk-cell" style="${tdStyle};overflow:hidden">
          <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%">
            <input id="plan-${tableName}-r${idx}-chk_manual" type="text" size="1" inputmode="numeric" value="${chkDisplayVal}"
                   class="${excedente > 0 ? 'plan-chk-exceeded' : ''}"
                   ${!isFilled ? 'readonly' : ''}
                   title="${isFilled ? 'Clique para definir a quantidade de checklists manualmente (total do modelo: ' + (statsChk.count || 0) + ')' : ''}"
                   onfocus="this.style.background='rgba(255,255,255,0.05)';if(!window._planRestoringChkFocus){this._justFocused=true;if(this.value&&this.value!=='-')this.select();setTimeout(()=>{this._justFocused=false;},250)}"
                   onmouseup="if(this._justFocused){this._justFocused=false;return false;}"
                   onblur="${inpBlur};fluxolabCommitRowChk(this, '${tableName}')"
                   onkeydown="if(event.key==='Enter'){event.preventDefault();this.blur();}"
                   oninput="fluxolabUpdateRowChkInput(this, '${tableName}')"
                   style="${inpBase};font-weight:900;color:${chkColor};min-width:0;max-width:100%;box-sizing:border-box;${!isFilled ? 'cursor:default' : 'cursor:text'}" />
            <div id="plan-${tableName}-r${idx}-chk-exc" class="plan-chk-exc" title="${excedente > 0 ? 'Quantidade excedente: +' + excedente + ' acima do total do modelo (' + (statsChk.count || 0) + ')' : ''}" style="display:${excedente > 0 ? 'block' : 'none'};font-size:10px;font-weight:900;color:#f87171;line-height:1.1;padding:0 4px 4px;white-space:nowrap">${excedente > 0 ? '+' + excedente + ' excedente' : ''}</div>
          </div>
        </td>
        <td id="plan-${tableName}-r${idx}-media" class="media-cell" style="${tdStyle};color:${statsChk.count > 0 ? 'var(--text)' : 'var(--muted)'};font-weight:900;font-size:18px">
          ${isFilled ? (statsChk.media || '-') : ''}
        </td>
        <td id="plan-${tableName}-r${idx}-maiordia" class="maiordia-cell" title="${esc(isFilled ? planMaiorDiaTooltip(statsChk) : 'Maior tempo em aberto entre os checklists deste modelo')}" style="${tdStyle};color:var(--muted);font-weight:900;font-size:18px">
          ${isFilled ? planMaiorDiaHtml(statsChk) : ''}
        </td>
        
        <td style="${tdStyle};width:72px;min-width:72px;max-width:72px;overflow:hidden">
          <input id="plan-${tableName}-r${idx}-qtd_wms" type="text" value="${row.qtd_wms || ''}" 
                 onfocus="${inpFocus}" onblur="${inpBlur}" 
                 oninput="fluxolabUpdateRowElem(this, '${tableName}', 'qtd_wms')"
                 onchange="fluxolabUpdateRowElem(this, '${tableName}', 'qtd_wms')" 
                 style="${inpBase};min-width:0;box-sizing:border-box" />
        </td>
        <td style="${tdStyle};width:72px;min-width:72px;max-width:72px;overflow:hidden">
          <input id="plan-${tableName}-r${idx}-sugestao" type="text" value="${row.sugestao || ''}" 
                 onfocus="${inpFocus}" onblur="${inpBlur}" 
                 oninput="fluxolabUpdateRowElem(this, '${tableName}', 'sugestao')"
                 onchange="fluxolabUpdateRowElem(this, '${tableName}', 'sugestao')" 
                 style="${inpBase};min-width:0;box-sizing:border-box;color:var(--accent)" />
        </td>
        
        <td id="plan-${tableName}-r${idx}-doca" class="doca-cell" style="${tdStyle};color:#22d3ee;font-weight:900;font-size:18px;text-shadow:0 0 8px rgba(34,211,238,0.4)">
          ${isFilled ? (statsBol.doca || '-') : ''}
        </td>
        <td id="plan-${tableName}-r${idx}-lab" class="lab-cell" title="${esc(isFilled ? fluxolabPlanGetLabTooltip(row.modelo) : FLUXOLAB_LAB_TOOLTIP_HEADER)}" style="${tdStyle};color:#a78bfa;font-weight:900;font-size:18px;text-shadow:0 0 8px rgba(167,139,250,0.4);cursor:help">
          ${isFilled ? (statsBol.lab || '-') : ''}
        </td>
        <td id="plan-${tableName}-r${idx}-qual" class="qual-cell" style="${tdStyle};color:#f5a623;font-weight:900;font-size:18px;text-shadow:0 0 8px rgba(245,166,35,0.4)">
          ${isFilled ? (statsBol.qual || '-') : ''}
        </td>
        
        <td style="${tdStyle};padding:4px">
          <textarea id="plan-${tableName}-r${idx}-obs" class="plan-textarea" rows="1" placeholder="..."
                 onfocus="${inpFocus}" onblur="${inpBlur}" 
                 oninput="fluxolabUpdateRowElem(this, '${tableName}', 'obs')"
                 onchange="fluxolabUpdateRowElem(this, '${tableName}', 'obs')" 
                 style="${inpBase};height:${hObs};padding-top:10px;font-weight:500;text-transform:uppercase;color:var(--text);resize:vertical">${esc(row.obs || '')}</textarea>
        </td>
        <td style="${tdLastStyle};padding:4px">
          <textarea id="plan-${tableName}-r${idx}-pecas" class="plan-textarea" rows="1" placeholder="..."
                 onfocus="${inpFocus}" onblur="${inpBlur}" 
                 oninput="fluxolabUpdateRowElem(this, '${tableName}', 'pecas')"
                 onchange="fluxolabUpdateRowElem(this, '${tableName}', 'pecas')" 
                 style="${inpBase};height:${hPecas};padding-top:10px;font-weight:500;text-transform:uppercase;color:var(--text);resize:vertical">${esc(row.pecas || '')}</textarea>
        </td>
      </tr>
  `;
  if (canExpand) {
    rowHtml += `
      <tr id="plan-${tableName}-det-${idx}" class="plan-det-row" data-plan-det-for="${idx}" style="display:${isExpanded ? '' : 'none'}">
        <td colspan="13" style="padding:0;border-bottom:1px solid var(--border2)">${isExpanded ? fluxolabRenderChecklistDetalhes(statsChk) : ''}</td>
      </tr>
    `;
  }
  return rowHtml;
}

function fluxolabRenderPlanTable(title, tableName, titleColor, themeColor) {
  fluxolabPlanReconcileChkSplits(tableName, true);
  fluxolabCompactPlanTable(tableName);
  const rows = _fluxolabPlanejamentoState[tableName] || [];
  const sameModelColorMap = planBuildSameModelColorMap(rows);
  const savedSizes = JSON.parse(localStorage.getItem('fluxolabPlanSizes') || '{}');
  
  const tableStyle = 'width:max-content;border-collapse:separate;border-spacing:0;font-family:var(--font);font-size:14px;text-align:center;border-radius:12px;overflow:hidden;background:transparent;border:1px solid var(--border2);box-shadow:0 8px 32px rgba(0,0,0,0.3)';
  const thStyle = 'border-bottom:1px solid var(--border2);border-right:1px solid var(--border2);padding:0;font-weight:800;vertical-align:middle;background:#0b0e16';
  const thLastStyle = 'border-bottom:1px solid var(--border2);padding:0;font-weight:800;vertical-align:middle;background:#0b0e16';
  
  const resizableHeader = (content, id, defWidth, minWidth, color) => {
    const savedW = savedSizes[id] || defWidth;
    return `<div id="${id}" class="plan-header-resizer" style="resize:horizontal;overflow:hidden;width:${savedW};min-width:${minWidth};padding:12px 6px;margin:0 auto;color:${color || 'var(--muted)'};font-size:11px;text-transform:uppercase;letter-spacing:0.05em">${content}</div>`;
  };
  
  const mediaSortDir = _planMediaSortDir[tableName] || null;
  const mediaSortArrow = mediaSortDir === 'desc' ? ' ↓' : (mediaSortDir === 'asc' ? ' ↑' : '');
  const mediaHeaderContent = `<span onclick="fluxolabSortPlanByMedia('${tableName}')" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:2px" title="Ordenar por Média Dias (maior → menor)">Média Dias${mediaSortArrow}</span>`;

  const maiorDiaSortDir = _planMaiorDiaSortDir[tableName] || null;
  const maiorDiaSortArrow = maiorDiaSortDir === 'desc' ? ' ↓' : (maiorDiaSortDir === 'asc' ? ' ↑' : '');
  const maiorDiaHeaderContent = `<span onclick="fluxolabSortPlanByMaiorDia('${tableName}')" style="cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:2px" title="Ordenar por Maior Dia em aberto (maior → menor)">Maior Dia${maiorDiaSortArrow}</span>`;
  
  let html = `
    <div style="margin-bottom:32px;overflow-x:auto;padding-bottom:14px">
      <table style="${tableStyle}">
        <thead class="fx-sticky-thead" style="position:relative;z-index:45">
          <tr>
            <th colspan="13" style="background:#111622;color:${titleColor};padding:14px;font-size:14px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;border-bottom:1px solid var(--border2);text-shadow:0 0 12px ${titleColor}50;position:relative">
              <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${titleColor};margin-right:8px;box-shadow:0 0 8px ${titleColor}"></span>
              ${title}
              <span id="plan-total-chk-${tableName}" style="position:absolute;right:100px;top:50%;transform:translateY(-50%);background:rgba(74,222,128,0.12);color:#4ade80;border:1px solid rgba(74,222,128,0.35);border-radius:6px;padding:5px 12px;font-size:11px;font-weight:800;letter-spacing:0.04em;text-transform:none;text-shadow:none">Total Checklists: ${fluxolabCalcTotalChk(tableName)}</span>
              <button onclick="fluxolabClearPlanTable('${tableName}')" style="position:absolute;right:14px;top:10px;background:var(--danger);color:#fff;border:none;border-radius:6px;padding:4px 10px;font-size:10px;font-weight:800;cursor:pointer;text-transform:uppercase;letter-spacing:0.05em">Limpar</button>
            </th>
          </tr>
          <tr>
            <th style="${thStyle};width:42px;min-width:42px;max-width:42px"><div style="padding:12px 4px;color:var(--muted);font-size:11px" title="Remover linha">✕</div></th>
            <th style="${thStyle}">${resizableHeader('Ord', `ph-${tableName}-ord`, '50px', '38px')}</th>
            <th style="${thStyle}">${resizableHeader('MODELO', `ph-${tableName}-mod`, '340px', '120px', 'var(--text)')}</th>
            <th style="${thStyle}">${resizableHeader('Checklists', `ph-${tableName}-chk`, '76px', '44px')}</th>
            <th style="${thStyle}">${resizableHeader(mediaHeaderContent, `ph-${tableName}-media`, '76px', '48px')}</th>
            <th style="${thStyle}">${resizableHeader(maiorDiaHeaderContent, `ph-${tableName}-maiordia`, '80px', '48px', '#fbbf24')}</th>
            <th style="${thStyle};width:72px;min-width:72px;max-width:72px"><div style="padding:12px 6px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:0.05em">Qtd WMS</div></th>
            <th style="${thStyle};width:72px;min-width:72px;max-width:72px"><div style="padding:12px 6px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:0.05em">Baixar estoque</div></th>
            <th style="${thStyle}">${resizableHeader('DOCA', `ph-${tableName}-doca`, '60px', '50px', '#22d3ee')}</th>
            <th style="${thStyle}" title="${esc(FLUXOLAB_LAB_TOOLTIP_HEADER)}">${resizableHeader('<span style="cursor:help">LAB</span>', `ph-${tableName}-lab`, '60px', '50px', '#a78bfa')}</th>
            <th style="${thStyle}">${resizableHeader('QUAL.', `ph-${tableName}-qual`, '60px', '50px', '#f5a623')}</th>
            <th style="${thStyle}">${resizableHeader('Observação', `ph-${tableName}-obs`, '180px', '80px')}</th>
            <th style="${thLastStyle}">${resizableHeader('Peças', `ph-${tableName}-pecas`, '180px', '80px')}</th>
          </tr>
        </thead>
        <tbody>
  `;
  
  rows.forEach((row, idx) => {
    html += fluxolabBuildPlanRowHtml(tableName, row, idx, themeColor, savedSizes, sameModelColorMap);
  });
  
  html += `
        </tbody>
      </table>
    </div>
  `;
  return html;
}

// ── Fundo da tabela: escuro (padrão) ou branco com fontes pretas ────────────
// Preferência salva no navegador. Só afeta a aparência (classe .plan-light no painel).
function planIsLightBg(){
  try { return localStorage.getItem('plan_light_bg') === '1'; } catch(e){ return false; }
}
function _planInjectLightCss(){
  if (document.getElementById('plan-light-css')) return;
  const st = document.createElement('style');
  st.id = 'plan-light-css';
  st.textContent = `
    #fluxolab-tab-planejamento-panel input.plan-modelo-inp[data-has-chk="1"]::-webkit-calendar-picker-indicator{display:none !important;opacity:0 !important}
    .plan-expand-btn:focus,.plan-expand-btn:focus-visible{outline:none !important;box-shadow:none !important}
    .plan-det-wrap{width:0;min-width:100%;max-width:100%;overflow:hidden;box-sizing:border-box}
    .plan-det-box{background:rgba(0,0,0,.28);padding:8px 12px 10px;border-top:1px dashed var(--border2);text-align:left;width:100%;box-sizing:border-box}
    .plan-det-box table{width:100%;border-collapse:collapse;box-shadow:none !important;border-radius:6px;overflow:hidden}
    .plan-det-box thead tr{background:rgba(0,0,0,.25)}
    .plan-det-box tbody tr:hover td{background:rgba(255,255,255,0.04)}
    .plan-light table{background:#fff !important;border-color:#cbd5e1 !important;box-shadow:0 4px 18px rgba(0,0,0,.12) !important}
    .plan-light table th,.plan-light table td{background:#fff !important;border-color:#cbd5e1 !important}
    .plan-light table tbody tr.plan-same-model{background:var(--same-model-light-bg) !important}
    .plan-light table tbody tr.plan-same-model td{background:transparent !important}
    .plan-light table tbody tr.plan-same-model textarea,.plan-light table tbody tr.plan-same-model input:not([type=checkbox]),.plan-light table tbody tr.plan-same-model select{background:transparent !important}
    .plan-light table thead tr:first-child th{background:#f1f5f9 !important}
    .plan-light table thead tr:nth-child(2) th{background:#e2e8f0 !important}
    .plan-light table tbody tr:hover td{background:#f8fafc !important}
    .plan-light table,.plan-light table *{color:#000 !important;text-shadow:none !important}
    .plan-light table textarea,.plan-light table input:not([type=checkbox]),.plan-light table select{background:#fff !important;color:#000 !important}
    .plan-light table ::placeholder{color:#64748b !important;opacity:1}
    .plan-light table button,.plan-light table label{background:#f1f5f9 !important;border-color:#94a3b8 !important}
    .plan-light table button[onclick^="fluxolabClearPlanTable"]{background:#dc2626 !important;color:#fff !important;border-color:#dc2626 !important}
    .plan-light table button.plan-row-del-btn{background:#fef2f2 !important;color:#dc2626 !important;border-color:#fca5a5 !important}
    .plan-light table button.plan-row-del-btn:hover{background:#dc2626 !important;color:#fff !important}
    .plan-light table button.plan-expand-btn{background:transparent !important;border-color:transparent !important}
    .plan-light table button.plan-expand-btn:hover{background:#e2e8f0 !important}
    .plan-light table tr.plan-det-row > td,.plan-light table .plan-det-box{background:#f8fafc !important;border-color:#cbd5e1 !important}
    .plan-light table .plan-det-box thead tr:first-child th{background:#e2e8f0 !important}
    .plan-light table .plan-det-box tbody td{background:transparent !important;border-color:#cbd5e1 !important}
    .plan-light table .plan-det-box tbody tr:hover td{background:#f1f5f9 !important}
    .plan-light table .plan-chk-exc,.plan-light table input.plan-chk-exceeded{color:#dc2626 !important}
    .plan-light table [id$="-colmenu"]{background:#fff !important;border-color:#94a3b8 !important;box-shadow:0 12px 32px rgba(0,0,0,.25) !important}
  `;
  document.head.appendChild(st);
}
function planToggleLightBg(){
  try { localStorage.setItem('plan_light_bg', planIsLightBg() ? '0' : '1'); } catch(e){}
  fluxolabRenderPlanejamento();
}
window.planToggleLightBg = planToggleLightBg;

function fluxolabRenderPlanejamento() {
  const panel = document.getElementById('fluxolab-tab-planejamento-panel');
  if (!panel) return;
  _planInjectLightCss();
  panel.classList.toggle('plan-light', planIsLightBg());
  _fluxolabEnsureModelosDatalist();
  
  let html = '';
  
  html += `
    <div style="margin-bottom:24px;display:flex;align-items:center;gap:14px;flex-wrap:wrap;justify-content:space-between">
      <div style="display:flex;align-items:center;gap:14px">
        <div style="background:var(--bg3);padding:10px;border-radius:12px;border:1px solid var(--border2);display:inline-flex;align-items:center;justify-content:center;box-shadow:inset 0 2px 10px rgba(0,0,0,0.3)">
          <span style="font-size:24px;line-height:1">🌐</span>
        </div>
        <div>
          <h2 style="font-size:22px;font-weight:900;color:var(--text);margin:0;letter-spacing:-0.02em">Planejamento do Dia <span style="font-size:10px;background:#4ade8022;color:#4ade80;padding:2px 6px;border-radius:4px;margin-left:6px;vertical-align:middle;text-transform:uppercase">Online</span></h2>
          <p style="font-size:13px;color:var(--muted);margin:4px 0 0">Modo Multiplayer: Qualquer alteração feita por você ou por outros usuários atualiza a tela em tempo real sem conflitos.</p>
        </div>
      </div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        <div style="display:inline-flex;align-items:center;gap:10px;background:var(--bg2);border:1px solid var(--border2);border-radius:8px;padding:6px 12px;font-size:11px;color:var(--muted)">
          <span style="display:inline-flex;align-items:center;gap:5px"><span style="background:rgba(234,179,8,0.20);color:#fde047;border:1px solid rgba(234,179,8,0.55);font-size:9px;font-weight:800;padding:2px 7px;border-radius:10px">TT</span> Troca Técnica</span>
          <span style="width:1px;height:14px;background:var(--border2)"></span>
          <span style="display:inline-flex;align-items:center;gap:5px"><span style="background:rgba(249,115,22,0.20);color:#fb923c;border:1px solid rgba(249,115,22,0.55);font-size:9px;font-weight:800;padding:2px 7px;border-radius:10px">URG.TT</span> Urgência TT</span>
          <span style="width:1px;height:14px;background:var(--border2)"></span>
          <span style="display:inline-flex;align-items:center;gap:5px"><span style="background:rgba(239,68,68,0.20);color:#f87171;border:1px solid rgba(239,68,68,0.55);font-size:9px;font-weight:800;padding:2px 7px;border-radius:10px">URG.</span> Urgência</span>
        </div>
        <button type="button" onclick="planToggleLightBg()" title="Alterna o fundo da tabela entre escuro e branco (fontes pretas)" style="background:var(--bg3);color:var(--muted);border:1px solid var(--border2);border-radius:8px;padding:8px 12px;font-size:11px;font-weight:800;cursor:pointer;font-family:var(--font)">${planIsLightBg() ? '🌙 Fundo escuro' : '☀️ Fundo branco'}</button>
      </div>
    </div>
  `;
  
  html += fluxolabRenderPlanTable('PROGRAMAÇÃO ENTRADA EM LOTE LABORATÓRIO', 'tabela1', '#22d3ee', '#22d3ee');
  html += fluxolabRenderPlanTable('PROJETOS', 'tabela2', '#a78bfa', '#a78bfa');
  html += fluxolabRenderPlanTable('PRIORIDADE DE SAÍDA', 'tabela3', '#fb923c', '#fb923c');
  
  panel.innerHTML = html;
  planInitResizeObserver();
  fluxolabSyncStickyTheads();
}

// ── Cabeçalhos fixos ao rolar a página para baixo (Planejamento, Pendências Mistas e Complexas) ──
// Funciona mesmo dentro de containers com overflow-x:auto, mantendo o alinhamento horizontal
// exato das colunas, redimensionadores e menu "⚙ Colunas".
function fluxolabSyncStickyTheads() {
  const theads = document.querySelectorAll('thead.fx-sticky-thead');
  if (!theads.length) return;

  let pageStickyTop = 0;
  const tb = document.querySelector('.topbar');
  if (tb && tb.offsetParent) pageStickyTop = Math.max(pageStickyTop, tb.getBoundingClientRect().bottom);
  const sb = document.getElementById('main-status-bar');
  if (sb && sb.offsetParent) pageStickyTop = Math.max(pageStickyTop, sb.getBoundingClientRect().bottom);
  pageStickyTop = Math.max(0, Math.round(pageStickyTop));

  theads.forEach(thead => {
    const table = thead.closest('table');
    if (!table || !table.offsetParent) return;

    let stickyTop = pageStickyTop;
    const modalBody = table.closest('#pvc-modal-body, #pv-modal-body');
    if (modalBody) {
      stickyTop = Math.round(modalBody.getBoundingClientRect().top);
    }

    const tRect = table.getBoundingClientRect();
    const hHeight = thead.offsetHeight || 80;
    const maxDy = Math.max(0, tRect.height - hHeight - 36);

    if (tRect.top < stickyTop && tRect.bottom > stickyTop + hHeight + 36) {
      const dy = Math.min(maxDy, Math.round(stickyTop - tRect.top));
      thead.style.transform = `translate3d(0, ${dy}px, 0)`;
      thead.style.boxShadow = '0 8px 20px rgba(0,0,0,0.55)';
    } else if (thead.style.transform) {
      thead.style.transform = '';
      thead.style.boxShadow = '';
    }
  });
}
window.fluxolabSyncStickyTheads = fluxolabSyncStickyTheads;
if (typeof window !== 'undefined' && !window._fxStickyTheadBound) {
  window._fxStickyTheadBound = true;
  window.addEventListener('scroll', fluxolabSyncStickyTheads, { capture: true, passive: true });
  window.addEventListener('resize', fluxolabSyncStickyTheads, { passive: true });
}
// OTIMIZAÇÃO EGRESS/REALTIME: Planejamento carrega sob demanda ao abrir a aba FluxoLAB → Planejamento.
function planRefreshBolsoesLive() {
  if (typeof _fluxolabPlanLoaded === 'undefined' || !_fluxolabPlanLoaded || typeof _fluxolabPlanejamentoState === 'undefined') return;
  Object.keys(PLAN_ROW_MIN).forEach(tableName => {
    const rows = _fluxolabPlanejamentoState[tableName] || [];
    rows.forEach((row, idx) => {
      const val = row && row.modelo ? row.modelo : '';
      const cellBadge = document.getElementById(`plan-${tableName}-r${idx}-badge`);
      if (cellBadge) {
        const statsChk = val ? fluxolabPlanGetChecklistStats(val) : { count: 0, urgencias: 0, trocas: 0, urgenciasTT: 0 };
        cellBadge.innerHTML = planBadgeHtml(statsChk.count, !!val, statsChk.urgencias, statsChk.trocas, statsChk.urgenciasTT, val);
      }
      const statsBol = val ? fluxolabPlanGetBolsaoStats(val) : { doca: 0, lab: 0, qual: 0 };
      const cellDoca = document.getElementById(`plan-${tableName}-r${idx}-doca`);
      if (cellDoca) cellDoca.innerText = val ? (statsBol.doca || '-') : '';
      const cellLab = document.getElementById(`plan-${tableName}-r${idx}-lab`);
      if (cellLab) {
        cellLab.innerText = val ? (statsBol.lab || '-') : '';
        cellLab.title = val ? fluxolabPlanGetLabTooltip(val) : FLUXOLAB_LAB_TOOLTIP_HEADER;
      }
      const cellQual = document.getElementById(`plan-${tableName}-r${idx}-qual`);
      if (cellQual) cellQual.innerText = val ? (statsBol.qual || '-') : '';
    });
  });
}
window.planRefreshBolsoesLive = planRefreshBolsoesLive;


