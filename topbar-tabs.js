// ════════════════════════════════════════════════════════════════
// BARRA SUPERIOR — design moderno + todas as abas no topo (desktop)
//  • Remove o botão "☰ mais abas" e o menu lateral de abas extras:
//    todas as abas permitidas ao usuário ficam visíveis no topo.
//  • Ícones SVG uniformes (estilo traço fino) em cada aba.
//  • Layout adaptativo automático conforme a largura da tela:
//      inline → ícone ao lado do nome (quando tudo cabe folgado)
//      stack  → ícone em cima, nome compacto embaixo (monitores largos)
//      rot    → nomes inclinados a 45° com geometria exata (sem corte,
//               sem sobreposição com o slider/usuário, sem roubo de clique)
//  • Atualiza --topbar-h para manter a .status-bar sticky alinhada.
// Não recria os botões .tab: preserva id, onclick, permissões e .active.
// ════════════════════════════════════════════════════════════════
(function(){
  'use strict';

  var CANONICAL_ORDER = [
    'tab-dashboard', 'tab-consulta', 'tab-relatorios', 'tab-pecas',
    'tab-solicitacoes', 'tab-maquinas-a', 'tab-gaiola-lab', 'tab-perdidas',
    'tab-garantia', 'tab-scanner', 'tab-fluxolab', 'tab-bip-mobile',
    'tab-tempo-selb', 'tab-admin', 'tab-equip'
  ];

  // Ícones SVG uniformes (viewBox 0 0 24 24, traço 1.9)
  var SVG_PATHS = {
    'tab-dashboard':    '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    'tab-consulta':     '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.8-3.8"/>',
    'tab-relatorios':   '<path d="M4 19h16"/><path d="M7 16v-5"/><path d="M12 16V7"/><path d="M17 16v-8"/>',
    'tab-pecas':        '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.1-3.1a5.5 5.5 0 0 1-7.4 7.4l-6.6 6.6a2 2 0 0 1-2.8-2.8l6.6-6.6a5.5 5.5 0 0 1 7.4-7.4l-3.3 2.9z"/>',
    'tab-solicitacoes': '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5"/><path d="M12 12v9"/><path d="M12 12L4 7.5"/>',
    'tab-maquinas-a':   '<circle cx="12" cy="9" r="5.5"/><path d="M8.5 13.8L7 21l5-2.5L17 21l-1.5-7.2"/><path d="M10.2 10.6L12 6.8l1.8 3.8M10.8 9.6h2.4"/>',
    'tab-gaiola-lab':   '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.2l2.4 2.4 4.8-5.2"/>',
    'tab-perdidas':     '<path d="M10.3 3.9L2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.2"/><circle cx="12" cy="16.8" r=".7" fill="currentColor"/>',
    'tab-garantia':     '<path d="M12 3l7.5 3v6c0 4.8-3.2 8.2-7.5 9.5C7.7 20.2 4.5 16.8 4.5 12V6L12 3z"/><path d="M9 12.2l2 2 4.2-4.4"/>',
    'tab-scanner':      '<path d="M4 8V6a2 2 0 0 1 2-2h2"/><path d="M16 4h2a2 2 0 0 1 2 2v2"/><path d="M20 16v2a2 2 0 0 1-2 2h-2"/><path d="M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M5 12h14"/>',
    'tab-fluxolab':     '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8.2 7.2L10.8 15.8"/><path d="M15.8 7.2L13.2 15.8"/><path d="M8.5 6h7"/>',
    'tab-bip-mobile':   '<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 18h3"/><path d="M9.5 7.5h5M9.5 11h5"/>',
    'tab-tempo-selb':   '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.8 1.6"/><path d="M9.5 2.5h5"/><path d="M12 2.5V6"/>',
    'tab-admin':        '<path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/><circle cx="9" cy="7" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="11" cy="17" r="2" fill="currentColor"/>',
    'tab-equip':        '<path d="M6 9V4h12v5"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v6H6z"/>'
  };

  var EMOJI_PREFIX_RE = /^(?:[\u2300-\u23FF\u2600-\u27BF]|[\uD83C-\uDBFF][\uDC00-\uDFFF]|\uFE0F|\u200D)+\s*/;
  var ORDER = CANONICAL_ORDER.slice();
  var fitQueued = false;
  var moving = false;

  function $(id){ return document.getElementById(id); }

  function makeSvg(id){
    var paths = SVG_PATHS[id] || '<circle cx="12" cy="12" r="4"/>';
    return '<svg class="tab-svg" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
  }

  function decorate(btn){
    if (!btn || btn.dataset.tbDec === '1') return;
    // Encontra o primeiro nó de texto não vazio (preserva badges como #topbar-peca-notif-dot)
    var tn = null;
    for (var i = 0; i < btn.childNodes.length; i++){
      if (btn.childNodes[i].nodeType === 3 && btn.childNodes[i].nodeValue.trim()){
        tn = btn.childNodes[i];
        break;
      }
    }
    if (!tn) return;
    var label = tn.nodeValue.trim().replace(EMOJI_PREFIX_RE, '').trim() || tn.nodeValue.trim();

    var inner = document.createElement('span');
    inner.className = 'tab-in';
    var ic = document.createElement('span');
    ic.className = 'tab-ic';
    ic.innerHTML = makeSvg(btn.id);
    var lb = document.createElement('span');
    lb.className = 'tab-lb';
    lb.textContent = label;
    inner.appendChild(ic);
    inner.appendChild(lb);
    btn.replaceChild(inner, tn);
    btn.dataset.tbDec = '1';
  }

  function collectOrder(){
    var seen = {};
    ORDER.forEach(function(id){ seen[id] = true; });
    [ $('topbar-tabs'), $('sidebar-tabs-content') ].forEach(function(c){
      if (!c) return;
      Array.prototype.forEach.call(c.querySelectorAll('.tab'), function(b){
        if (b.id && !seen[b.id]){ ORDER.push(b.id); seen[b.id] = true; }
      });
    });
  }

  function decorateAll(){
    [ $('topbar-tabs'), $('sidebar-tabs-content') ].forEach(function(c){
      if (c) Array.prototype.forEach.call(c.querySelectorAll('.tab'), decorate);
    });
  }

  // Garante todas as abas no topo em ordem canônica (sem sidebar "mais abas")
  function moveAllToTopbar(){
    if (moving) return;
    var top = $('topbar-tabs');
    if (!top) return;
    collectOrder();
    var wanted = ORDER.map($).filter(Boolean);
    var cur = Array.prototype.slice.call(top.querySelectorAll(':scope > .tab'));
    var same = cur.length === wanted.length && cur.every(function(el, i){ return el === wanted[i]; });
    if (same) return;
    moving = true;
    try {
      wanted.forEach(function(el){ top.appendChild(el); });
    } finally {
      moving = false;
    }
  }

  function visibleTabs(tabs){
    return Array.prototype.filter.call(tabs.querySelectorAll(':scope > .tab'), function(b){
      return b.style.display !== 'none';
    });
  }

  function clearRotVars(tabs){
    tabs.removeAttribute('data-rot-dense');
    tabs.style.removeProperty('--rot-slot');
    tabs.style.removeProperty('--rot-h');
    tabs.style.removeProperty('--rot-pad-l');
    tabs.style.removeProperty('--rot-pad-r');
  }

  function syncTopbarHeight(){
    var tb = document.querySelector('#layer-app > .topbar');
    if (!tb) return;
    var h = Math.round(tb.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--topbar-h', h + 'px');
  }

  // Calcula quanto espaço horizontal existe entre o logo e a área da direita
  function availableBudget(tb){
    var cs = window.getComputedStyle(tb);
    var padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    var gap = parseFloat(cs.columnGap || cs.gap) || 14;
    var logo = tb.querySelector(':scope > .logo');
    var right = tb.querySelector(':scope > .topbar-right');
    var wLogo = logo ? logo.getBoundingClientRect().width : 0;
    var wRight = right ? right.getBoundingClientRect().width : 0;
    return Math.max(240, tb.clientWidth - padX - wLogo - wRight - gap * 2 - 12);
  }

  // Ajusta geometria trigonométrica exata do modo 45° para zero sobreposição e zero corte
  function layoutRot(tabs, vis, avail){
    var SQRT2_2 = 0.70710678;
    tabs.setAttribute('data-mode', 'rot');
    tabs.removeAttribute('data-rot-dense');
    clearRotVars(tabs);

    function measure(dense){
      if (dense) tabs.setAttribute('data-rot-dense', '1');
      else tabs.removeAttribute('data-rot-dense');
      var lens = [], maxLen = 0, pillH = 24;
      for (var i = 0; i < vis.length; i++){
        var inn = vis[i].querySelector('.tab-in');
        var w = inn ? inn.offsetWidth : 90;
        var h = inn ? inn.offsetHeight : 24;
        lens.push(w);
        if (w > maxLen) maxLen = w;
        if (h > pillH) pillH = h;
      }
      return { lens: lens, maxLen: maxLen, pillH: pillH };
    }

    var n = vis.length;
    var m = measure(false);
    var padL = Math.ceil(SQRT2_2 * m.pillH) + 8;

    // Calcula passo ideal (slot) para caber no budget com folga para o overhang da(s) última(s) aba(s)
    function computeFit(meta, pL){
      var estLast = Math.ceil(SQRT2_2 * (meta.lens[n - 1] || meta.maxLen)) + 12;
      var slot = n > 1 ? Math.floor((avail - pL - estLast) / (n - 1)) : 52;
      slot = Math.max(28, Math.min(54, slot));
      // Verifica se alguma penúltima aba mais longa projeta além da última
      var rightOver = 0;
      for (var i = 0; i < n; i++){
        var proj = Math.ceil(SQRT2_2 * meta.lens[i]) - (n - 1 - i) * slot;
        if (proj > rightOver) rightOver = proj;
      }
      var padR = Math.max(16, rightOver - slot + 16);
      var totalW = pL + n * slot + padR;
      if (totalW > avail && n > 1){
        slot = Math.max(26, Math.floor((avail - pL - rightOver - 12) / (n - 1)));
        rightOver = 0;
        for (var j = 0; j < n; j++){
          var p2 = Math.ceil(SQRT2_2 * meta.lens[j]) - (n - 1 - j) * slot;
          if (p2 > rightOver) rightOver = p2;
        }
        padR = Math.max(14, rightOver - slot + 12);
      }
      var rotH = Math.ceil(SQRT2_2 * (meta.maxLen + meta.pillH)) + 6;
      return { slot: slot, padL: pL, padR: padR, rotH: rotH };
    }

    var geom = computeFit(m, padL);
    // Se ficou apertado, ativa pílulas mais esguias para manter folga perpendicular entre abas vizinhas
    if (geom.slot * SQRT2_2 < m.pillH + 2){
      m = measure(true);
      padL = Math.ceil(SQRT2_2 * m.pillH) + 6;
      geom = computeFit(m, padL);
    }

    tabs.style.setProperty('--rot-slot', geom.slot + 'px');
    tabs.style.setProperty('--rot-h', geom.rotH + 'px');
    tabs.style.setProperty('--rot-pad-l', geom.padL + 'px');
    tabs.style.setProperty('--rot-pad-r', geom.padR + 'px');
  }

  // Escolhe automaticamente o melhor modo: inline → stack → rot (45°)
  function fit(){
    fitQueued = false;
    var tabs = $('topbar-tabs');
    var tb = document.querySelector('#layer-app > .topbar');
    if (!tabs || !tb) return;
    if (!window.matchMedia('(min-width: 769px)').matches){
      tabs.removeAttribute('data-mode');
      clearRotVars(tabs);
      document.documentElement.style.removeProperty('--topbar-h');
      return;
    }
    if (tabs.style.display === 'none'){
      syncTopbarHeight();
      return;
    }
    var vis = visibleTabs(tabs);
    if (!vis.length){
      syncTopbarHeight();
      return;
    }

    var avail = availableBudget(tb);
    clearRotVars(tabs);

    // 1) Tenta modo inline (ícone + nome lado a lado)
    tabs.setAttribute('data-mode', 'inline');
    if (tabs.scrollWidth <= avail){
      syncTopbarHeight();
      return;
    }

    // 2) Tenta modo stack (ícone em cima + nome compacto embaixo)
    tabs.setAttribute('data-mode', 'stack');
    if (tabs.scrollWidth <= avail){
      syncTopbarHeight();
      return;
    }

    // 3) Não coube horizontalmente → modo 45° com geometria exata
    layoutRot(tabs, vis, avail);
    syncTopbarHeight();
  }

  function queueFit(){
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(fit);
  }

  function rescueAndFit(){
    moveAllToTopbar();
    decorateAll();
    queueFit();
  }

  function boot(){
    var top = $('topbar-tabs');
    if (!top) return;

    rescueAndFit();

    // Se reorganizeTabs() do app.js tentar jogar abas para a sidebar, traz de volta na hora
    var orig = window.reorganizeTabs;
    if (typeof orig === 'function'){
      window.reorganizeTabs = function(){
        var r = orig.apply(this, arguments);
        try { rescueAndFit(); } catch(e){ console.warn('[Topbar]', e); }
        return r;
      };
    }
    // Se loginAs() rodar, recalcula o encaixe (as permissões acabam de atualizar)
    var origLogin = window.loginAs;
    if (typeof origLogin === 'function'){
      window.loginAs = function(){
        var r = origLogin.apply(this, arguments);
        setTimeout(rescueAndFit, 30);
        return r;
      };
    }

    if (typeof MutationObserver !== 'undefined'){
      new MutationObserver(queueFit).observe(top, { childList:true, subtree:true, attributes:true, attributeFilter:['style'] });
      var side = $('sidebar-tabs-content');
      if (side){
        new MutationObserver(function(){
          if (side.querySelector('.tab')) rescueAndFit();
        }).observe(side, { childList:true });
      }
    }
    if (typeof ResizeObserver !== 'undefined'){
      var tb = document.querySelector('#layer-app > .topbar');
      if (tb) new ResizeObserver(queueFit).observe(tb);
    }
    window.addEventListener('resize', queueFit);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(queueFit);
    // Garante um recálculo inicial síncrono após o primeiro frame
    fit();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.topbarTabsFit = queueFit;
})();
