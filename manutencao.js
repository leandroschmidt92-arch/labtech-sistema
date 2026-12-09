// ════════════════════════════════════════════════════════════════
// ÁREA DE MANUTENÇÃO
//  • Painel na aba ADMIN com a escala mensal (tanque / sala ar de fora /
//    sala do ar + semanas por linha e equipe da Complexa).
//  • Ao logar, se hoje for o dia da linha do usuário (ou da dupla, para o
//    setor COMPLEXA), mostra por 3 segundos:
//    "HOJE É SEU DIA DE RETIRAR AS PEÇAS".
// Persistência: tabela app_config, chave 'manutencaoSchedule'.
// ════════════════════════════════════════════════════════════════
(function(){
  'use strict';

  const CFG_KEY   = 'manutencaoSchedule';
  const DIAS_COLS = ['SEGUNDA','TERÇA','QUARTA','QUINTA','SEXTA'];
  const LEMBRETE_MS = 3000;
  const LEMBRETE_TXT = 'HOJE É SEU DIA DE RETIRAR AS PEÇAS';

  // Escala padrão (Dezembro/2026) — usada enquanto o admin não salvar nada.
  function defaultSchedule(){
    return {
      titulo: 'MÊS DE DEZEMBRO',
      topo: [
        { area:'TANQUE',         dias:['VICTOR GABRIEL','JOELMA','DOUGLAS','NEILOR','VICTOR CUNHA'] },
        { area:'SALA AR DE FORA',dias:['MARTINS','GUILHERME HARGER','FREDERICO','JOELMA','JOELMA'] },
        { area:'SALA DO AR',     dias:['NEILOR','VICTOR CUNHA','MATHEUS','GUILHERME HARGER','FREDERICO'] },
      ],
      semanas: [
        { label:'SEMANA 1',         inicio:'2026-12-06', fim:'2026-12-12', dias:['LINHA 9','Jhoan e Jean','Rubens e Jackson','João e Adilson','Luis e Idelinson'] },
        { label:'SEMANA 2',         inicio:'2026-12-13', fim:'2026-12-19', dias:['LINHA 1','LINHA 2','LINHA 3','LINHA 4','LINHA 5'] },
        { label:'SEMANA 3',         inicio:'2026-12-20', fim:'2026-12-26', dias:['LINHA 6','LINHA 7','LINHA 8','LINHA 9','Jhoan e Jean'] },
        { label:'SEMANA 4',         inicio:'2026-12-27', fim:'2027-01-02', dias:['Rubens e Jackson','João e Adilson','Luis e Idelinson','LINHA 1','LINHA 2'] },
        { label:'SEMANA 1 - Janeiro',inicio:'2027-01-03', fim:'2027-01-09', dias:['LINHA 3','LINHA 4','LINHA 5','LINHA 6','LINHA 7'] },
      ],
    };
  }

  // ── Utilidades ──────────────────────────────────────────────────
  const esc = s => String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

  function norm(s){
    return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g,'')
      .toUpperCase().replace(/\s+/g,' ').trim();
  }

  function isoOf(d){
    const p = n => String(n).padStart(2,'0');
    return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
  }

  function ddOf(iso){ return (iso || '').slice(8,10); }
  function periodoTxt(w){
    return (w.inicio && w.fim) ? 'Dias (' + ddOf(w.inicio) + ' - ' + ddOf(w.fim) + ')' : '';
  }

  // Distância de edição (tolera pequenas diferenças de grafia: Idelinson/Idelison).
  function lev(a, b){
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n; if (!n) return m;
    let prev = Array.from({length:n+1}, (_,j)=>j);
    for (let i=1;i<=m;i++){
      const cur = [i];
      for (let j=1;j<=n;j++){
        cur[j] = Math.min(prev[j]+1, cur[j-1]+1, prev[j-1] + (a[i-1]===b[j-1]?0:1));
      }
      prev = cur;
    }
    return prev[n];
  }

  function sameFirstName(a, b){
    if (!a || !b) return false;
    if (a === b) return true;
    return Math.min(a.length, b.length) >= 6 && lev(a, b) <= 1;
  }

  // Devolve a célula (texto) de hoje, ou null se não houver (fim de semana / fora das semanas).
  function celulaDeHoje(data, ref){
    const hoje = ref || new Date();
    const dow = hoje.getDay();            // 0=dom ... 6=sáb
    if (dow < 1 || dow > 5) return null;
    const key = isoOf(hoje);
    const sem = (data.semanas || []).find(w => w.inicio && w.fim && key >= w.inicio && key <= w.fim);
    if (!sem) return null;
    return { texto: String((sem.dias || [])[dow-1] || ''), semana: sem, col: dow-1 };
  }

  // A célula é "da linha do usuário" ou "da dupla do usuário (Complexa)"?
  // user: { name, sector, linha }
  function celulaPertenceAoUsuario(texto, user){
    const cel = norm(texto);
    if (!cel || !user) return false;

    const mLinha = cel.match(/LINHA\s*0*(\d+)/);
    if (mLinha){
      const mu = String(user.linha || '').match(/(\d+)/);
      return !!mu && parseInt(mu[1],10) === parseInt(mLinha[1],10);
    }

    // Sem "LINHA": é escala do setor COMPLEXA, identificada pelo nome do usuário.
    if (!norm(user.sector).startsWith('COMPLEX')) return false;
    const nomes = cel.split(/\s+E\s+|,|\/|&|\+/).map(s => s.trim()).filter(Boolean);
    const tokensUser = norm(user.name).split(' ').filter(Boolean);
    if (!tokensUser.length) return false;
    return nomes.some(n => {
      const nTok = n.split(' ')[0];
      return sameFirstName(tokensUser[0], nTok) || norm(user.name) === n || tokensUser.includes(n);
    });
  }

  // ── Dados (Supabase app_config) ──────────────────────────────────
  let _cache = null;
  async function carregar(force){
    if (_cache && !force) return _cache;
    let data = null;
    try {
      const r = await _supa.from('app_config').select('value').eq('key', CFG_KEY).maybeSingle();
      if (r && !r.error && r.data && r.data.value && Array.isArray(r.data.value.semanas)) data = r.data.value;
    } catch(e){ console.warn('[Manutenção] falha ao carregar escala:', e); }
    _cache = data || defaultSchedule();
    return _cache;
  }

  async function salvar(data){
    const r = await _supa.from('app_config').upsert({ key: CFG_KEY, value: data }, { onConflict:'key' });
    if (r && r.error) throw r.error;
    _cache = data;
  }

  // ── Lembrete no login ────────────────────────────────────────────
  function mostrarLembrete(){
    injectCss(); // o estilo só era injetado ao abrir o painel Admin — operadores nunca o recebiam
    const old = document.getElementById('manut-lembrete');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'manut-lembrete';
    el.setAttribute('role','alert');
    el.innerHTML = '<div class="manut-lbt-ico">🔧</div><div class="manut-lbt-txt">' + esc(LEMBRETE_TXT) + '</div>';
    document.body.appendChild(el);
    setTimeout(() => el.classList.add('show'), 30);
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 350);
    }, LEMBRETE_MS);
  }

  // Carrega a escala sem travar o login: se a rede demorar, usa o cache/padrão.
  function carregarComTimeout(ms){
    return Promise.race([
      carregar(true),
      new Promise(res => setTimeout(() => res(_cache || defaultSchedule()), ms)),
    ]);
  }

  async function lembreteLogin(u){
    try {
      if (!u || u.isAdmin) { console.log('[Manutenção] lembrete ignorado (admin/sem usuário)'); return; }
      const data = await carregarComTimeout(2500);
      const hoje = celulaDeHoje(data);
      console.log('[Manutenção] hoje:', hoje ? hoje.texto : '(sem escala)', '| usuário:', u.name, u.sector);
      if (!hoje || !hoje.texto) return;

      let linha = null;
      const local = (typeof users !== 'undefined' && Array.isArray(users)) ? users.find(x => x.id === u.id) : null;
      linha = (local && local.linha) || u.linha || null;
      if (!linha && /LINHA/i.test(hoje.texto)){
        try {
          const cli = (typeof _supaAuthed === 'function' && _supaAuthed()) || _supa;
          const r = await cli.from('operadores').select('raw').eq('id', u.id).maybeSingle();
          if (r && !r.error && r.data && r.data.raw) linha = r.data.raw.linha || null;
        } catch(e){ console.warn('[Manutenção] não foi possível ler a linha do usuário:', e); }
      }

      const ok = celulaPertenceAoUsuario(hoje.texto, { name:u.name, sector:u.sector, linha });
      console.log('[Manutenção] linha:', linha, '| pertence ao usuário:', ok);
      if (ok) mostrarLembrete();
    } catch(e){ console.warn('[Manutenção] lembrete:', e); }
  }

  // ── Painel ADMIN ─────────────────────────────────────────────────
  let _draft = null;      // cópia em edição (null = só leitura)

  function injectCss(){
    if (document.getElementById('manut-css')) return;
    const st = document.createElement('style');
    st.id = 'manut-css';
    st.textContent = `
      .manut-wrap{overflow-x:auto}
      .manut-tbl{border-collapse:collapse;width:100%;min-width:860px;font-family:var(--font);font-size:12px;color:#111;background:#fff}
      .manut-tbl th,.manut-tbl td{border:1px solid #cfcfcf;padding:10px 8px;text-align:center;vertical-align:middle}
      .manut-tbl thead th{background:#000;color:#fff;font-weight:700;letter-spacing:.03em}
      .manut-tbl .manut-corner{font-size:12px;width:170px}
      .manut-tbl tbody th{background:#0b0b0b;color:#fff;font-weight:700;font-size:11px;width:170px}
      .manut-tbl tbody th small{display:block;font-weight:700;margin-top:2px}
      .manut-tbl td{background:#fff;font-weight:500}
      .manut-tbl td.alt{background:#e8e8e8}
      .manut-tbl td.sem{font-style:italic}
      .manut-tbl tr.sep td{background:#000;height:38px;padding:0;border-color:#000}
      .manut-tbl td.today{background:#fde68a;outline:2px solid #f5a623;outline-offset:-2px;font-weight:800}
      .manut-tbl thead th.today-col{background:#f5a623;color:#000}
      .manut-tbl input{width:100%;box-sizing:border-box;border:1px solid #bbb;border-radius:6px;padding:5px 6px;font:inherit;text-align:center;background:#fff;color:#111}
      .manut-tbl tbody th input,.manut-tbl thead th input{background:#1d1d1d;color:#fff;border-color:#444}
      .manut-tbl .manut-dates{display:flex;gap:4px;margin-top:4px}
      .manut-tbl .manut-dates input{padding:3px 2px;font-size:10px}
      .manut-btn{font-family:var(--font);font-size:12px;font-weight:600;padding:7px 14px;border-radius:9px;cursor:pointer;background:none;border:1px solid var(--border2);color:var(--muted)}
      .manut-btn.pri{background:rgba(61,214,140,.15);border-color:var(--accent2);color:var(--accent2);font-weight:700}
      .manut-btn.del{border-color:rgba(242,87,87,.4);color:var(--danger)}
      #manut-lembrete{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%) scale(.92);z-index:100000;pointer-events:none;
        display:flex;align-items:center;gap:18px;padding:26px 38px;border-radius:18px;background:#f5a623;color:#111;
        box-shadow:0 18px 60px rgba(0,0,0,.55);border:3px solid #fff;opacity:0;transition:opacity .3s ease,transform .3s ease;max-width:92vw}
      #manut-lembrete.show{opacity:1;transform:translate(-50%,-50%) scale(1)}
      #manut-lembrete .manut-lbt-ico{font-size:44px;line-height:1}
      #manut-lembrete .manut-lbt-txt{font-size:26px;font-weight:900;letter-spacing:.02em;line-height:1.2}
      @media(max-width:600px){#manut-lembrete{padding:18px 20px;gap:12px}#manut-lembrete .manut-lbt-txt{font-size:18px}#manut-lembrete .manut-lbt-ico{font-size:30px}}
    `;
    document.head.appendChild(st);
  }

  function cellHtml(txt, cls, attrs, editing){
    if (editing) return '<td class="' + cls + '"><input value="' + esc(txt) + '" ' + attrs + '></td>';
    return '<td class="' + cls + '">' + esc(txt) + '</td>';
  }

  function renderTabela(data, editing){
    const hoje = celulaDeHoje(data);
    const hojeCol = hoje ? hoje.col : -1;
    const hojeSem = hoje ? hoje.semana : null;

    let h = '<table class="manut-tbl"><thead><tr><th class="manut-corner" rowspan="2">ÁREA DE MANUTENÇÃO</th><th colspan="5">'
      + (editing ? '<input data-f="titulo" value="' + esc(data.titulo) + '">' : esc(data.titulo)) + '</th></tr><tr>';
    DIAS_COLS.forEach((d,j) => { h += '<th class="' + (j === hojeCol ? 'today-col' : '') + '">' + d + '</th>'; });
    h += '</tr></thead><tbody>';

    data.topo.forEach((row,i) => {
      h += '<tr><th>' + (editing ? '<input data-f="topo.area" data-i="' + i + '" value="' + esc(row.area) + '">' : esc(row.area)) + '</th>';
      for (let j=0;j<5;j++) h += cellHtml(row.dias[j], j === hojeCol ? 'today' : '', 'data-f="topo.dia" data-i="' + i + '" data-j="' + j + '"', editing);
      h += '</tr>';
    });

    h += '<tr class="sep"><td colspan="6"></td></tr>';

    data.semanas.forEach((w,i) => {
      h += '<tr><th>';
      if (editing){
        h += '<input data-f="sem.label" data-i="' + i + '" value="' + esc(w.label) + '">'
          + '<div class="manut-dates"><input type="date" data-f="sem.inicio" data-i="' + i + '" value="' + esc(w.inicio) + '">'
          + '<input type="date" data-f="sem.fim" data-i="' + i + '" value="' + esc(w.fim) + '"></div>'
          + '<button class="manut-btn del" style="margin-top:6px;padding:3px 10px;font-size:10px" onclick="manutRemoverSemana(' + i + ')">Remover</button>';
      } else {
        h += esc(w.label) + '<small>' + esc(periodoTxt(w)) + '</small>';
      }
      h += '</th>';
      for (let j=0;j<5;j++){
        const cls = 'sem' + (j % 2 === 1 ? ' alt' : '') + ((w === hojeSem && j === hojeCol) ? ' today' : '');
        h += cellHtml(w.dias[j], cls, 'data-f="sem.dia" data-i="' + i + '" data-j="' + j + '"', editing);
      }
      h += '</tr>';
    });

    return h + '</tbody></table>';
  }

  function renderBotoes(editing){
    const box = document.getElementById('manut-actions');
    if (!box) return;
    box.innerHTML = editing
      ? '<button class="manut-btn" onclick="manutAdicionarSemana()">+ Semana</button>'
        + '<button class="manut-btn" onclick="manutCancelar()">Cancelar</button>'
        + '<button class="manut-btn pri" onclick="manutSalvar()">💾 Salvar</button>'
      : '<button class="manut-btn" onclick="manutTestarLembrete()">🔔 Testar lembrete</button>'
        + '<button class="manut-btn" onclick="manutEditar()">✏️ Editar</button>';
  }

  async function renderAdmin(){
    const body = document.getElementById('manut-body');
    if (!body) return;
    injectCss();
    if (!_draft){
      body.innerHTML = '<div style="text-align:center;padding:14px;color:var(--muted);font-size:12px">Carregando...</div>';
      const data = await carregar(true);
      if (_draft) return;
      body.innerHTML = renderTabela(data, false);
      renderBotoes(false);
    } else {
      body.innerHTML = renderTabela(_draft, true);
      renderBotoes(true);
    }
  }

  function onInput(e){
    const t = e.target;
    if (!_draft || !t || !t.dataset || !t.dataset.f) return;
    const i = +t.dataset.i, j = +t.dataset.j, v = t.value;
    switch (t.dataset.f){
      case 'titulo':     _draft.titulo = v; break;
      case 'topo.area':  _draft.topo[i].area = v; break;
      case 'topo.dia':   _draft.topo[i].dias[j] = v; break;
      case 'sem.label':  _draft.semanas[i].label = v; break;
      case 'sem.inicio': _draft.semanas[i].inicio = v; break;
      case 'sem.fim':    _draft.semanas[i].fim = v; break;
      case 'sem.dia':    _draft.semanas[i].dias[j] = v; break;
    }
  }

  // ── Ações expostas (onclick) ─────────────────────────────────────
  window.manutEditar = async function(){
    const data = await carregar(false);
    _draft = JSON.parse(JSON.stringify(data));
    renderAdmin();
  };
  window.manutCancelar = function(){ _draft = null; renderAdmin(); };
  window.manutTestarLembrete = mostrarLembrete;
  window.manutAdicionarSemana = function(){
    if (!_draft) return;
    const ult = _draft.semanas[_draft.semanas.length-1];
    let ini = '', fim = '';
    if (ult && ult.fim){
      const d = new Date(ult.fim + 'T12:00:00'); d.setDate(d.getDate()+1); ini = isoOf(d);
      d.setDate(d.getDate()+6); fim = isoOf(d);
    }
    _draft.semanas.push({ label:'SEMANA ' + (_draft.semanas.length+1), inicio:ini, fim:fim, dias:['','','','',''] });
    renderAdmin();
  };
  window.manutRemoverSemana = function(i){
    if (!_draft) return;
    if (!confirm('Remover esta semana da escala?')) return;
    _draft.semanas.splice(i,1);
    renderAdmin();
  };
  window.manutSalvar = async function(){
    if (!_draft) return;
    try {
      await salvar(_draft);
      _draft = null;
      renderAdmin();
      if (typeof showToast === 'function') showToast('Área de Manutenção salva');
    } catch(e){
      console.error('[Manutenção] erro ao salvar:', e);
      alert('Erro ao salvar: ' + (e && e.message ? e.message : e));
    }
  };

  document.addEventListener('input', e => {
    if (e.target && e.target.closest && e.target.closest('#manut-body')) onInput(e);
  });

  window.manutRenderAdmin  = renderAdmin;
  window.manutLembreteLogin = lembreteLogin;
  // exposto para testes
  window._manut = { celulaDeHoje, celulaPertenceAoUsuario, defaultSchedule, norm };
})();
