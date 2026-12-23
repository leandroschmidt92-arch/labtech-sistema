// ════════════════════════════════════════════════════════════════════════
// SUPABASE → SUPABASE COMPAT SHIM
// Implementa a mesma API usada pelo app (_db.ref().push/set/update/remove/
// on('value')/once('value')/child()) mas gravando e lendo do Supabase.
// Não precisa alterar o resto do app.js — só a inicialização.
// ════════════════════════════════════════════════════════════════════════
function createSupabaseCompatShim(supa) {

  // Garante que qualquer PostgrestBuilder / PostgrestFilterBuilder do Supabase aceite .catch(...)
  // diretamente (no SDK v2 do PostgREST eles são Thenables apenas com .then, o que causava
  // "TypeError: _supa.from(...).upsert(...).catch is not a function").
  try {
    const _probe = supa && typeof supa.from === 'function' ? supa.from('_') : null;
    if (_probe) {
      const _p1 = Object.getPrototypeOf(_probe);
      if (_p1 && typeof _p1.catch !== 'function') {
        _p1.catch = function(onReject) { return this.then(undefined, onReject); };
      }
      const _sel = typeof _probe.select === 'function' ? _probe.select('id') : null;
      const _p2 = _sel ? Object.getPrototypeOf(_sel) : null;
      if (_p2 && typeof _p2.catch !== 'function') {
        _p2.catch = function(onReject) { return this.then(undefined, onReject); };
      }
      const _p3 = _p2 ? Object.getPrototypeOf(_p2) : null;
      if (_p3 && typeof _p3.then === 'function' && typeof _p3.catch !== 'function') {
        _p3.catch = function(onReject) { return this.then(undefined, onReject); };
      }
    }
  } catch (e) {}

  // ── OTIMIZAÇÃO: cache compartilhado por blobKey ─────────────────────
  // Elimina rajadas de GET /fluxolab_state?key=eq.<blobKey>:
  //  • Uma única leitura (blobLoad) é reaproveitada por TODOS os listeners
  //    e por todas as chamadas .once/.set/.push/.remove enquanto o cache
  //    estiver "fresco".
  //  • Toda subscrição via blobSubscribe atualiza o cache no evento
  //    Realtime — nesse modo o cache é fonte de verdade e nunca expira.
  //  • Sem subscrição ativa: fallback com TTL curto (2s) e coalescing
  //    de loads concorrentes pela mesma key (dedupe in-flight).
  const _blobCache = new Map();     // blobKey -> { data, ts, hasSub, loaded }
  const _blobInflight = new Map();  // blobKey -> Promise
  const BLOB_TTL_MS = 15000; // ↑ TTL maior reduz re-fetches redundantes (era 8s)
  const BLOB_SUB_MAX_AGE_MS = 300000; // com hasSub + shim_bus ativo, cache é atualizado em tempo real; revalida após 5min

  function _sanitizeFluxolabBlob(data) {
    if (!data || typeof data !== 'object') return {};
    const out = {};
    const bestBySelb = new Map(); // normCode -> { bolsao, key, ts }
    for (const [bolsao, items] of Object.entries(data)) {
      if (!bolsao || bolsao.charAt(0) === '_' || !items || typeof items !== 'object') continue;
      out[bolsao] = {};
      for (const [k, v] of Object.entries(items)) {
        if (!v || typeof v !== 'object') continue;
        const norm = String(v.selb || k || '').trim().toUpperCase();
        if (!norm || norm.charAt(0) === '_') continue;
        const ts = Number(v.ts) || 0;
        const prev = bestBySelb.get(norm);
        if (!prev || ts >= prev.ts) {
          if (prev && out[prev.bolsao]) {
            delete out[prev.bolsao][prev.key];
          }
          bestBySelb.set(norm, { bolsao, key: k, ts });
          out[bolsao][k] = v;
        }
      }
    }
    return out;
  }

  function _blobCacheGet(blobKey) {
    const c = _blobCache.get(blobKey);
    if (!c) return undefined;
    const age = Date.now() - c.ts;
    if (c.hasSub && c.loaded && age <= BLOB_SUB_MAX_AGE_MS) return c.data;
    if (!c.hasSub && age <= BLOB_TTL_MS) return c.data;
    return undefined;
  }
  function _blobCacheSet(blobKey, data, opts) {
    const prev = _blobCache.get(blobKey) || {};
    const cleanData = blobKey === 'fluxolab' ? _sanitizeFluxolabBlob(data) : (data || {});
    _blobCache.set(blobKey, {
      data: cleanData,
      ts: Date.now(),
      hasSub: (opts && opts.hasSub) || prev.hasSub || false,
      loaded: true,
    });
  }
  function _blobCacheMarkSub(blobKey) {
    const prev = _blobCache.get(blobKey) || { data: {}, ts: 0, loaded: false };
    _blobCache.set(blobKey, { ...prev, hasSub: true });
  }


  // ── Mapa de "raízes" do antigo Supabase Realtime DB ───────────────────
  // mode 'rows'  -> 1 linha por registro, tabela tem coluna id + raw(jsonb)
  // mode 'blob'  -> a árvore inteira fica como 1 linha em fluxolab_state
  const ROOTS = {
    users:                        { mode: 'rows', table: 'operadores' },
    history:                      { mode: 'rows', table: 'history', dated: true }, // /history/{dateKey}[/{docId}]
    fluxolab_log:                 { mode: 'rows', table: 'fluxolab_log' },
    devolucoes:                   { mode: 'rows', table: 'devolucoes' },
    fluxolab_checklists:          { mode: 'rows', table: 'fluxolab_checklists' },
    fluxolab:                     { mode: 'blob', blobKey: 'fluxolab' },
    fluxolab_checklist_liberados: { mode: 'blob', blobKey: 'fluxolab_checklist_liberados' },
    alarme_global:                { mode: 'blob', blobKey: 'alarme_global' },
    schedule_override:            { mode: 'blob', blobKey: 'schedule_override' },
    faceAuth:                     { mode: 'rows', table: 'face_auth' },
    chat_diario:                  { mode: 'blob', blobKey: 'chat_diario' },
    app_config:                   { mode: 'blob', blobKey: 'app_config' },
  };

  // Colunas dedicadas que tentamos espelhar (best-effort). A fonte de
  // verdade é sempre a coluna `raw` (jsonb) — nada se perde se a chave
  // não estiver nesse mapa.
  const MIRROR = {
    operadores: {
      name: 'name', pin: 'pin', code: 'code', local: 'local', sector: 'sector',
      active: 'active', hidden: 'hidden', totalDia: 'total_dia', repDia: 'rep_dia',
      status: 'status', selb: 'selb',
      _selb: 'selb', _status: 'status', _startEpoch: 'start_epoch',
      _frozenElapsed: 'frozen_elapsed', _activeFrom: 'active_from',
      _bloqueado: 'bloqueado', _bloqueadoAte: 'bloqueado_ate',
    },
    history: { uid: 'uid', selb: 'selb', equipamento: 'equipamento', status: 'status', startEpoch: 'start_epoch', endEpoch: 'end_epoch' },
  };

  function mirrorCols(table, obj) {
    const map = MIRROR[table];
    const out = {};
    if (!map || !obj || typeof obj !== 'object') return out;
    for (const k in map) if (obj[k] !== undefined) out[map[k]] = obj[k];
    return out;
  }

  // ── Gerador de chave estilo "push key" do Supabase (ordenável por tempo) ──
  let _lastPushTime = 0, _lastRandChars = [];
  const PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  function genPushKey() {
    let now = Date.now();
    const dup = now === _lastPushTime;
    _lastPushTime = now;
    const timeChars = new Array(8);
    for (let i = 7; i >= 0; i--) { timeChars[i] = PUSH_CHARS.charAt(now % 64); now = Math.floor(now / 64); }
    let key = timeChars.join('');
    if (!dup) {
      _lastRandChars = new Array(12);
      for (let i = 0; i < 12; i++) _lastRandChars[i] = Math.floor(Math.random() * 64);
    } else {
      for (let i = 11; i >= 0 && _lastRandChars[i] === 63; i--) _lastRandChars[i] = 0;
      if (_lastRandChars.length) _lastRandChars[_lastRandChars.length - 1]++;
    }
    for (let i = 0; i < 12; i++) key += PUSH_CHARS.charAt(_lastRandChars[i]);
    return key;
  }

  // ── Helpers de path ─────────────────────────────────────────────────
  function parts(path) {
    const p = String(path || '').split('/').filter(Boolean);
    // Isola /fluxolab/_checklist_liberados na sua própria linha de fluxolab_state
    // para que gravações de checklists liberados NUNCA sobrescrevam os bolsões
    // do FluxoLAB nem colidam com a varredura de duplicados.
    if (p[0] === 'fluxolab' && p[1] === '_checklist_liberados') {
      return ['fluxolab_checklist_liberados', ...p.slice(2)];
    }
    return p;
  }

  // ── Helpers de blob (árvore inteira em fluxolab_state.data) ─────────
  async function blobLoad(blobKey, forceFresh) {
    if (forceFresh) {
      _blobCache.delete(blobKey);
    } else {
      const cached = _blobCacheGet(blobKey);
      if (cached !== undefined) return cached;
    }
    let inflight = _blobInflight.get(blobKey);
    if (inflight && !forceFresh) return inflight;
    inflight = (async () => {
      try {
        const { data } = await supa.from('fluxolab_state').select('data').eq('key', blobKey).maybeSingle();
        const rawVal = (data && data.data) || {};
        const val = blobKey === 'fluxolab' ? _sanitizeFluxolabBlob(rawVal) : rawVal;
        _blobCacheSet(blobKey, val);
        return val;
      } finally {
        _blobInflight.delete(blobKey);
      }
    })();
    _blobInflight.set(blobKey, inflight);
    return inflight;
  }
  async function blobSave(blobKey, obj) {
    const cleanObj = blobKey === 'fluxolab' ? _sanitizeFluxolabBlob(obj) : (obj || {});
    _blobCacheSet(blobKey, cleanObj);
    await supa.from('fluxolab_state').upsert(
      { key: blobKey, data: cleanObj, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    pubBlob(blobKey, cleanObj);
  }
  function getIn(obj, p) { let c = obj; for (const k of p) { if (c == null) return undefined; c = c[k]; } return c; }
  function setIn(obj, p, val) {
    let c = obj;
    for (let i = 0; i < p.length - 1; i++) { const k = p[i]; if (typeof c[k] !== 'object' || c[k] === null) c[k] = {}; c = c[k]; }
    c[p[p.length - 1]] = val;
  }
  function delIn(obj, p) {
    let c = obj;
    for (let i = 0; i < p.length - 1; i++) { const k = p[i]; if (c[k] == null) return; c = c[k]; }
    delete c[p[p.length - 1]];
  }

  // ── Snapshot estilo Supabase ──────────────────────────────────────────
  function makeSnapshot(val, key) {
    return {
      val: () => (val === undefined ? null : val),
      exists: () => val !== undefined && val !== null,
      key: key || null,
      forEach(cb) {
        if (!val || typeof val !== 'object') return;
        for (const k of Object.keys(val)) cb(makeSnapshot(val[k], k));
      },
      child(k) { return makeSnapshot(val ? val[k] : undefined, k); },
    };
  }

  // ── Resolve config + sub-info para uma rota "rows" ─────────────────
  function resolveRows(cfg, p) {
    // dated: /history/{dateKey}[/{docId}]   |  normal: /root[/{id}]
    if (cfg.dated) {
      const dateKey = p[1];
      const docId = p[2];
      return { dateKey, id: docId, isCollection: docId === undefined };
    }
    const id = p[1];
    return { dateKey: null, id, isCollection: id === undefined };
  }

  const _CL_RAW_LS_KEY = 'sb_cl_raw_map_v1';
  const _CL_RAW_TS_KEY = 'sb_cl_raw_ts_v1';
  const _rowsInflight = new Map(); // flightKey -> Promise (deduplica GETs concorrentes)

  function _rowsFlightKey(cfg, p, filters) {
    const { dateKey, id } = resolveRows(cfg, p);
    const fStr = (filters && filters.length)
      ? filters.map(f => f.field + '=' + String(f.value)).sort().join('&')
      : '';
    return cfg.table + '|' + (dateKey || '') + '|' + (id === undefined ? '*' : id) + '|' + fStr;
  }

  async function _rowsGetImpl(cfg, p, filters) {
    const { dateKey, id, isCollection } = resolveRows(cfg, p);
    // OTIMIZAÇÃO EGRESS: para fluxolab_checklists (planilha de ~560 linhas),
    // valida pelo timestamp leve em app_config ('checklists_import_at') antes de baixar a tabela inteira.
    if (cfg.table === 'fluxolab_checklists' && isCollection && (!filters || !filters.length)) {
      try {
        const localRaw = localStorage.getItem(_CL_RAW_LS_KEY);
        const localTs  = localStorage.getItem(_CL_RAW_TS_KEY);
        const { data: cfgRow, error: cfgErr } = await supa.from('app_config').select('value').eq('key', 'checklists_import_at').maybeSingle();
        const serverTs = (!cfgErr && cfgRow && cfgRow.value && cfgRow.value.ts) ? String(cfgRow.value.ts) : null;
        const serverCount = (!cfgErr && cfgRow && cfgRow.value && typeof cfgRow.value.count === 'number') ? cfgRow.value.count : null;
        if (localRaw && localTs && serverTs && localTs === serverTs) {
          const parsed = JSON.parse(localRaw);
          if (parsed && typeof parsed === 'object') {
            const localCount = Object.keys(parsed).filter(k => k !== '_importedAt').length;
            if (serverCount === null || localCount === serverCount) {
              return Object.keys(parsed).length ? parsed : null;
            }
          }
        }
        const { data } = await supa.from(cfg.table).select('id,raw');
        if (!data || !data.length) {
          try { localStorage.removeItem(_CL_RAW_LS_KEY); localStorage.removeItem(_CL_RAW_TS_KEY); } catch(e) {}
          return null;
        }
        const out = {};
        for (const row of data) out[row.id] = row.raw;
        try {
          localStorage.setItem(_CL_RAW_LS_KEY, JSON.stringify(out));
          localStorage.setItem(_CL_RAW_TS_KEY, serverTs || String(Date.now()));
        } catch(e) {}
        return out;
      } catch(e) {
        // Fallback para busca direta se localStorage falhar
      }
    }
    // OTIMIZAÇÃO: projeta apenas id+raw (evita trazer todas as colunas espelho).
    let q = supa.from(cfg.table).select('id,raw' + (dateKey ? ',date_key' : ''));
    if (dateKey) q = q.eq('date_key', dateKey);
    if (filters) for (const f of filters) q = q.eq(f.field, f.value);
    if (!isCollection) {
      const { data } = await q.eq('id', id).maybeSingle();
      if (cfg.table === 'history' && data && data.raw && data.raw.uid) {
        _rememberHistoryUid(id, data.raw.uid);
      }
      return data ? data.raw : null;
    }
    if (cfg.table === 'fluxolab_log' && (!filters || !filters.length)) {
      q = q.order('id', { ascending: false }).limit(200);
    }
    const { data } = await q;
    if (!data || !data.length) return null;
    const out = {};
    for (const row of data) {
      out[row.id] = row.raw;
      if (cfg.table === 'history' && row.raw && row.raw.uid) {
        _rememberHistoryUid(row.id, row.raw.uid);
      }
    }
    return out;
  }

  async function rowsGet(cfg, p, filters) {
    const key = _rowsFlightKey(cfg, p, filters);
    const { isCollection } = resolveRows(cfg, p);
    let prom = _rowsInflight.get(key);
    if (!prom) {
      prom = _rowsGetImpl(cfg, p, filters).finally(() => {
        if (_rowsInflight.get(key) === prom) _rowsInflight.delete(key);
      });
      _rowsInflight.set(key, prom);
    }
    const res = await prom;
    return (isCollection && res && typeof res === 'object') ? Object.assign({}, res) : res;
  }

  async function rowsWriteOne(cfg, id, dateKey, value) {
    if (value === null || value === undefined) {
      let q = supa.from(cfg.table).delete().eq('id', id);
      if (dateKey) q = q.eq('date_key', dateKey);
      const { error } = await q;
      if (error) throw error;
      pubRow(cfg.table, id, dateKey, 'del');
      return;
    }
    if (cfg.table === 'history' && value && typeof value === 'object' && value.uid) {
      _rememberHistoryUid(id, value.uid);
    }
    const row = { id, raw: value, ...mirrorCols(cfg.table, value) };
    if (dateKey) row.date_key = dateKey;
    const { error } = await supa.from(cfg.table).upsert(row, { onConflict: 'id' });
    if (error) throw error;
    pubRow(cfg.table, id, dateKey, 'set', { raw: value });
  }

  async function rowsSet(cfg, p, value) {
    const { dateKey, id, isCollection } = resolveRows(cfg, p);
    if (!isCollection) return rowsWriteOne(cfg, id, dateKey, value);
    // substitui a coleção inteira (usado em restauração de backup)
    let delQ = supa.from(cfg.table).delete();
    delQ = dateKey ? delQ.eq('date_key', dateKey) : delQ.neq('id', '___never___');
    await delQ;
    const entries = Object.entries(value || {});
    if (!entries.length) return;
    if (cfg.table === 'history') {
      for (const [cid, v] of entries) {
        if (v && typeof v === 'object' && v.uid) _rememberHistoryUid(cid, v.uid);
      }
    }
    const rows = entries.map(([cid, v]) => ({ id: cid, raw: v, ...(dateKey ? { date_key: dateKey } : {}), ...mirrorCols(cfg.table, v) }));
    await supa.from(cfg.table).upsert(rows, { onConflict: 'id' });
    pubRowsReload(cfg.table, dateKey);
  }

  // OTIMIZAÇÃO E: coalescing de patches concorrentes por (tabela,id).
  // Vários update() chamados em sequência (mesmo tick / poucos ms) são
  // mesclados em UMA única RPC jsonb_patch_row. Elimina o "efeito rajada"
  // que causava 504 em cascata no gateway do Supabase.
  //
  // Também: sem retry em erro (retry sob 504 só piora a saturação; o próximo
  // save reenviará o estado consolidado) e SEM UPDATE mirror separado —
  // as colunas espelho (best-effort para queries externas) podem ficar
  // levemente atrasadas; a fonte de verdade é sempre a coluna `raw` que
  // o próprio RPC atualiza. Isso corta ~50% dos writes ao Supabase.
  const _pendingPatches = new Map(); // key: table|dateKey|id -> {merged, resolvers[], cfg, id, dateKey, scheduled}
  const COALESCE_MS = 120;

  function _flushPatch(bucketKey, isRetry) {
    const bucket = _pendingPatches.get(bucketKey);
    if (!bucket) return;
    _pendingPatches.delete(bucketKey);
    const { cfg, id, dateKey, merged, resolvers } = bucket;
    const sendRpc = () => supa.rpc('jsonb_patch_row', {
      p_table: cfg.table,
      p_id: id,
      p_patch: merged,
      p_date_key: dateKey || null,
    });
    const syncMirrorCols = () => {
      if (cfg.table !== 'history' || !merged || typeof merged !== 'object') return;
      const mCols = mirrorCols('history', merged);
      if (!Object.keys(mCols).length) return;
      let mq = supa.from('history').update(mCols).eq('id', id);
      if (dateKey) mq = mq.eq('date_key', dateKey);
      mq.then(() => {}).catch(() => {});
    };
    const scheduleRetryOnce = (reason) => {
      if (isRetry) {
        console.warn('[shim] rowsUpdate falhou após retry:', cfg.table, id, reason);
        return;
      }
      setTimeout(() => {
        // Se outro patch para a mesma linha entrou nesse meio-tempo, mescla nele (0 request extra)
        let activeBucket = _pendingPatches.get(bucketKey);
        if (activeBucket) {
          activeBucket.merged = Object.assign({}, merged, activeBucket.merged);
          return;
        }
        sendRpc().then(({ error: err2 }) => {
          if (err2) console.warn('[shim] rowsUpdate retry falhou:', cfg.table, id, err2.message || err2);
          else {
            syncMirrorCols();
            pubRow(cfg.table, id, dateKey, 'patch', { patch: merged });
          }
        }).catch(() => {});
      }, 1500);
    };
    sendRpc().then(({ error }) => {
      if (error) {
        pubRow(cfg.table, id, dateKey, 'patch', { patch: merged });
        scheduleRetryOnce(error.message || error);
      } else {
        syncMirrorCols();
        pubRow(cfg.table, id, dateKey, 'patch', { patch: merged });
      }
      resolvers.forEach(r => r());
    }).catch(err => {
      pubRow(cfg.table, id, dateKey, 'patch', { patch: merged });
      scheduleRetryOnce(err && err.message || err);
      resolvers.forEach(r => r());
    });
  }

  async function rowsUpdate(cfg, p, patch) {
    const { dateKey, id, isCollection } = resolveRows(cfg, p);
    if (!isCollection) {
      if (!patch || typeof patch !== 'object' || !Object.keys(patch).length) return;
      if (cfg.table === 'history' && patch.uid) _rememberHistoryUid(id, patch.uid);
      const bucketKey = cfg.table + '|' + (dateKey || '') + '|' + id;
      let bucket = _pendingPatches.get(bucketKey);
      if (!bucket) {
        bucket = { cfg, id, dateKey, merged: {}, resolvers: [], rejecters: [], scheduled: false };
        _pendingPatches.set(bucketKey, bucket);
      }
      // Merge shallow (chaves posteriores sobrescrevem — comportamento do RPC).
      Object.assign(bucket.merged, patch);
      const done = new Promise(res => bucket.resolvers.push(res));
      if (!bucket.scheduled) {
        bucket.scheduled = true;
        setTimeout(() => _flushPatch(bucketKey), COALESCE_MS);
      }
      return done;
    }
    // multi-location update: agrupa em um ÚNICO bulk upsert (em vez de N requests sequenciais).
    // Isso reduz a importação de ~412 checklists de ~60 segundos (413 POSTs sequenciais + 413 re-renders)
    // para < 1 segundo (1 único POST em lote + 1 único disparo de listener).
    const entries = Object.entries(patch || {});
    if (!entries.length) return;
    if (entries.length === 1) {
      const [childId, val] = entries[0];
      await rowsWriteOne(cfg, childId, dateKey, val);
      return;
    }
    const toDelete = [];
    const toUpsert = [];
    for (const [childId, val] of entries) {
      if (val === null || val === undefined) {
        toDelete.push(childId);
      } else {
        if (cfg.table === 'history' && val && typeof val === 'object' && val.uid) {
          _rememberHistoryUid(childId, val.uid);
        }
        const row = { id: childId, raw: val, ...mirrorCols(cfg.table, val) };
        if (dateKey) row.date_key = dateKey;
        toUpsert.push(row);
      }
    }
    if (toDelete.length) {
      let dq = supa.from(cfg.table).delete().in('id', toDelete);
      if (dateKey) dq = dq.eq('date_key', dateKey);
      const { error: delErr } = await dq;
      if (delErr) throw delErr;
    }
    if (toUpsert.length) {
      const CHUNK = 500;
      for (let i = 0; i < toUpsert.length; i += CHUNK) {
        const { error: upErr } = await supa.from(cfg.table).upsert(toUpsert.slice(i, i + CHUNK), { onConflict: 'id' });
        if (upErr) throw upErr;
      }
    }
    // Atualiza o cache local imediatamente e notifica outras abas/clientes via bus segmentado
    const batchEv = { k: 'rows-batch', t: cfg.table, dk: dateKey || null, patch: patch };
    _busDispatch(batchEv);
    if (!USE_PG_CHANGES) {
      const reloadEv = { k: 'rows-reload', t: cfg.table, dk: dateKey || null };
      _busSendRemote(reloadEv, _topicsForEvent(batchEv));
    }
  }

  async function rowsRemove(cfg, p) {
    const { dateKey, id, isCollection } = resolveRows(cfg, p);
    if (!isCollection) return rowsWriteOne(cfg, id, dateKey, null);
    let q = supa.from(cfg.table).delete();
    q = dateKey ? q.eq('date_key', dateKey) : q.neq('id', '___never___');
    const { error } = await q;
    if (error) throw error;
    pubRowsReload(cfg.table, dateKey);
  }

  async function rowsPush(cfg, p, key, value) {
    const { dateKey } = resolveRows(cfg, p);
    await rowsWriteOne(cfg, key, dateKey, value);
    return key;
  }

  // ── Listener registry (para suportar .off) ──────────────────────────
  let _listenerSeq = 0;
  const _listeners = new Map();

  // ══════════════════════════════════════════════════════════════════
  // OTIMIZAÇÃO D+: BUS DE BROADCAST SEGMENTADO POR TÓPICO
  // ------------------------------------------------------------------
  // Antes, todos os clientes (~55 abas) assinavam um único canal global
  // ('shim_bus') — cada escrita em fluxolab, fluxolab_log, checklists,
  // operadores ou history era entregue para TODOS os ~49 operadores
  // comuns que nem usam essas telas (custo = 1 + N por mensagem).
  //
  // Agora o bus é segmentado por escopo:
  //  • 'shim_dash'      → Admin/PCP/TV (coleções /users e /history/<dk>)
  //  • 'shim_op_<uid>'  → canal individual do operador (/users/<uid> e
  //                       /history/<dk> filtrado por uid)
  //  • 'shim_fluxo'     → quem está com FluxoLAB/Peças/Devoluções aberto
  //                       (fluxolab, fluxolab_log, checklists, liberados, devolucoes)
  //  • 'shim_global'    → eventos globais (alarme_global, chat_diario,
  //                       schedule_override, app_config, face_auth)
  //
  // Quando o emissor JÁ está inscrito no tópico destino, envia pelo
  // WebSocket aberto; quando NÃO está inscrito (ex.: operador avisando
  // shim_dash ou shim_fluxo, ou Admin avisando shim_op_<uid>), envia
  // via REST Broadcast (/realtime/v1/api/broadcast) SEM assinar o canal.
  //
  // Rede de segurança para escritas fora do app (SQL editor, jobs):
  // reconciliação periódica (RECONCILE_MS) e ao voltar do modo pausado.
  // Para voltar ao modo antigo: USE_PG_CHANGES = true.
  // ══════════════════════════════════════════════════════════════════
  const USE_PG_CHANGES = false;
  const TOPIC_DASH      = 'shim_dash';
  const TOPIC_FLUXO     = 'shim_fluxo';
  const TOPIC_GLOBAL    = 'shim_global';
  const TOPIC_OP_PREFIX = 'shim_op_';
  function _topicOp(uid) { return TOPIC_OP_PREFIX + String(uid); }

  // Mapa docId -> uid para registros de `history`: permite rotear patches/deletes
  // feitos pelo Admin em /history/<dk>/<docId> diretamente para shim_op_<uid>
  // além de shim_dash, sem depender do patch repetir o campo `uid`.
  const _historyUidByDoc = new Map();
  const _HISTORY_UID_MAX = 5000;
  function _rememberHistoryUid(docId, uid) {
    if (docId == null || docId === '' || uid == null || uid === '') return;
    const k = String(docId);
    const v = String(uid);
    if (_historyUidByDoc.has(k)) {
      _historyUidByDoc.delete(k);
    } else if (_historyUidByDoc.size >= _HISTORY_UID_MAX) {
      const oldest = _historyUidByDoc.keys().next().value;
      if (oldest !== undefined) _historyUidByDoc.delete(oldest);
    }
    _historyUidByDoc.set(k, v);
  }

  function _topicForRowsSub(cfg, p, filters) {
    if (cfg.table === 'operadores') {
      const { id, isCollection } = resolveRows(cfg, p);
      if (!isCollection && id != null && id !== '') return _topicOp(id);
      return TOPIC_DASH;
    }
    if (cfg.table === 'history') {
      const uidFilter = filters && filters.find(f => f.field === 'uid' && f.value != null && f.value !== '');
      if (uidFilter) return _topicOp(uidFilter.value);
      return TOPIC_DASH;
    }
    if (cfg.table === 'fluxolab_log' || cfg.table === 'fluxolab_checklists' || cfg.table === 'devolucoes') {
      return TOPIC_FLUXO;
    }
    return TOPIC_GLOBAL;
  }

  function _topicForBlobSub(cfg) {
    if (cfg.blobKey === 'fluxolab' || cfg.blobKey === 'fluxolab_checklist_liberados') {
      return TOPIC_FLUXO;
    }
    return TOPIC_GLOBAL;
  }

  function _topicsForEvent(ev) {
    if (!ev) return [];
    if (ev.k === 'blob' || ev.k === 'blob-patch' || ev.k === 'blob-reload') {
      if (ev.key === 'fluxolab' || ev.key === 'fluxolab_checklist_liberados') return [TOPIC_FLUXO];
      return [TOPIC_GLOBAL];
    }
    if (ev.k === 'row') {
      if (ev.t === 'operadores') {
        return (ev.id != null && ev.id !== '') ? [TOPIC_DASH, _topicOp(ev.id)] : [TOPIC_DASH];
      }
      if (ev.t === 'history') {
        const uid = (ev.raw && ev.raw.uid)
          || (ev.patch && ev.patch.uid)
          || ev.uid
          || (ev.id != null ? _historyUidByDoc.get(String(ev.id)) : null);
        return uid ? [TOPIC_DASH, _topicOp(uid)] : [TOPIC_DASH];
      }
      if (ev.t === 'fluxolab_log' || ev.t === 'fluxolab_checklists' || ev.t === 'devolucoes') {
        return [TOPIC_FLUXO];
      }
      return [TOPIC_GLOBAL];
    }
    if (ev.k === 'rows-batch' || ev.k === 'rows-reload') {
      if (ev.t === 'fluxolab_log' || ev.t === 'fluxolab_checklists' || ev.t === 'devolucoes') {
        return [TOPIC_FLUXO];
      }
      if (ev.t === 'operadores') {
        if (ev.k === 'rows-batch' && ev.patch && typeof ev.patch === 'object') {
          const keys = Object.keys(ev.patch);
          if (keys.length > 0 && keys.length <= 10) {
            return [TOPIC_DASH, ...keys.map(_topicOp)];
          }
        }
        return [TOPIC_DASH];
      }
      if (ev.t === 'history') {
        if (ev.k === 'rows-batch' && ev.patch && typeof ev.patch === 'object') {
          const uids = new Set();
          for (const [cid, val] of Object.entries(ev.patch)) {
            const u = (val && typeof val === 'object' && val.uid) || _historyUidByDoc.get(String(cid));
            if (u) uids.add(String(u));
          }
          if (uids.size > 0 && uids.size <= 10) {
            return [TOPIC_DASH, ...Array.from(uids).map(_topicOp)];
          }
        }
        return [TOPIC_DASH];
      }
      return [TOPIC_GLOBAL];
    }
    return [TOPIC_GLOBAL];
  }

  // Reconciliação periódica (rede de segurança caso um evento Realtime se perca).
  // Era 90s por assinatura; com ~13 assinaturas ativas isso sozinho gerava
  // centenas de requisições por dia em cada aba aberta. 300s + pausa quando a
  // aba está em segundo plano cortam esse tráfego drasticamente, sem
  // perder consistência (o Realtime continua entregando as mudanças na hora).
  const RECONCILE_MS = 1800000; // 30 min (era 15): realtime e o resync ao voltar de background longo ja cobrem; menos requisicoes = menos log
  const BLOB_BROADCAST_MAX = 64000; // 64 KB: evita cair em 'blob-reload' (que forçava N clientes a darem SELECT simultâneo)
  const VIS_RESYNC_MIN_HIDDEN_MS = 300000; // 5 min: Alt+Tab rápido não dispara releitura de todas as tabelas
  let _tabHiddenAt = 0;

  // Mapa topic -> { topic, ch, joined, hadDisconnect, reconnectTimer, teardownTimer, outbox[], handlers:Set, resyncs:Set }
  const _topicBuses = new Map();

  function _topicEntry(topic) {
    let entry = _topicBuses.get(topic);
    if (!entry) {
      entry = {
        topic,
        ch: null,
        joined: false,
        hadDisconnect: false,
        reconnectTimer: null,
        teardownTimer: null,
        outbox: [],
        handlers: new Set(),
        resyncs: new Set(),
      };
      _topicBuses.set(topic, entry);
    }
    return entry;
  }

  function _topicDispatch(entry, ev) {
    if (!entry || !ev) return;
    entry.handlers.forEach((h) => {
      try { h(ev); } catch (e) { console.warn('[shim] bus handler erro:', entry.topic, e); }
    });
  }

  function _topicEnsure(entry) {
    if (!entry) return null;
    if (entry.ch && (entry.ch.state === 'joined' || entry.ch.state === 'joining')) return entry.ch;
    if (entry.ch) {
      const stale = entry.ch;
      entry.ch = null;
      try { supa.removeChannel(stale); } catch (e) {}
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    entry.joined = false;
    const ch = supa.channel(entry.topic, { config: { broadcast: { self: false, ack: false } } })
      .on('broadcast', { event: 'mut' }, (msg) => _topicDispatch(entry, msg && msg.payload));
    entry.ch = ch;
    ch.subscribe((status) => {
      if (ch !== entry.ch) return;
      if (status === 'SUBSCRIBED') {
        entry.joined = true;
        while (entry.outbox.length > 0) {
          const pendingEv = entry.outbox.shift();
          try { entry.ch.send({ type: 'broadcast', event: 'mut', payload: pendingEv }); } catch (e) {}
        }
        if (entry.hadDisconnect) {
          entry.hadDisconnect = false;
          _staggeredResyncs(entry.resyncs, entry.topic);
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        entry.joined = false;
        entry.hadDisconnect = true;
        if (entry.ch === ch) {
          entry.ch = null;
          try { supa.removeChannel(ch); } catch (e) {}
        }
        if (!_paused && entry.handlers.size > 0 && !entry.reconnectTimer) {
          entry.reconnectTimer = setTimeout(() => {
            entry.reconnectTimer = null;
            if (!_paused && entry.handlers.size > 0) _topicEnsure(entry);
          }, 1500);
        }
      }
    });
    return entry.ch;
  }

  function _getRealtimeRestConfig() {
    const rtUrl = (supa && supa.realtimeUrl)
      || (supa && supa.supabaseUrl ? String(supa.supabaseUrl).replace(/\/+$/, '') + '/realtime/v1' : null);
    const apiKey = (supa && supa.supabaseKey)
      || (supa && supa.realtime && supa.realtime.apiKey)
      || (supa && supa.headers && supa.headers.apikey)
      || null;
    if (!rtUrl || !apiKey) return null;
    const endpoint = String(rtUrl).replace(/\/+$/, '') + '/api/broadcast';
    const headers = {
      'Content-Type': 'application/json',
      'apikey': apiKey,
    };
    const bearer = (String(apiKey).indexOf('eyJ') === 0)
      ? apiKey
      : (supa && supa.realtime && supa.realtime.accessTokenValue) || null;
    if (bearer) headers['Authorization'] = 'Bearer ' + bearer;
    const customFetch = (supa && supa.realtime && typeof supa.realtime.fetch === 'function')
      ? supa.realtime.fetch
      : null;
    const doFetch = customFetch
      ? (url, init) => customFetch.call(typeof globalThis !== 'undefined' ? globalThis : undefined, url, init)
      : (typeof fetch === 'function' ? (url, init) => fetch(url, init) : null);
    if (!doFetch) return null;
    return { endpoint, headers, doFetch };
  }

  function _httpBroadcast(topics, ev) {
    if (!topics || !topics.length) return;
    const restCfg = _getRealtimeRestConfig();
    if (restCfg) {
      let body;
      try {
        body = JSON.stringify({
          messages: topics.map(t => ({ topic: t, event: 'mut', payload: ev, private: false })),
        });
      } catch (e) {
        console.warn('[shim] HTTP broadcast serialize erro:', e);
        return;
      }
      Promise.resolve().then(() => restCfg.doFetch(restCfg.endpoint, {
        method: 'POST',
        headers: restCfg.headers,
        body,
      })).then((res) => {
        if (res && !res.ok) {
          console.warn('[shim] HTTP broadcast status:', res.status, topics.join(','));
        }
      }).catch((err) => {
        console.warn('[shim] HTTP broadcast erro:', err && err.message || err);
      });
      return;
    }
    // Fallback para ambientes/clients sem realtimeUrl/supabaseKey expostos:
    // usa channel.httpSend() (ou channel.send()) sem .subscribe() e remove logo em seguida.
    for (const topic of topics) {
      try {
        const tmp = supa.channel(topic, { config: { broadcast: { self: false, ack: false } } });
        const sendProm = (typeof tmp.httpSend === 'function')
          ? tmp.httpSend('mut', ev)
          : tmp.send({ type: 'broadcast', event: 'mut', payload: ev });
        Promise.resolve(sendProm)
          .catch(() => {})
          .finally(() => { try { supa.removeChannel(tmp); } catch (e) {} });
      } catch (e) {
        console.warn('[shim] fallback HTTP broadcast falhou:', topic, e);
      }
    }
  }

  function _busDispatch(ev, explicitTopics) {
    if (!ev) return;
    const rawTopics = explicitTopics || _topicsForEvent(ev);
    const seen = new Set();
    for (const topic of rawTopics) {
      if (!topic || seen.has(topic)) continue;
      seen.add(topic);
      const entry = _topicBuses.get(topic);
      if (entry && entry.handlers.size > 0) _topicDispatch(entry, ev);
    }
  }

  function _busSendRemote(ev, explicitTopics) {
    if (!ev || USE_PG_CHANGES) return;
    const rawTopics = explicitTopics || _topicsForEvent(ev);
    const seen = new Set();
    const httpTopics = [];
    for (const topic of rawTopics) {
      if (!topic || seen.has(topic)) continue;
      seen.add(topic);
      try {
        const entry = _topicBuses.get(topic);
        if (!_paused && entry && entry.joined && entry.ch) {
          entry.ch.send({ type: 'broadcast', event: 'mut', payload: ev });
        } else if (!_paused && entry && entry.handlers.size > 0) {
          _topicEnsure(entry);
          if (entry.outbox.length > 100) entry.outbox.shift();
          entry.outbox.push(ev);
        } else {
          httpTopics.push(topic);
        }
      } catch (e) {
        console.warn('[shim] bus publish falhou:', topic, e);
      }
    }
    if (httpTopics.length) _httpBroadcast(httpTopics, ev);
  }

  function busPublish(ev) {
    const topics = _topicsForEvent(ev);
    _busDispatch(ev, topics); // fan-out local (broadcast self:false não volta pra origem)
    _busSendRemote(ev, topics);
  }

  function pubRow(table, id, dateKey, op, extra) {
    busPublish(Object.assign({ k: 'row', t: table, id: id, dk: dateKey || null, op: op }, extra || {}));
  }
  function pubRowsReload(table, dateKey) {
    busPublish({ k: 'rows-reload', t: table, dk: dateKey || null });
  }
  function pubBlob(blobKey, data) {
    let payload;
    try { payload = JSON.stringify(data || {}); } catch (e) { payload = null; }
    if (payload && payload.length <= BLOB_BROADCAST_MAX) busPublish({ k: 'blob', key: blobKey, data: data || {} });
    else busPublish({ k: 'blob-reload', key: blobKey });
  }
  function _applyBlobPatchInPlace(blobKey, pathArr, patchObj) {
    const cached = _blobCache.get(blobKey);
    if (!cached || !cached.loaded || !cached.data || typeof cached.data !== 'object') return null;
    const clone = JSON.parse(JSON.stringify(cached.data));
    const p = Array.isArray(pathArr) ? pathArr : [];
    if (!p.length) {
      if (patchObj && typeof patchObj === 'object') Object.assign(clone, patchObj);
    } else {
      let cur = clone;
      for (let i = 0; i < p.length; i++) {
        const k = p[i];
        if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
        cur = cur[k];
      }
      if (patchObj && typeof patchObj === 'object') {
        for (const [pk, pv] of Object.entries(patchObj)) {
          if (pv === null) delete cur[pk];
          else cur[pk] = pv;
        }
      }
    }
    _blobCacheSet(blobKey, clone, { hasSub: true });
    return _blobCache.get(blobKey).data;
  }
  function pubBlobPatch(blobKey, pathArr, patchObj) {
    _applyBlobPatchInPlace(blobKey, pathArr, patchObj);
    busPublish({ k: 'blob-patch', key: blobKey, path: pathArr || [], patch: patchObj || {} });
  }

  // OTIMIZAÇÃO: derrubar o canal do tópico assim que o último handler solta (release)
  // e reabrir no próximo busSubscribe causava reconexões desnecessárias na troca de telas.
  // Damos um respiro por tópico antes de fechar de verdade; se alguém se inscrever nesse
  // meio tempo, cancelamos o fechamento e reaproveitamos o canal já conectado.
  const BUS_TEARDOWN_GRACE_MS = 8000;

  // ── Helper: dispara resyncs escalonados para evitar request storm ──────
  // Cada fn recebe um delay incremental de STAGGER_MS ± jitter, garantindo
  // que N listeners não disparem todos ao mesmo tempo (N × GET = spike).
  const STAGGER_BASE_MS = 200;  // intervalo base entre cada resync
  const STAGGER_JITTER  = 150;  // jitter aleatório extra por listener
  const _lastResyncTsByScope = new Map();
  function _staggeredResyncs(resyncsSet, scopeKey) {
    if (!resyncsSet || !resyncsSet.size) return;
    const scope = scopeKey || 'all';
    const now = Date.now();
    // Evita disparar 2 rajadas seguidas no mesmo escopo (ex: visibilitychange duplo)
    // sem bloquear o resync independente de outros tópicos reconectando após queda de rede.
    const prevTs = _lastResyncTsByScope.get(scope) || 0;
    if (now - prevTs < 3000) return;
    _lastResyncTsByScope.set(scope, now);
    let delay = 0;
    const keyDelays = new Map();
    resyncsSet.forEach((fn) => {
      const key = fn && fn._resyncKey;
      let d;
      if (key && keyDelays.has(key)) {
        d = keyDelays.get(key);
      } else {
        d = delay;
        if (key) keyDelays.set(key, d);
        delay += STAGGER_BASE_MS + Math.floor(Math.random() * STAGGER_JITTER);
      }
      setTimeout(() => { try { fn(); } catch (e) {} }, d);
    });
  }

  function busSubscribe(topic, handler, resync) {
    const entry = _topicEntry(topic);
    if (entry.teardownTimer) { clearTimeout(entry.teardownTimer); entry.teardownTimer = null; }
    entry.handlers.add(handler);
    if (resync) {
      entry.resyncs.add(resync);
      _resyncs.add(resync);
    }
    if (!_paused) _topicEnsure(entry);
    // OTIMIZAÇÃO F: jitter individual por listener — evita que todos os
    // listeners criados no mesmo instante (init do app) disparem juntos
    // a cada RECONCILE_MS (sincronização de phase = rajada periódica).
    // O jitter de ±RECONCILE_MS/2 distribui os timers uniformemente.
    const jitter = Math.floor(Math.random() * RECONCILE_MS) - Math.floor(RECONCILE_MS / 2);
    const effectiveInterval = Math.max(30000, RECONCILE_MS + jitter);
    const timer = setInterval(() => {
      if (_paused || !resync) return;
      // Aba em segundo plano não precisa reconciliar: ao voltar ao foco o
      // handler de visibilitychange abaixo faz um resync imediato.
      if (typeof document !== 'undefined' && document.hidden) return;
      resync();
    }, effectiveInterval);
    if (typeof document !== 'undefined' && resync && !_visResyncBound) {
      _visResyncBound = true;
      // OTIMIZAÇÃO G: escalonar resyncs ao voltar de background em vez de
      // disparar todos simultaneamente (era: _resyncs.forEach(fn => fn())).
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          _tabHiddenAt = Date.now();
          return;
        }
        if (_paused) return;
        // Só ressincroniza via GET se a aba ficou oculta por pelo menos 5 min
        if (_tabHiddenAt && (Date.now() - _tabHiddenAt >= VIS_RESYNC_MIN_HIDDEN_MS)) {
          _tabHiddenAt = 0;
          _staggeredResyncs(_resyncs, 'all');
        }
      });
    }
    return {
      release() {
        entry.handlers.delete(handler);
        if (resync) {
          entry.resyncs.delete(resync);
          _resyncs.delete(resync);
        }
        clearInterval(timer);
        if (entry.handlers.size === 0) {
          if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = null; }
          if (entry.teardownTimer) clearTimeout(entry.teardownTimer);
          entry.teardownTimer = setTimeout(() => {
            entry.teardownTimer = null;
            if (entry.handlers.size === 0) {
              if (entry.ch) {
                const oldCh = entry.ch;
                entry.ch = null;
                entry.joined = false;
                try { supa.removeChannel(oldCh); } catch (e) {}
              }
              entry.outbox.length = 0;
              if (_topicBuses.get(topic) === entry) _topicBuses.delete(topic);
            }
          }, BUS_TEARDOWN_GRACE_MS);
        }
      },
    };
  }

  // ══════════════════════════════════════════════════════════════════
  // OTIMIZAÇÃO C: MULTIPLEXAÇÃO DE CANAIS REALTIME
  // ------------------------------------------------------------------
  // Antes: cada .ref().on('value') abria UM canal próprio (~18-20 por
  // sessão). Agora, todas as assinaturas que apontam para a mesma
  // (tabela + filtro) compartilham UM ÚNICO canal. O fan-out passa a
  // ser feito localmente, em memória.
  //
  // Também pausa TODOS os canais quando a aba fica oculta por mais de
  // PAUSE_AFTER_MS, e re-sincroniza (refetch) ao voltar.
  // ══════════════════════════════════════════════════════════════════
  const _subs = new Map(); // subKey -> { pgFilter, handlers:Set, channel }
  const _resyncs = new Set(); // fns chamadas ao retomar do modo pausado
  let _visResyncBound = false;
  let _paused = false;

  function _openChannel(entry, subKey) {
    if (entry.channel) return;
    entry.channel = supa.channel('shim_mux_' + subKey + '_' + (++_listenerSeq))
      .on('postgres_changes', entry.pgFilter, (payload) => {
        entry.handlers.forEach((h) => {
          try { h(payload); } catch (e) { console.warn('[shim] handler erro:', e); }
        });
      })
      .subscribe();
  }

  function sharedSubscribe(pgFilter, handler, resync) {
    const subKey = [pgFilter.table, pgFilter.filter || '*'].join('|');
    let entry = _subs.get(subKey);
    if (!entry) {
      entry = { pgFilter, handlers: new Set(), channel: null };
      _subs.set(subKey, entry);
    }
    entry.handlers.add(handler);
    if (resync) _resyncs.add(resync);
    if (!_paused) _openChannel(entry, subKey);

    return {
      release() {
        entry.handlers.delete(handler);
        if (resync) _resyncs.delete(resync);
        if (entry.handlers.size === 0) {
          if (entry.channel) supa.removeChannel(entry.channel);
          _subs.delete(subKey);
        }
      },
    };
  }

  // ── Pausa quando a aba fica oculta (economiza mensagens por cliente) ──
  // 5 minutos evita derrubar/reconectar canais e refazer SELECTs em Alt+Tab rápido.
  const PAUSE_AFTER_MS = 300000;
  let _pauseTimer = null;

  function _pauseAll() {
    if (_paused) return;
    _paused = true;
    _subs.forEach((entry) => {
      if (entry.channel) { supa.removeChannel(entry.channel); entry.channel = null; }
    });
    _topicBuses.forEach((entry) => {
      if (entry.teardownTimer) { clearTimeout(entry.teardownTimer); entry.teardownTimer = null; }
      if (entry.reconnectTimer) { clearTimeout(entry.reconnectTimer); entry.reconnectTimer = null; }
      entry.joined = false;
      if (entry.ch) {
        const oldCh = entry.ch;
        entry.ch = null;
        try { supa.removeChannel(oldCh); } catch (e) {}
      }
    });
  }
  function _resumeAll() {
    if (!_paused) return;
    _paused = false;
    _tabHiddenAt = 0;
    // OTIMIZAÇÃO I: NÃO limpar o blobCache inteiro — preserva dados válidos
    // e evita re-fetch de blobs que não mudaram enquanto a aba estava pausada.
    // O Realtime bus entrega qualquer mudança real assim que reconectar.
    // Apenas invalida entradas sem subscrição ativa (podem ter expirado).
    _blobCache.forEach((entry, key) => {
      if (!entry.hasSub) _blobCache.delete(key);
    });
    _subs.forEach((entry, subKey) => _openChannel(entry, subKey));
    _topicBuses.forEach((entry, topic) => {
      if (entry.handlers.size > 0) _topicEnsure(entry);
      else _topicBuses.delete(topic);
    });
    // OTIMIZAÇÃO J: escalonar resyncs em vez de disparar todos ao mesmo tempo.
    // Com N clientes voltando de background juntos, isso evita N×M requests
    // simultâneos (o "request storm" que gera os picos de 4k).
    _staggeredResyncs(_resyncs, 'all');
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        clearTimeout(_pauseTimer);
        _pauseTimer = setTimeout(_pauseAll, PAUSE_AFTER_MS);
      } else {
        clearTimeout(_pauseTimer);
        _resumeAll();
      }
    });
  }


  // OTIMIZAÇÃO A: em vez de refazer SELECT * a cada evento, aplicamos o
  // delta do payload Realtime no cache local. Reduz drasticamente o
  // tráfego de GET /rest/v1/<tabela> (causa das rajadas 522/525).
  function rowsSubscribe(cfg, p, cb, filters) {
    const { dateKey, id, isCollection } = resolveRows(cfg, p);
    let cache = null;
    let initialLoaded = false;
    const earlyPatches = new Map(); // id -> patch acumulado antes do initial load

    // Carrega estado inicial UMA VEZ.
    rowsGet(cfg, p, filters).then(v => {
      cache = isCollection ? (v || {}) : v;
      initialLoaded = true;
      if (earlyPatches.size > 0) {
        if (isCollection && cache && typeof cache === 'object') {
          earlyPatches.forEach((patchObj, pid) => {
            if (cache[pid]) cache[pid] = Object.assign({}, cache[pid], patchObj);
          });
        } else if (!isCollection && cache && typeof cache === 'object') {
          const patchObj = earlyPatches.get(id);
          if (patchObj) cache = Object.assign({}, cache, patchObj);
        }
        earlyPatches.clear();
      }
      cb(makeSnapshot(cache));
    }).catch(err => console.warn('[shim] initial load falhou:', cfg.table, err));

    // Filtro server-side: se assinatura é de um único registro, filtra por id
    // (reduz eventos entregues ao cliente).
    let pgFilter;
    if (!isCollection) {
      pgFilter = { event: '*', schema: 'public', table: cfg.table, filter: 'id=eq.' + id };
    } else {
      const uidFilter = filters && filters.find(f => f.field === 'uid');
      if (uidFilter) {
        pgFilter = { event: '*', schema: 'public', table: cfg.table, filter: 'uid=eq.' + uidFilter.value };
      } else if (dateKey) {
        pgFilter = { event: '*', schema: 'public', table: cfg.table, filter: 'date_key=eq.' + dateKey };
      } else {
        pgFilter = { event: '*', schema: 'public', table: cfg.table };
      }
    }

    // Verifica filtros locais (orderByChild/equalTo) contra a coluna espelhada.
    const passesFilters = (raw) => {
      if (!filters || !filters.length) return true;
      if (!raw) return false;
      return filters.every(f => raw[f.field] === f.value);
    };

    const onPayload = (payload) => {
      try {
        if (isCollection) {
          if (cache == null) cache = {};
          const rowNew = payload.new || {};
          const rowOld = payload.old || {};
          const rid = rowNew.id || rowOld.id;
          if (!rid) return;
          if (payload.eventType === 'DELETE') {
            if (cache[rid] !== undefined) { delete cache[rid]; cb(makeSnapshot(cache)); }
            return;
          }
          const raw = rowNew.raw != null ? rowNew.raw : rowNew;
          if (!passesFilters(raw)) {
            if (cache[rid] !== undefined) { delete cache[rid]; cb(makeSnapshot(cache)); }
            return;
          }
          cache[rid] = raw;
          cb(makeSnapshot(cache));
        } else {
          if (payload.eventType === 'DELETE') { cache = null; cb(makeSnapshot(null)); return; }
          const raw = payload.new && payload.new.raw != null ? payload.new.raw : payload.new;
          cache = raw;
          cb(makeSnapshot(cache));
        }
      } catch(e) { console.warn('[shim] delta apply erro:', e); }
    };

    let batchSeq = 0; // incrementa a cada lote local aplicado (protege contra resync "velho" sobrescrevendo o lote)
    const resync = () => {
      const seqAtStart = batchSeq;
      rowsGet(cfg, p, filters).then(v => {
        if (seqAtStart !== batchSeq) return; // um lote mais novo já foi aplicado; descarta a leitura antiga
        cache = isCollection ? (v || {}) : v;
        cb(makeSnapshot(cache));
      }).catch(() => {});
    };
    resync._resyncKey = _rowsFlightKey(cfg, p, filters);

    // Bus: aplica o delta publicado pelo autor da escrita, sem refetch.
    const relevant = (ev) =>
      ev.t === cfg.table &&
      (dateKey ? ev.dk === dateKey : true) &&
      (isCollection ? true : ev.id === id);

    let missingRowResyncTimer = null;
    const scheduleMissingRowResync = () => {
      if (missingRowResyncTimer) return;
      missingRowResyncTimer = setTimeout(() => {
        missingRowResyncTimer = null;
        resync();
      }, 250);
    };

    const onBus = (ev) => {
      try {
        if (ev.k === 'rows-batch') {
          if (ev.t === cfg.table && (!dateKey || ev.dk === dateKey) && isCollection && ev.patch && typeof ev.patch === 'object') {
            if (cache == null) cache = {};
            batchSeq++;
            for (const [cid, val] of Object.entries(ev.patch)) {
              if (val === null || val === undefined) delete cache[cid];
              else if (passesFilters(val)) cache[cid] = val;
            }
            if (cfg.table === 'fluxolab_checklists') {
              try { localStorage.setItem(_CL_RAW_LS_KEY, JSON.stringify(cache)); } catch(e) {}
            }
            cb(makeSnapshot(cache));
          }
          return;
        }
        if (ev.k === 'rows-reload') {
          if (ev.t === cfg.table && (!dateKey || ev.dk === dateKey)) resync();
          return;
        }
        if (ev.k !== 'row' || !relevant(ev)) return;
        if (cfg.table === 'history') {
          if (ev.raw && ev.raw.uid) _rememberHistoryUid(ev.id, ev.raw.uid);
          else if (ev.patch && ev.patch.uid) _rememberHistoryUid(ev.id, ev.patch.uid);
        }
        if (isCollection) {
          if (!initialLoaded && ev.op === 'patch') {
            earlyPatches.set(ev.id, Object.assign({}, earlyPatches.get(ev.id) || {}, ev.patch));
            return;
          }
          if (cache == null) cache = {};
          if (ev.op === 'del') {
            if (cache[ev.id] !== undefined) {
              delete cache[ev.id];
              if (cfg.table === 'fluxolab_checklists') {
                try { localStorage.setItem(_CL_RAW_LS_KEY, JSON.stringify(cache)); } catch(e) {}
              }
              cb(makeSnapshot(cache));
            }
            return;
          }
          // Se um patch chegar para uma linha cujo 'set' inicial foi perdido (ex: aba oculta/reconexão),
          // dispara um resync leve da coleção em vez de descartar silenciosamente a finalização do SELB.
          if (ev.op === 'patch' && !cache[ev.id]) {
            scheduleMissingRowResync();
            return;
          }
          const raw = ev.op === 'patch'
            ? Object.assign({}, cache[ev.id] || {}, ev.patch)
            : ev.raw;
          if (!passesFilters(raw)) {
            if (cache[ev.id] !== undefined) { delete cache[ev.id]; cb(makeSnapshot(cache)); }
            return;
          }
          cache[ev.id] = raw;
          if (cfg.table === 'fluxolab_checklists') {
            try { localStorage.setItem(_CL_RAW_LS_KEY, JSON.stringify(cache)); } catch(e) {}
          }
          cb(makeSnapshot(cache));
        } else {
          if (ev.op === 'del') { cache = null; cb(makeSnapshot(null)); return; }
          if (!initialLoaded && ev.op === 'patch') {
            earlyPatches.set(id, Object.assign({}, earlyPatches.get(id) || {}, ev.patch));
            return;
          }
          if (ev.op === 'patch' && !cache) return;
          cache = ev.op === 'patch' ? Object.assign({}, cache || {}, ev.patch) : ev.raw;
          cb(makeSnapshot(cache));
        }
      } catch (e) { console.warn('[shim] bus delta erro:', e); }
    };

    if (USE_PG_CHANGES) return sharedSubscribe(pgFilter, onPayload, resync);
    return busSubscribe(_topicForRowsSub(cfg, p, filters), onBus, resync);
  }

  // Para blob (JSON inteiro em fluxolab_state) o payload NEW já traz o JSON
  // completo — evitamos o SELECT extra usando payload.new.data.
  function blobSubscribe(cfg, p, cb) {
    const bp = p.slice(1);
    _blobCacheMarkSub(cfg.blobKey);
    const emit = (blob) => cb(makeSnapshot(bp.length ? getIn(blob, bp) : blob));
    blobLoad(cfg.blobKey).then(emit).catch(err => console.warn('[shim] blob load falhou:', cfg.blobKey, err));
    const onPayload = (payload) => {
        try {
          if (payload.eventType === 'DELETE') {
            _blobCacheSet(cfg.blobKey, {}, { hasSub: true });
            emit({}); return;
          }
          const blob = (payload.new && payload.new.data) || {};
          _blobCacheSet(cfg.blobKey, blob, { hasSub: true });
          emit(blob);
        } catch(e) { console.warn('[shim] blob delta erro:', e); }
    };

    const resync = () => {
      _blobCache.delete(cfg.blobKey);           // força releitura real
      blobLoad(cfg.blobKey).then((b) => {
        _blobCacheSet(cfg.blobKey, b, { hasSub: true });
        emit(b);
      }).catch(() => {});
    };

    const onBus = (ev) => {
      if (!ev || ev.key !== cfg.blobKey) return;
      if (ev.k === 'blob') {
        _blobCacheSet(cfg.blobKey, ev.data || {}, { hasSub: true });
        emit(ev.data || {});
      } else if (ev.k === 'blob-patch') {
        const updated = _applyBlobPatchInPlace(cfg.blobKey, ev.path, ev.patch);
        if (updated) emit(updated);
        else resync();
      } else if (ev.k === 'blob-reload') {
        resync();
      }
    };

    if (USE_PG_CHANGES) {
      return sharedSubscribe(
        { event: '*', schema: 'public', table: 'fluxolab_state', filter: 'key=eq.' + cfg.blobKey },
        onPayload,
        resync,
      );
    }
    return busSubscribe(_topicForBlobSub(cfg), onBus, resync);
  }

  // ── Objeto "ref" ──────────────────────────────────────────────────
  function ref(path) {
    const p = parts(path);
    const rootName = p[0];

    if (rootName === '.info' && p[1] === 'connected') {
      return {
        on(_evt, cb) { cb({ val: () => true }); return cb; },
        off() {},
      };
    }

    const cfg = ROOTS[rootName];
    if (!cfg) {
      console.warn('[supabase-compat-shim] caminho não mapeado:', path);
      // fallback inerte — não quebra o app, só não persiste nada
      return {
        push: async () => ({ key: genPushKey() }),
        set: async () => {}, update: async () => {}, remove: async () => {},
        once: async (_e, ok) => { const s = makeSnapshot(null); ok && ok(s); return s; },
        on: (_e, cb) => { cb(makeSnapshot(null)); return cb; },
        off: () => {}, child: (k) => ref(path + '/' + k),
      };
    }

    let _pendingField = null;
    const _filters = [];

    const self = {
      child(k) { return ref(path + '/' + k); },

      async set(value) {
        if (cfg.mode === 'blob') {
          const bp = p.slice(1);
          if (!bp.length) return blobSave(cfg.blobKey, value);
          // Caso especial FluxoLAB: gravar em /fluxolab/<bolsao>/<selbKey> usa sempre
          // movimentação atômica (fluxolab_move_selb) para garantir que o SELB seja
          // removido de qualquer outro bolsão antes de entrar no destino.
          if (cfg.blobKey === 'fluxolab' && bp.length === 2 && value && typeof value === 'object') {
            try {
              await fluxolabMoveSelb(bp[1], bp[0], value);
              return;
            } catch (e) { /* fallback abaixo */ }
          }
          // Merge atômico da chave via jsonb_patch_blob (nunca sobrescreve o blob inteiro com cache local)
          if (value !== null && value !== undefined) {
            try {
              const parentPath = bp.slice(0, -1);
              const leafKey = bp[bp.length - 1];
              const { error } = await supa.rpc('jsonb_patch_blob', {
                p_key: cfg.blobKey,
                p_path: parentPath,
                p_patch: { [leafKey]: value },
              });
              if (!error) {
                pubBlobPatch(cfg.blobKey, parentPath, { [leafKey]: value });
                return;
              }
            } catch (e) { /* fallback abaixo */ }
          }
          const blob = await blobLoad(cfg.blobKey, true);
          setIn(blob, bp, value);
          return blobSave(cfg.blobKey, blob);
        }
        return rowsSet(cfg, p, value);
      },

      async update(patch) {
        if (cfg.mode === 'blob') {
          // Merge atômico dentro do Postgres — mesma razão do rowsUpdate acima:
          // evita perder chaves quando dois updates concorrentes acontecem
          // no mesmo nó/blob quase ao mesmo tempo.
          const bp = p.slice(1);
          const { error } = await supa.rpc('jsonb_patch_blob', {
            p_key: cfg.blobKey,
            p_path: bp,
            p_patch: patch,
          });
          if (error) throw error;
          pubBlobPatch(cfg.blobKey, bp, patch);
          return;
        }
        return rowsUpdate(cfg, p, patch);
      },

      async remove() {
        if (cfg.mode === 'blob') {
          const bp = p.slice(1);
          if (!bp.length) return blobSave(cfg.blobKey, {});
          const blob = await blobLoad(cfg.blobKey, true);
          delIn(blob, bp);
          return blobSave(cfg.blobKey, blob);
        }
        return rowsRemove(cfg, p);
      },

      push(value) {
        const key = genPushKey();
        const promise = (async () => {
          if (value !== undefined) {
            if (cfg.mode === 'blob') {
              const bp = p.slice(1);
              try {
                const { error } = await supa.rpc('jsonb_patch_blob', {
                  p_key: cfg.blobKey,
                  p_path: bp,
                  p_patch: { [key]: value },
                });
                if (!error) {
                  pubBlobPatch(cfg.blobKey, bp, { [key]: value });
                  return { key };
                }
              } catch (e) { /* fallback abaixo */ }
              const blob = await blobLoad(cfg.blobKey, true);
              const coll = bp.length ? (getIn(blob, bp) || {}) : blob;
              coll[key] = value;
              if (bp.length) setIn(blob, bp, coll);
              await blobSave(cfg.blobKey, bp.length ? blob : coll);
            } else {
              await rowsPush(cfg, p, key, value);
            }
          }
          return { key };
        })();
        promise.key = key;
        return promise;
      },

      async once(_evt, onOk, onErr) {
        try {
          let val;
          if (cfg.mode === 'blob') {
            const blob = await blobLoad(cfg.blobKey);
            const bp = p.slice(1);
            val = bp.length ? getIn(blob, bp) : blob;
          } else {
            val = await rowsGet(cfg, p, _filters);
          }
          const snap = makeSnapshot(val);
          onOk && onOk(snap);
          return snap;
        } catch (e) {
          onErr && onErr(e);
          throw e;
        }
      },

      on(_evt, cb) {
        const token = cfg.mode === 'blob' ? blobSubscribe(cfg, p, cb) : rowsSubscribe(cfg, p, cb, _filters);
        _listeners.set(cb, token);
        return cb;
      },

      off(_evt, cb) {
        const token = _listeners.get(cb);
        if (token) { token.release(); _listeners.delete(cb); }
      },

      orderByChild(field) { _pendingField = field; return self; },
      orderByKey() { return self; },
      orderByValue() { return self; },
      equalTo(value) {
        if (_pendingField) { _filters.push({ field: _pendingField, value }); _pendingField = null; }
        return self;
      },
      startAt() { return self; },
      endAt() { return self; },

      limitToLast(n) {
        // usado só em listas; aplicamos o corte no callback de leitura
        const origOn = self.on;
        return {
          ...self,
          on(evt, cb) {
            return origOn(evt, (snap) => {
              const val = snap.val();
              if (val && typeof val === 'object') {
                const entries = Object.entries(val);
                const sliced = entries.slice(-n);
                cb(makeSnapshot(Object.fromEntries(sliced)));
              } else cb(snap);
            });
          },
        };
      },
    };
    return self;
  }

  // ── Movimentação ATÔMICA de SELB no FluxoLAB ───────────────────────
  // Corrige a duplicação de SELB entre bolsões: mover/remover deixa de
  // ser um "ler blob inteiro -> editar no JS -> regravar blob inteiro"
  // (racy quando duas bipagens acontecem quase juntas) e passa a ser UMA
  // única operação atômica dentro do Postgres (fluxolab_move_selb /
  // fluxolab_remove_selb_everywhere — ver fluxolab_fix_duplicacao.sql),
  // que trava a linha do blob (SELECT ... FOR UPDATE) durante a troca.
  // Requer que as duas funções SQL tenham sido criadas no Supabase.
  // ── Guarda contra RPC inexistente (PGRST202 / 404) ──────────────────
  // Antes, cada bipagem tentava o RPC e recebia 404 do PostgREST, o que
  // inundava os logs (milhares de "POST 404 /rpc/...") e ainda pagava a
  // latência da ida ao servidor. Agora, ao detectar que a função não
  // existe, marcamos e passamos direto ao fallback local até a página
  // ser recarregada (depois de rodar fluxolab_fix_duplicacao.sql).
  const _rpcMissing = new Set();
  function _isMissingFnError(err) {
    if (!err) return false;
    const code = String(err.code || '');
    const msg  = String(err.message || '') + ' ' + String(err.details || '');
    return code === 'PGRST202' || code === '404' ||
           /could not find the function|does not exist|schema cache/i.test(msg);
  }
  async function _rpc(fnName, args) {
    if (_rpcMissing.has(fnName)) {
      const e = new Error('RPC ' + fnName + ' indisponível no banco (rode fluxolab_fix_duplicacao.sql)');
      e.code = 'PGRST202';
      throw e;
    }
    const { data, error } = await supa.rpc(fnName, args);
    if (error) {
      if (_isMissingFnError(error)) {
        _rpcMissing.add(fnName);
        console.warn('[shim] Função SQL ausente: ' + fnName + ' — rode fluxolab_fix_duplicacao.sql no Supabase. Usando fallback local até lá.');
      }
      throw error;
    }
    return data;
  }

  async function fluxolabMoveSelb(selbKey, destBolsao, record) {
    const data = await _rpc('fluxolab_move_selb', {
      p_key: 'fluxolab',
      p_selb_key: selbKey,
      p_dest_bolsao: destBolsao,
      p_record: record,
    });
    const blob = _sanitizeFluxolabBlob(data || {});
    _blobCacheSet('fluxolab', blob, { hasSub: true });
    pubBlob('fluxolab', blob); // avisa outras abas/usuários em tempo real
    return blob;
  }

  async function fluxolabRemoveSelbEverywhere(selbKey) {
    const data = await _rpc('fluxolab_remove_selb_everywhere', {
      p_key: 'fluxolab',
      p_selb_key: selbKey,
    });
    const blob = _sanitizeFluxolabBlob(data || {});
    _blobCacheSet('fluxolab', blob, { hasSub: true });
    pubBlob('fluxolab', blob);
    return blob;
  }

  // ── VARREDURA: remove SELB duplicado entre bolsões (mantém o mais novo) ──
  // Uma única transação no Postgres (fluxolab_dedupe_selbs).
  async function fluxolabDedupeSelbs() {
    const data = await _rpc('fluxolab_dedupe_selbs', { p_key: 'fluxolab' });
    const res  = data || {};
    const blob = _sanitizeFluxolabBlob(res.data || {});
    const removidos = (res.removidos || []).filter(r =>
      r && (!r.bolsao || String(r.bolsao).charAt(0) !== '_') && (!r.mantido_em || String(r.mantido_em).charAt(0) !== '_')
    );
    _blobCacheSet('fluxolab', blob, { hasSub: true });
    pubBlob('fluxolab', blob);
    return { data: blob, removidos };
  }

  async function fluxolabClearAll() {
    const { error } = await supa.from('fluxolab_state').upsert(
      { key: 'fluxolab', data: {}, updated_at: new Date().toISOString() },
      { onConflict: 'key' }
    );
    if (error) throw error;
    _blobCacheSet('fluxolab', {}, { hasSub: true });
    pubBlob('fluxolab', {});
    return {};
  }

  async function reloadBlob(blobKey) {
    const fresh = await blobLoad(blobKey || 'fluxolab', true);
    _blobCacheSet(blobKey || 'fluxolab', fresh, { hasSub: true });
    _busDispatch({ k: 'blob', key: blobKey || 'fluxolab', data: fresh });
    return fresh;
  }

  return {
    ref,
    fluxolabMoveSelb,
    fluxolabRemoveSelbEverywhere,
    fluxolabDedupeSelbs,
    fluxolabClearAll,
    reloadBlob,
    // Diagnóstico: quantos canais Realtime estão realmente abertos.
    _debugChannels() {
      let busCount = 0;
      let totalHandlers = 0;
      const topicos = [];
      _topicBuses.forEach((entry, topic) => {
        if (entry.ch) busCount++;
        totalHandlers += entry.handlers.size;
        topicos.push({
          topic,
          aberto: !!entry.ch,
          conectado: !!entry.joined,
          ouvintes: entry.handlers.size,
          fila: entry.outbox.length,
        });
      });
      return {
        modo: USE_PG_CHANGES ? 'postgres_changes' : 'broadcast-bus-scoped',
        bus: busCount,
        ouvintesBus: totalHandlers,
        canais: busCount + _subs.size,
        pausado: _paused,
        topicos,
        detalhe: Array.from(_subs.entries()).map(([k, v]) => ({ key: k, ouvintes: v.handlers.size })),
      };
    },
  };
}
