// ════════════════════════════════════════════════════════════════
// ADMIN — BADGES NO TOPO
// Todas as seções da aba Admin começam recolhidas (ocultas). No topo da
// tela há um badge por seção: clique para abrir, clique de novo para fechar.
// Só mexe na apresentação — ids, eventos e renders das seções não mudam.
// ════════════════════════════════════════════════════════════════
(function(){
  'use strict';

  // id da seção → [ícone, rótulo do badge]
  var MAP = {
    'admin-backup-90d-panel':    ['💾', 'Backup 90 dias'],
    'admin-team-health-panel':   ['👥', 'Saúde da equipe'],
    'admin-sb-usage-panel':      ['📡', 'Uso Supabase'],
    'admin-sched-override-card': ['🕐', 'Expediente'],
    'admin-pecas-notif-panel':   ['🔔', 'Solicitações de peças'],
    'admin-manut-panel':         ['🔧', 'Área de Manutenção'],
    'admin-config-pecas-panel':  ['🔩', 'Peças disponíveis'],
    'admin-perms-panel':         ['🔐', 'Permissões de abas'],
    'admin-rel-perms-panel':     ['📊', 'Sub-abas de Relatórios'],
    'admin-users-section':       ['👤', 'Gerenciar usuários'],
    'pv-admin-panel':            ['🧩', 'Pendências Mistas'],
    'pvc-admin-panel':           ['⚙️', 'Pendências Complexas']
  };
  var BAR_ID = 'adm-badges-bar';
  var open = {};   // id → true (em memória: ao recarregar a página tudo volta recolhido)
  var host = null;

  function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function injectCss(){
    if (document.getElementById('adm-bdg-css')) return;
    var st = document.createElement('style');
    st.id = 'adm-bdg-css';
    st.textContent =
      '#adm-acc-toolbar{display:none !important}' +
      '.adm-bdg-closed{display:none !important}' +
      '#' + BAR_ID + '{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 16px;padding:10px 12px;' +
        'background:var(--bg2);border:1px solid var(--border2);border-radius:14px}' +
      '#' + BAR_ID + ' .adm-bdg{display:inline-flex;align-items:center;gap:6px;font-family:var(--font);font-size:12px;font-weight:600;' +
        'padding:7px 14px;border-radius:999px;cursor:pointer;background:var(--bg3,#1b2130);border:1px solid var(--border2);' +
        'color:var(--muted);transition:background .15s,color .15s,border-color .15s}' +
      '#' + BAR_ID + ' .adm-bdg:hover{color:var(--text)}' +
      '#' + BAR_ID + ' .adm-bdg.on{background:rgba(61,214,140,.15);border-color:var(--accent2);color:var(--accent2);font-weight:700}' +
      '#' + BAR_ID + ' .adm-bdg.alert{border-color:rgba(245,166,35,.6);color:var(--warn,#f5a623)}' +
      '#' + BAR_ID + ' .adm-bdg .adm-bdg-n{background:var(--warn,#f5a623);color:#000;border-radius:999px;font-size:10px;font-weight:800;padding:1px 7px}' +
      '#' + BAR_ID + ' .adm-bdg.clear{margin-left:auto;background:none}';
    document.head.appendChild(st);
  }

  function sections(){
    return Array.prototype.filter.call(host.children, function(el){
      if (!el.id || el.id === BAR_ID || el.id === 'adm-acc-toolbar') return false;
      return !!MAP[el.id] || /-(panel|section)$/.test(el.id);
    });
  }

  function pecasCount(){
    var b = document.getElementById('admin-pecas-badge');
    var n = b ? parseInt(b.textContent, 10) : 0;
    return isNaN(n) ? 0 : n;
  }

  function applyOne(el){
    var isOpen = !!open[el.id];
    el.classList.toggle('adm-bdg-closed', !isOpen);
    if (isOpen && el.classList.contains('adm-collapsed')){
      // abrir pelo badge = mostrar a seção inteira (desfaz o recolhimento interno do acordeão)
      el.classList.remove('adm-collapsed');
      var h = el.querySelector(':scope > .adm-acc-hdr');
      if (h) h.setAttribute('aria-expanded', 'true');
    }
  }

  function sync(){
    if (!host) return;
    injectCss();
    var bar = document.getElementById(BAR_ID);
    if (!bar){
      bar = document.createElement('div');
      bar.id = BAR_ID;
      bar.addEventListener('click', onBarClick);
      host.insertBefore(bar, host.firstChild);
    } else if (host.firstChild !== bar){
      host.insertBefore(bar, host.firstChild);
    }

    var list = sections();
    var html = '';
    var anyOpen = false;
    list.forEach(function(el){
      applyOne(el);
      var meta = MAP[el.id] || ['📁', el.id.replace(/-(panel|section)$/, '').replace(/-/g, ' ')];
      var on = !!open[el.id];
      if (on) anyOpen = true;
      var extra = '', cls = 'adm-bdg' + (on ? ' on' : '');
      if (el.id === 'admin-pecas-notif-panel'){
        var n = pecasCount();
        if (n <= 0 && !on) return;               // sem solicitações pendentes: nem mostra o badge
        if (n > 0){ extra = '<span class="adm-bdg-n">' + n + '</span>'; if (!on) cls += ' alert'; }
      }
      html += '<button type="button" class="' + cls + '" data-id="' + esc(el.id) + '" aria-pressed="' + on + '">'
            + '<span>' + meta[0] + '</span><span>' + esc(meta[1]) + '</span>' + extra + '</button>';
    });
    if (anyOpen) html += '<button type="button" class="adm-bdg clear" data-clear="1">✕ Fechar tudo</button>';
    bar.innerHTML = html;
  }

  function onBarClick(e){
    var b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.clear){
      open = {};
      sync();
      return;
    }
    var id = b.dataset.id;
    if (!id) return;
    var opening = !open[id];
    if (opening) open[id] = true; else delete open[id];
    sync();
    if (opening){
      var el = document.getElementById(id);
      if (el && el.scrollIntoView) el.scrollIntoView({ behavior:'smooth', block:'nearest' });
    }
  }

  function boot(){
    var tries = 0;
    var t = setInterval(function(){
      host = document.getElementById('view-admin');
      if (host || ++tries > 80){
        clearInterval(t);
        if (!host) return;
        sync();
        // seções injetadas depois (usuários agrupados, pendências mistas/complexas) entram sozinhas
        if (typeof MutationObserver !== 'undefined'){
          new MutationObserver(function(){ sync(); }).observe(host, { childList: true });
          var pb = document.getElementById('admin-pecas-badge');
          if (pb) new MutationObserver(function(){ sync(); }).observe(pb, { childList: true, characterData: true, subtree: true });
        }
      }
    }, 250);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  window.admBadgesSync = sync;
})();
