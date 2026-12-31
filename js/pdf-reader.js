/* NUIT CALME — lecteur PDF (pdf.js) :
   simple/double page, zoom ajusté (page/largeur/hauteur) et pan (n°6),
   sommaire, recherche, reprise, capture,
   couche texte (sélection + copie, n°4). */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

NC.openPdf = async function (rec, opts) {
  const stage = NC.$('#pdf-stage');
  const task = pdfjsLib.getDocument({ data: rec.data.slice(0), isEvalSupported: false });
  const doc = await task.promise.catch(async (error) => {
    await task.destroy().catch(() => {});
    throw error;
  });
  /* Surlignages (n°5) : cache des annotations du livre, chargé une
     fois par ouverture — même magasin « annotations » que l'EPUB. */
  let annCache = await NC.db.annotationsFor(rec.id).catch(() => []);
  let destroyed = false;

  const ctl = {
    type: 'pdf',
    rec,
    doc,
    /* Serré au nombre de pages réel (V2.26) : une progression parasite
       (fiche ancienne, restauration partielle) au-delà de la dernière
       page rendait le livre inouvrable — render() ne dessinait rien et
       l'ouverture échouait, à chaque essai, sans jamais se réparer. */
    page: Math.max(1, Math.min(doc.numPages, opts.lastPage || 1)),
    zoom: Number.isFinite(opts.zoom) && opts.zoom > 0 ? Math.max(.6, Math.min(2.2, opts.zoom)) : 1,
    /* Ajustement (n°6) : « page » (tout visible, comportement historique),
       « largeur » ou « hauteur » — la page peut alors dépasser le cadre
       et se déplace à la main (pan). Le zoom reste un multiplicateur du
       base du mode courant : 100 % = ajusté. */
    fit: (opts.fit === 'width' || opts.fit === 'height' || opts.fit === 'page') ? opts.fit : 'page',
    spread: opts.spread, // 'always' | 'none'
    theme: NC.BOOK_THEMES[opts.theme] ? opts.theme : 'paper',
    outline: [],
    _tasks: [],
    _onRelocated: null,
    _pendingSel: null, // { text } — passage sélectionné dans la couche texte
  };

  const isDouble = () => ctl.spread === 'always';
  const pageStep = () => (isDouble() ? 2 : 1);
  const writeProgress = NC.progressWriter(rec.id, opts.epoch);

  /* ── Couche texte (n°4) ──
     Un calque de spans transparents est superposé à chaque canvas : la
     sélection et la copie deviennent possibles, et ce calque servira
     d'ancrage au futur surlignage PDF (n°5). Il est reconstruit à chaque
     rendu (zoom, double page, navigation) — exactement à l'échelle du
     canvas, donc toujours aligné. Le contenu texte de chaque page est
     mis en cache : les re-rendus (zoom, redimensionnement) ne
     redemanderont rien au worker. */
  const textCache = new Map(); // page → getTextContent() de la page
  ctl._tlTasks = [];           // tâches de couche texte en vol (annulables)

  async function buildTextLayer(page, pnum, layer, scale, gen) {
    let tc = textCache.get(pnum);
    if (!tc) {
      tc = await page.getTextContent();
      if (gen !== renderGen) return; // rendu obsolète entre-temps
      if (textCache.size >= 24) textCache.delete(textCache.keys().next().value);
      textCache.set(pnum, tc);
    }
    /* pdf.js 3.11 dimensionne le calque via --scale-factor (calc sur les
       dimensions papier de la page) : la valeur DOIT précéder le rendu. */
    layer.style.setProperty('--scale-factor', String(scale));
    const tlTask = pdfjsLib.renderTextLayer({
      textContentSource: tc,
      container: layer,
      /* Échelle CSS, SANS devicePixelRatio : le calque vit dans les
         mêmes pixels que le style du canvas (le canvas lui-même est
         rendu plus fin pour la netteté écran). */
      viewport: page.getViewport({ scale }),
    });
    ctl._tlTasks.push(tlTask);
    try { await tlTask.promise; } catch (e) { /* annulé */ }
    if (gen !== renderGen) return;
    /* Marqueur de fin (comme le viewer officiel) : placé SOUS la dernière
       ligne, il permet à une sélection qui démarre dans le texte de
       s'étendre jusqu'au bas de la page (fin de page incluse). */
    const eoc = document.createElement('div');
    eoc.className = 'endOfContent';
    layer.appendChild(eoc);
  }

  /* ── Rendu ──
     Jeton de génération : deux rendus rapprochés (zoom, redimensionnement,
     navigation) ne doivent jamais se mélanger. Un rendu devenu obsolète
     s'arrête net et ne touche NI l'affichage, NI la progression sauvegardée. */
  let renderGen = 0;
  /* Position de lecture (fractions du défilement) à restaurer après le
     re-rendu : zoomer ne doit ni sauter au début, ni sauter à la fin. */
  let scrollKeep = null, lastLayout = '';
  const clamp01 = n => Math.max(0, Math.min(1, n));
  function scrollAnchor(newPage = false) {
    const sw = stage.scrollWidth - stage.clientWidth;
    const sh = stage.scrollHeight - stage.clientHeight;
    return {
      x: sw > 0 ? clamp01(stage.scrollLeft / sw) : .5,
      y: newPage ? 0 : (sh > 0 ? clamp01(stage.scrollTop / sh) : .5),
    };
  }
  function keepScroll(newPage = false) {
    const saved = scrollKeep || scrollAnchor();
    scrollKeep = { x: saved.x, y: newPage ? 0 : saved.y };
  }
  const layoutKey = () => [stage.offsetWidth, stage.offsetHeight, document.body.dataset.readerLook].join(':');
  function pageBounds(page) {
    if (page) return stage.querySelector('.nc-pdf-page[data-page="' + page + '"]')?.getBoundingClientRect();
    const rects = [...stage.querySelectorAll('.nc-pdf-page')].map(el => el.getBoundingClientRect()).filter(r=>r.width>0&&r.height>0);
    if(!rects.length)return null;
    const left=Math.min(...rects.map(r=>r.left)),top=Math.min(...rects.map(r=>r.top));
    return {left,top,width:Math.max(...rects.map(r=>r.right))-left,height:Math.max(...rects.map(r=>r.bottom))-top};
  }
  function keepZoomAnchor(point) {
    // Buttons zoom around the visible centre; a wheel/pinch zoom anchors
    // the same document point under the cursor or the fingers.
    if(scrollKeep)return;
    keepScroll();
    const vp = stage.getBoundingClientRect();

    const x=Number.isFinite(point?.x)?point.x:vp.left+stage.clientWidth/2;
    const y=Number.isFinite(point?.y)?point.y:vp.top+stage.clientHeight/2;
    // Le seul espace fixe du spread est la gouttière. Un point sur une
    // feuille doit rester lié à celle-ci lorsque le zoom change.
    const leaf = [...stage.querySelectorAll('.nc-pdf-page')].find(el => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    });
    const page = leaf?.dataset.page;
    const bounds = leaf?.getBoundingClientRect() ?? pageBounds();
    if (!bounds?.width || !bounds.height) return;
    scrollKeep.anchor={page,fx:clamp01((x-bounds.left)/bounds.width),fy:clamp01((y-bounds.top)/bounds.height),
      tx:(Number.isFinite(point?.targetX)?point.targetX:x)-vp.left,
      ty:(Number.isFinite(point?.targetY)?point.targetY:y)-vp.top};
  }
  function fitScale(viewports, lanes, volume) {
    const laneStyle = getComputedStyle(lanes), volumeStyle = getComputedStyle(volume);
    const px = v => parseFloat(v) || 0;
    const paddingX = px(laneStyle.paddingLeft) + px(laneStyle.paddingRight);
    const paddingY = px(laneStyle.paddingTop) + px(laneStyle.paddingBottom);
    const gap = volumeStyle.display === 'contents' ? px(laneStyle.columnGap) : px(volumeStyle.columnGap);
    // Offset size excludes no scrollbar: a return to the contain fit must
    // not inherit the previous zoom's scrollbar reservation.
    const stageStyle = getComputedStyle(stage);
    const availW = Math.max(1, stage.offsetWidth - px(stageStyle.borderLeftWidth) - px(stageStyle.borderRightWidth) - paddingX - gap * (viewports.length - 1) - 2);
    const availH = Math.max(1, stage.offsetHeight - px(stageStyle.borderTopWidth) - px(stageStyle.borderBottomWidth) - paddingY - 2);
    const totalW = viewports.reduce((sum, vp) => sum + vp.width, 0);
    const maxH = Math.max(...viewports.map(vp => vp.height));
    const fitW = availW / totalW, fitH = availH / maxH;
    return (ctl.fit === 'width' ? fitW : ctl.fit === 'height' ? fitH : Math.min(fitW, fitH)) * ctl.zoom;
  }

  async function render(layoutOnly = false) {
    const gen = ++renderGen;
    ctl._tasks.forEach((t) => { try { t.cancel(); } catch (e) {} });
    ctl._tasks = [];
    ctl._tlTasks.forEach((t) => { try { t.cancel(); } catch (e) {} });
    ctl._tlTasks = [];
    stage.innerHTML = ''; // efface aussi les couches texte de la génération précédente
    /* Les pages vivent dans une enveloppe à la taille de leur contenu,
       centrée par marges auto : quand elle dépasse le cadre, le stage
       défile (pan n°6) SANS couper le début des pages — le piège
       classique du centrage flex dans un conteneur défilant. */
    const lanes = document.createElement('div');
    lanes.className = 'nc-pdf-pages';
    stage.appendChild(lanes);

    lastLayout = layoutKey();
    const pages = isDouble()
      ? [ctl.page, ctl.page + 1].filter((p) => p >= 1 && p <= doc.numPages)
      : [ctl.page];
    /* Filet (V2.26) : jamais un rendu sans page — on repart de la 1re
       plutôt que de laisser getPage(undefined) faire échouer le livre. */
    if (!pages.length) { ctl.page = 1; pages.push(1); }

    // Material cover follows the actual page block, never the outer viewport.
    // Classic mode uses display:contents, preserving the original layout.
    const volume = document.createElement('div');
    volume.className = 'nc-pdf-volume';
    volume.dataset.leaves = String(pages.length);
    const thickness = Math.min(20, 7 + Math.log2(Math.max(1, doc.numPages)) * 1.5);
    const fraction = Math.min(1, Math.max(0, (pages[0] - 1) / Math.max(1, doc.numPages - 1)));
    volume.style.setProperty('--nc-stack-left', (5 + thickness * fraction * .65).toFixed(1) + 'px');
    volume.style.setProperty('--nc-stack-right', (5 + thickness * (1 - fraction) * .65).toFixed(1) + 'px');
    lanes.appendChild(volume);

    const pdfPages = await Promise.all(pages.map(n => doc.getPage(n)));
    if (gen !== renderGen) return;
    const scale = fitScale(pdfPages.map(page => page.getViewport({scale:1})), lanes, volume);
    for (const [i, page] of pdfPages.entries()) {
      const pnum = pages[i];
      if (gen !== renderGen) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const vp = page.getViewport({ scale: scale * dpr });
      const vpCss = page.getViewport({ scale }); // dimensions PROPRES à chaque page
      /* Chaque page vit dans un enveloppeur positionné : le canvas ET la
         couche texte partagent exactement le même rectangle — les thèmes
         (filtres nuit/sépia) s'appliquent à l'enveloppeur entier, donc
         la sélection reste cohérente avec la page affichée. */
      const wrap = document.createElement('div');
      wrap.className = 'nc-pdf-page';
      wrap.dataset.page = pnum; // repère utilisé par le surlignage (n°5) et la capture
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      canvas.style.width = Math.floor(vpCss.width) + 'px';
      canvas.style.height = Math.floor(vpCss.height) + 'px';
      canvas.setAttribute('data-page', pnum);
      wrap.appendChild(canvas);
      const layer = document.createElement('div');
      layer.className = 'nc-text-layer';
      layer.dataset.page = pnum;
      wrap.appendChild(layer);
      volume.appendChild(wrap);
      const task = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
      ctl._tasks.push(task);
      /* Le texte s'obtient en parallèle du dessin : la couche est prête
         dès que la page l'est, sans temps d'attente perceptible. */
      const tlPromise = buildTextLayer(page, pnum, layer, scale, gen);
      try { await task.promise; } catch (e) { /* annulé */ }
      if (gen !== renderGen) return;
      await tlPromise;
      if (gen !== renderGen) return;
      /* Surlignages (n°5) : voile posé dès que la page est prête. */
      drawAnnotationsFor(pnum, wrap);
    }

    /* Pan (n°6) : l'enveloppe peut dépasser le cadre — on met à jour
       l'état « déplaçable » (curseur main) et on restaure la position de
       lecture gardée par keepScroll() avant un re-rendu de zoom. */
    const k = scrollKeep || {x:.5, y:0};
    scrollKeep = null;
    const sw = Math.max(0, stage.scrollWidth - stage.clientWidth);
    const sh = Math.max(0, stage.scrollHeight - stage.clientHeight);
    const vp = stage.getBoundingClientRect();
    const bounds = k.anchor && (pageBounds(k.anchor.page) ?? pageBounds());
    if(k.anchor&&bounds){
      const {fx,fy,tx,ty}=k.anchor;
      stage.scrollLeft=Math.round(Math.max(0,Math.min(sw,stage.scrollLeft+bounds.left+fx*bounds.width-vp.left-tx)));
      stage.scrollTop=Math.round(Math.max(0,Math.min(sh,stage.scrollTop+bounds.top+fy*bounds.height-vp.top-ty)));
    }else{
      stage.scrollLeft = Math.round(k.x * sw);
      stage.scrollTop = Math.round(k.y * sh);
    }
    stage.classList.toggle('pannable',
      stage.scrollWidth > stage.clientWidth + 1 || stage.scrollHeight > stage.clientHeight + 1);

    const end = pages[pages.length - 1];
    /* Progression légère (magasin « progress », comme pour l'EPUB) :
       réécrire le livre ENTIER à chaque tourne-page coûtait jusqu'à ~0,6 s
       sur un gros PDF (fichier de 80 Mo mesuré) et martelait le stockage
       du navigateur. Désormais : quelques octets par page. */
    ctl.saveProgress();
    if (ctl._onRelocated) ctl._onRelocated({ page: ctl.page, end, numPages: doc.numPages }, layoutOnly, !layoutOnly);
  }

  ctl.redisplay = () => render(true);

  /* Tourne-page au bord de la page, comme pour l'EPUB.
     Les canvas sont dans le DOM parent : les clics remontent normalement.
     On stoppe la propagation, sinon #book-frame (parent) tournerait
     AUSSI la page → double saut.
     Les zones se calculent sur l'aire RÉELLE du papier (union des canvas),
     pas sur toute la largeur du cadre : les marges sombres autour des
     pages tournent aussi la page, comme le bord d'un vrai livre.
     Le handler est remplacé à chaque ouverture : jamais d'accumulation
     de listeners référençant d'anciens contrôleurs détruits. */
  if (stage.__ncEdgeHandler) stage.removeEventListener('click', stage.__ncEdgeHandler);
  stage.__ncEdgeHandler = (ev) => {
    ev.stopPropagation();
    /* Un glissement de pan qui finit par un relâchement n'est PAS un
       tourne-page (le drapeau est posé par endPan, consommé ici). */
    if (stage.__ncPanned) { stage.__ncPanned = false; return; }
    if (ev.defaultPrevented || ev.button !== 0) return;
    if (ev.target.closest && ev.target.closest('button, a, input, select, textarea')) return;
    /* Un clic dans le TEXTE ne tourne plus la page : on y sélectionne,
       on y place le curseur, on y double-clique un mot. Le tourne-page
       reste aux bords sombres, aux flèches latérales et au clavier. */
    if (document.getSelection()?.isCollapsed && ctl.annotationAtPoint(ev.clientX, ev.clientY)) return;
    if (ev.target.closest && ev.target.closest('.nc-text-layer')) return;
    const boxes = Array.from(stage.querySelectorAll('canvas'))
      .map((c) => c.getBoundingClientRect())
      .filter((b) => b.width > 0 && b.height > 0);
    let left, right;
    if (boxes.length) {
      left = Math.min(...boxes.map((b) => b.left));
      right = Math.max(...boxes.map((b) => b.right));
    } else {
      const r = stage.getBoundingClientRect();
      left = r.left; right = r.right;
    }
    const edge = Math.max(70, (right - left) * 0.12);
    if (ev.clientX < left + edge) NC.reader.goPrev();
    else if (ev.clientX > right - edge) NC.reader.goNext();
  };
  stage.addEventListener('click', stage.__ncEdgeHandler);

  /* ── Pan et zoom molette (n°6) ─────────────────────────────────────
     Quand la page dépasse le cadre (ajustement largeur/hauteur, ou
     zoom avant), la souris la fait glisser — comme une feuille sous la
     main. La sélection de texte reste prioritaire : un appui qui commence
     dans la couche texte ne panne pas. Le tactile, lui, défile
     nativement (overflow:auto) — le pan souris ne s'en mêle pas.
     Handlers remplacés à chaque ouverture (jamais d'accumulation). */
  if (stage.__ncNavHandlers) {
    stage.removeEventListener('pointerdown', stage.__ncNavHandlers.down);
    stage.removeEventListener('pointermove', stage.__ncNavHandlers.move);
    stage.removeEventListener('pointerup', stage.__ncNavHandlers.up);
    stage.removeEventListener('pointercancel', stage.__ncNavHandlers.cancel);
    stage.removeEventListener('wheel', stage.__ncNavHandlers.wheel);
  }
  let pan = null;          // glissement en cours
  let wheelZoom = null;    // zoom cible accumulé pendant un geste molette
  let wheelTimer = null;
  const navHandlers = {
    down: (ev) => {
      stage.__ncPanned = false; // chaque geste repart d'un clic net
      if (ev.button !== 0 || ev.pointerType !== 'mouse') return;
      if (!stage.classList.contains('pannable')) return;
      /* Seul le TEXTE (les spans) garde la priorité de la sélection :
         le calque lui-même et les zones vides entre les lignes panent. */
      if (ev.target.closest && ev.target.closest('.nc-text-layer span')) return;
      pan = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, sl: stage.scrollLeft, st: stage.scrollTop, moved: false };
    },
    move: (ev) => {
      if (!pan || ev.pointerId !== pan.id) return;
      const dx = ev.clientX - pan.x;
      const dy = ev.clientY - pan.y;
      if (!pan.moved && Math.hypot(dx, dy) > 4) {
        pan.moved = true;
        stage.classList.add('panning');
        try { stage.setPointerCapture(pan.id); } catch (e) {}
      }
      if (pan.moved) {
        stage.scrollLeft = pan.sl - dx;
        stage.scrollTop = pan.st - dy;
      }
    },
    up: (ev) => {
      if (!pan || ev.pointerId !== pan.id) return;
      if (pan.moved) {
        stage.__ncPanned = true; // le clic qui suit sera ignoré
        /* Un pan ne doit jamais laisser traîner une sélection amorcée
           au passage sur du texte — on la retire net. */
        try {
          const s = document.getSelection();
          if (s && !s.isCollapsed) s.removeAllRanges();
        } catch (e) {}
      }
      pan = null;
      stage.classList.remove('panning');
    },
    cancel: () => { pan = null; stage.classList.remove('panning'); },
    /* Ctrl+molette : zoom progressif, recentré sur la position gardée.
       La molette SANS Ctrl reste le défilement naturel d'une page haute. */
    wheel: (ev) => {
      if (!ev.ctrlKey || !ev.deltaY) return;
      ev.preventDefault(); // sinon c'est le zoom du navigateur
      const step = ev.deltaY < 0 ? 0.08 : -0.08;
      wheelZoom = Math.max(0.6, Math.min(2.2, (wheelZoom === null ? ctl.zoom : wheelZoom) + step));
      const point={x:ev.clientX,y:ev.clientY};
      if (wheelTimer) clearTimeout(wheelTimer);
      wheelTimer = setTimeout(async () => {
        const target = wheelZoom;
        wheelZoom = null;
        wheelTimer = null;
        if (target === null || Math.abs(target - ctl.zoom) < 0.01) return;
        try { await ctl.setZoom(target,point); } catch (e) { console.error(e); }
      }, 140);
    },
  };
  stage.__ncNavHandlers = navHandlers;
  stage.addEventListener('pointerdown', navHandlers.down);
  stage.addEventListener('pointermove', navHandlers.move);
  stage.addEventListener('pointerup', navHandlers.up);
  stage.addEventListener('pointercancel', navHandlers.cancel);
  stage.addEventListener('wheel', navHandlers.wheel, { passive: false });

  /* ── Sélection et copie (n°4) ──────────────────────────────────────
     Les spans de la couche texte sont des éléments ABSOLUMENT positionnés :
     copier tel quel donnerait un ordre et des espaces aléatoires. On
     reconstruit donc le texte à partir des spans sélectionnés, dans l'ordre
     du DOM (= ordre de lecture pdf.js), en recollant les lignes selon la
     géométrie : même ligne → espace si l'écart entre deux morceaux dépasse
     la largeur d'une espace ; ligne suivante → retour à la ligne.
     Ce même reconstructeur alimente le menu contextuel (bouton Copier de
     #sel-popup) ET l'événement copy (Ctrl+C, menu du navigateur). */
  function selectionInLayer() {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el || !el.closest || !el.closest('.nc-text-layer')) return null;
    return sel;
  }

  // The PDF DOM order is not always its visual reading order. Restrict
  // to actual text nodes, then to the lines between endpoints on each
  // sheet. A footer emitted in the middle of the PDF stream is NOT a
  // selected body line simply because it occurs between DOM offsets.
  function boundaryInk(container, offset, isEnd) {
    if (container?.nodeType === Node.ELEMENT_NODE && container.closest('.nc-text-layer')) {
      // A Range can start before an inline element or end after it.
      // Resolve the adjacent selected glyph without widening the range.
      const children = container.childNodes;
      const step = isEnd ? -1 : 1;
      for (let i = offset - (isEnd ? 1 : 0); i >= 0 && i < children.length; i += step) {
        const child = children[i];
        const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
        let text = child.nodeType === Node.TEXT_NODE ? child : walker.nextNode();
        let ink = null;
        while (text) {
          if (text.nodeValue?.trim() && text.parentElement?.closest('span') &&
              !text.parentElement.closest('.endOfContent')) {
            const rect = boundaryInk(text, isEnd ? text.length : 0, isEnd);
            if (rect) {
              if (!isEnd) return rect;
              ink = rect;
            }
          }
          text = walker.nextNode();
        }
        if (ink) return ink;
      }
    }
    if (!container || container.nodeType !== Node.TEXT_NODE || !container.length) return null;
    const wrap = container.parentElement?.closest('.nc-pdf-page');
    if (!wrap) return null;
    const i = Math.max(0, Math.min(container.length - 1, offset - (isEnd ? 1 : 0)));
    const sample = document.createRange();
    sample.setStart(container, i); sample.setEnd(container, i + 1);
    const rect = Array.from(sample.getClientRects()).find(r => r.height > 0 && r.width > 0);
    return rect && { wrap, rect, span: container.parentElement.getBoundingClientRect() };
  }

  function collectParts(range) {
    const parts = [];
    const start = boundaryInk(range.startContainer, range.startOffset, false);
    const end = boundaryInk(range.endContainer, range.endOffset, true);
    for (const layer of stage.querySelectorAll('.nc-text-layer')) {
      const wrap = layer.closest('.nc-pdf-page');
      const box = wrap.getBoundingClientRect();
      let low = -Infinity, high = Infinity;
      if (start && end && start.wrap === wrap && end.wrap === wrap) {
        const a = start.rect, b = end.rect;
        // A reversed vertical order in different columns is not a
        // single-column range. Preserve native selection in that case.
        const sameColumn = Math.min(start.span.right, end.span.right) > Math.max(start.span.left, end.span.left);
        if (b.top >= a.top - a.height / 2 || sameColumn) {
          low = Math.min(a.top, b.top);
          high = Math.max(a.bottom, b.bottom);
        }
      } else {
        if (start?.wrap === wrap) low = start.rect.top;
        if (end?.wrap === wrap) high = end.rect.bottom;
      }
      const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const el = node.parentElement;
        if (!el?.closest('span') || el.closest('.endOfContent') || !node.nodeValue?.trim()) continue;
        if (!range.intersectsNode(node)) continue;
        let s = range.startContainer === node ? range.startOffset : 0;
        let e = range.endContainer === node ? range.endOffset : node.length;
        // When an endpoint is an element boundary, comparePoint excludes
        // nodes touching but lying completely beyond the real selection.
        if (range.comparePoint(node, e) < 0 || range.comparePoint(node, s) > 0) continue;
        while (s < e && /\s/u.test(node.nodeValue[s])) s++;
        while (e > s && /\s/u.test(node.nodeValue[e - 1])) e--;
        if (e <= s) continue;
        const rr = document.createRange();
        rr.setStart(node, s); rr.setEnd(node, e);
        const rects = Array.from(rr.getClientRects()).filter(r => {
          const center = (r.top + r.bottom) / 2;
          const tolerance = Math.min(3, r.height * .2);
          return r.width >= .5 && r.height >= .5 &&
            center >= low - tolerance && center <= high + tolerance &&
            r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom;
        });
        if (rects.length) parts.push({ t: node.nodeValue.slice(s, e), el, wrap, rects });
      }
    }
    return parts;
  }

  function joinParts(parts) {
    if (!parts.length) return '';
    let out = '';
    let prevRect = null;
    for (const p of parts) {
      const r = p.rects[0];
      if (prevRect) {
        const overlap = Math.min(prevRect.bottom, r.bottom) - Math.max(prevRect.top, r.top);
        const minH = Math.min(prevRect.height, r.height);
        if (minH > 0 && overlap < minH * 0.5) out += '\n';
        else if (r.left - prevRect.right > Math.max(1.5, minH * 0.22)) out += ' ';
      }
      out += p.t;
      prevRect = p.rects[p.rects.length - 1];
    }
    return out;
  }

  function cleanSelectionText(sel) {
    try {
      const out = joinParts(collectParts(sel.getRangeAt(0)));
      return out;
    } catch (err) {
      return '';
    }
  }

  /* ── Surlignage PDF (n°5) : découpe de la sélection PAR PAGE ──
     Chaque part porte la page, les rectangles de la sélection (en
     FRACTIONS de la page, 0..1 — indépendants du zoom et de la mise
     en page) et son texte reconstruit. La vue double donne deux
     pages côte à côte : une sélection qui les chevauche produit
     deux parts, donc deux surlignages reliés au bon endroit.
     Les rectangles viennent des MORCEAUX DE SPANS (jamais de la
     plage entière) : Range.getClientRects() ajouterait la boîte des
     conteneurs partiellement contenus — une sélection inter-pages
     aurait glissé un rect pleine page dans le voile. */
  function captureSelectionParts(parts) {
    try {
      const byWrap = new Map(), seen = new Set();
      for (const p of parts) {
        const box = p.wrap.getBoundingClientRect();
        if (!box.width || !box.height) continue;
        for (const rect of p.rects) {
          const left = Math.max(box.left, rect.left), right = Math.min(box.right, rect.right);
          const top = Math.max(box.top, rect.top), bottom = Math.min(box.bottom, rect.bottom);
          if (right - left < .5 || bottom - top < .5) continue;
          const key = [p.wrap.dataset.page,left,top,right,bottom].map(v=>Math.round(Number(v)*10)).join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          if (!byWrap.has(p.wrap)) byWrap.set(p.wrap, { page: Number(p.wrap.dataset.page), rects: [] });
          const fraction = (v, size) => Math.round(v / size * 100000) / 100000;
          byWrap.get(p.wrap).rects.push({ l: fraction(left-box.left,box.width),
            t: fraction(top-box.top,box.height), w: fraction(right-left,box.width),
            h: fraction(bottom-top,box.height) });
        }
      }
      return Array.from(byWrap, ([wrap,p]) => ({
        ...p, text: joinParts(parts.filter(part => part.wrap === wrap)).trim()
      })).filter(p=>p.text).sort((a,b)=>a.page-b.page);
    } catch (error) { return []; }
  }

  function showSelPopup(sel) {
    const inkParts = collectParts(sel.getRangeAt(0));
    const parts = captureSelectionParts(inkParts);
    if (!parts.length) { ctl.hideSelPopup(); return; }
    const text = parts.map(p=>p.text).join('\n');
    const anchor = {left:Infinity, right:-Infinity, top:Infinity, bottom:-Infinity};
    for (const part of inkParts) for (const rect of part.rects) {
      anchor.left = Math.min(anchor.left, rect.left);
      anchor.right = Math.max(anchor.right, rect.right);
      anchor.top = Math.min(anchor.top, rect.top);
      anchor.bottom = Math.max(anchor.bottom, rect.bottom);
    }
    const overlap = overlapsFor(parts);
    if (overlap.length) {
      ctl.hideSelPopup();
      NC.toast('Ce passage contient d\u00e9j\u00e0 un soulignage. Cliquez sur lui pour le modifier.', 'info');
      if (overlap.length === 1) NC.reader.selectAnnotation(ctl, overlap[0], anchor);
      return;
    }
    ctl._pendingSel = { text, parts };
    NC.reader.showSelection(ctl, anchor);
  }

  ctl.captureSelection = () => ctl._pendingSel?.parts?.length ? {
    text: ctl._pendingSel.text, parts: ctl._pendingSel.parts
  } : null;

  ctl.hideSelPopup = () => {
    NC.$('#sel-popup').hidden = true;
    ctl._pendingSel = null;
    NC.reader.clearAnnotationSelection(ctl);
    try { document.getSelection().removeAllRanges(); } catch (e) {}
  };

  /* Handlers remplacés à chaque ouverture (même mécanique que le
     tourne-page de bord) : jamais d'accumulation référençant un ancien
     contrôleur détruit. */
  const detachSelHandlers = () => {
    if (!stage.__ncSelHandlers) return;
    stage.removeEventListener('mousedown', stage.__ncSelHandlers.down);
    document.removeEventListener('mouseup', stage.__ncSelHandlers.up);
    document.removeEventListener('copy', stage.__ncSelHandlers.copy);
    stage.__ncSelHandlers = null;
  };
  detachSelHandlers();
  const selHandlers = {
    down: (ev) => {
      if (!ev.target.closest || !ev.target.closest('.nc-text-layer')) return;
      /* Une nouvelle sélection commence : le popup précédent s'efface. */
      NC.$('#sel-popup').hidden = true;
      ctl._pendingSel = null;
      NC.reader.clearAnnotationSelection(ctl);
      /* Le marqueur de fin s'active pendant la sélection (comme le
         viewer officiel) : sélectionner depuis le texte jusqu'au bas de
         la page attrape bien la fin de page. */
      stage.querySelectorAll('.nc-text-layer .endOfContent')
        .forEach((eoc) => eoc.classList.add('active'));
    },
    up: (ev) => {
      stage.querySelectorAll('.nc-text-layer .endOfContent.active')
        .forEach((eoc) => eoc.classList.remove('active'));
      /* Un pan qui vient de finir n'est pas une sélection (même si le
         glissement a effleuré des spans) : le popup ne doit pas surgir. */
      if (stage.__ncPanned) return;
      const sel = selectionInLayer();
      if (sel) showSelPopup(sel);
      /* Sélection effondrée (clic simple, clic sur un bouton du popup…) :
         on ne referme pas tant que le relâchement vise le popup — la
         sélection vit dans le document principal, un mousedown sur
         « Copier » l'effondre AVANT le clic, et le bouton a encore
         besoin de _pendingSel. */
      else if (
        (ctl._pendingSel || ctl._selectedAnn) &&
        !(ev.target && ev.target.closest && ev.target.closest('#sel-popup'))
      ) ctl.hideSelPopup();
    },
    copy: (ev) => {
      if (!ev.clipboardData) return; // événement synthétique sans presse-papiers
      if (!selectionInLayer()) return;
      const txt = cleanSelectionText(document.getSelection());
      if (!txt) return;
      ev.clipboardData.setData('text/plain', txt);
      ev.preventDefault();
    },
  };
  stage.__ncSelHandlers = selHandlers;
  stage.addEventListener('mousedown', selHandlers.down);
  /* mouseup et copy sur document : une sélection peut FINIR hors du
     cadre (glissement dans les marges), et Ctrl+C ne passe par aucune
     géométrie du stage. */
  document.addEventListener('mouseup', selHandlers.up);
  document.addEventListener('copy', selHandlers.copy);

  /* ── Surlignages persistants (n°5) ──────────────────────────────
     Même magasin « annotations » que l'EPUB, mais repérés par PAGE
     et par rectangles en fractions de page (0..1) : le voile suit le
     zoom, la vue double et les re-rendus sans aucun recalcul. Dessin
     dans un SVG par page, au-dessus de la couche texte —
     pointer-events:none : la sélection et la copie restent intactes. */
  const annotationsByGroup = new WeakMap();
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function highlightLayerFor(wrap) {
    let svg = wrap.querySelector('svg.nc-pdf-hl');
    if (svg) return svg;
    svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'nc-pdf-hl');
    wrap.appendChild(svg);
    return svg;
  }

  const validRect = r => !!r && [r.l, r.t, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0;

  function overlapRect(a,b) {
    if (!validRect(a) || !validRect(b)) return false;
    const x = Math.min(a.l+a.w,b.l+b.w)-Math.max(a.l,b.l);
    const y = Math.min(a.t+a.h,b.t+b.h)-Math.max(a.t,b.t);
    return x > Math.min(.001, Math.min(a.w,b.w)*.25) && y > Math.min(a.h,b.h)*.45;
  }

  const overlaps = (a,b) => a.page === b.page && Array.isArray(a.rects) && Array.isArray(b.rects) &&
    a.rects.some(r => b.rects.some(other => overlapRect(r,other)));
  function overlapsFor(parts) { return annCache.filter(a => parts.some(part => overlaps(a,part))); }

  const redrawPage = pnum => stage.querySelectorAll('.nc-pdf-page').forEach(w => {
    if (Number(w.dataset.page) === pnum) drawAnnotationsFor(pnum,w);
  });

  function drawAnnotationsFor(pnum, wrap) {
    const svg = highlightLayerFor(wrap);
    svg.replaceChildren();
    for (const a of annCache) {
      if (a.page !== pnum || !Array.isArray(a.rects)) continue;
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('data-nc-ann', a.id);
      if (ctl._selectedAnn?.id === a.id) g.dataset.ncSelected = 'true';
      g.setAttribute('fill', NC.highlightHex(a.color));
      g.setAttribute('role','button');
      g.setAttribute('aria-label', (NC.isNote(a) ? 'Note : ' : 'Soulignage : ') + String(a.text || '').slice(0,120));
      g.setAttribute('tabindex','0');
      function rect(r, isNoteBar=false) {
        const rc = document.createElementNS(SVG_NS, 'rect');
        const left = Math.max(0,Math.min(1,r.l)), top = Math.max(0,Math.min(1,r.t));
        const width = Math.max(0,Math.min(1-left,r.w)), height = Math.max(0,Math.min(1-top,r.h));
        if (!(width>0 && height>0)) return;
        rc.setAttribute('x', (left*100).toFixed(4)+'%');
        rc.setAttribute('y', ((isNoteBar ? top+height*.86 : top)*100).toFixed(4)+'%');
        rc.setAttribute('width',(width*100).toFixed(4)+'%');
        rc.setAttribute('height',((isNoteBar ? height*.14 : height)*100).toFixed(4)+'%');
        rc.setAttribute('fill-opacity',isNoteBar ? '.88' : '.35');
        if (isNoteBar) rc.classList.add('nc-note-underline');
        g.appendChild(rc);
      }
      const box = wrap.getBoundingClientRect();
      if (!(box.width>0 && box.height>0)) continue;
      const painted = NC.mergeAnnotationLineRects(a.rects.filter(validRect).map(r=>({
        left:r.l*box.width, top:r.t*box.height,
        right:(r.l+r.w)*box.width, bottom:(r.t+r.h)*box.height
      })));
      for (const p of painted) {
        const r={l:p.left/box.width,t:p.top/box.height,w:p.width/box.width,h:p.height/box.height};
        rect(r);
        if (NC.isNote(a)) rect(r,true);
      }
      g.addEventListener('keydown', ev => {
        if (ev.key !== 'Enter' && ev.key !== ' ') return;
        ev.preventDefault(); ev.stopPropagation();
        const rect = g.querySelector('rect')?.getBoundingClientRect();
        if (rect) NC.reader.selectAnnotation(ctl,a,rect,g);
      });
      if (g.firstChild) {
        annotationsByGroup.set(g, a);
        svg.appendChild(g);
      }
    }
  }

  // Hit-test only painted glyph rectangles, leaving the underlying
  // text layer available for drag, native selection and copying.
  ctl.annotationAtPoint = (x,y) => {
    const wraps = stage.querySelectorAll('.nc-pdf-page');
    for (const wrap of wraps) {
      const groups = Array.from(wrap.querySelectorAll('g[data-nc-ann]')).reverse();
      for (const group of groups) {
        const rect = Array.from(group.querySelectorAll('rect:not(.nc-note-underline)'))
          .map(r=>r.getBoundingClientRect()).find(r=>x>=r.left && x<=r.right && y>=r.top && y<=r.bottom);
        const ann = rect && annotationsByGroup.get(group);
        if (ann) { NC.reader.selectAnnotation(ctl,ann,rect); return true; }
      }
    }
    return false;
  };

  let writingAnnotation = false;
  async function createAnnotations(parts,color,note) {
    if (writingAnnotation || destroyed || !parts?.length) return null;
    writingAnnotation = true;
    try {
      const created = parts.map(part => ({
        id: crypto.randomUUID(), bookId: rec.id, type:'pdf', page:part.page,
        color, text:String(part.text||'').slice(0,400), rects:part.rects,
        createdAt:Date.now(), ...(note ? {kind:'note',note:String(note).slice(0,4000)} : {})
      }));
      const saved = await NC.db.addAnnotations(rec.id,created,row=>created.some(a=>overlaps(row,a)),opts.epoch);
      if (!saved) return null;
      if (!destroyed) {
        annCache.push(...created);
        created.forEach(a=>redrawPage(a.page));
        ctl.hideSelPopup();
      }
      return created;
    } catch (err) {
      if (err.name==='ConstraintError') {
        NC.toast('Ce passage est d\u00e9j\u00e0 soulign\u00e9. S\u00e9lectionnez le surlignage existant.', 'info');
        await ctl.restoreHighlights();
        ctl.hideSelPopup();
      }
      throw err;
    } finally { writingAnnotation=false; }
  }

  ctl.addHighlight = async colorKey => {
    const cap = ctl.captureSelection();
    if (!cap) return null;
    const color = NC.highlightKey(colorKey);
    const created = await createAnnotations(cap.parts,color);
    if (!created) return null;
    NC.db.putSetting('lastHighlightColor',color).catch(()=>{});
    NC.toast('Passage soulign\u00e9. Cliquez sur le passage pour ajouter une note.', 'success',2000);
    return color;
  };

  ctl.addNote = async (cap,note) => createAnnotations(cap?.parts,NC.NOTE_DEFAULT,note);

  ctl.updateNote = async (ann,noteText) => {
    const target = annCache.find(a=>a.id===ann.id);
    const row = await NC.db.patchAnnotation(ann.id,{
      kind:'note',note:String(noteText||'').slice(0,4000),updatedAt:Date.now()
    },rec.id,{note:ann.note},opts.epoch);
    if (!row) throw new Error('Annotation supprim\u00e9e');
    if (target) Object.assign(target,row);
    redrawPage(row.page);
    return true;
  };

  // Mark the real saved sheet, not the wide reader frame. Each marker
  // lives on its page and therefore scrolls and zooms with it.
  ctl.renderBookmarkRibbons = bookmarks => {
    const pages = new Set(bookmarks.map(b=>b.page));
    stage.querySelectorAll('.nc-pdf-page').forEach(wrap=>{
      let ribbon=wrap.querySelector('.nc-page-bookmark');
      if (!pages.has(Number(wrap.dataset.page))) { ribbon?.remove(); return; }
      if (!ribbon) {
        ribbon=document.createElement('span');
        ribbon.className='nc-page-bookmark';
        ribbon.setAttribute('aria-hidden','true');
        wrap.appendChild(ribbon);
      }
    });
  };

  ctl.removeHighlight = async (ann) => {
    const removed = await NC.db.deleteAnnotation(ann.id, rec.id, ann, opts.epoch);
    if (!removed) return;
    const i = annCache.findIndex((a) => a.id === ann.id);
    if (i >= 0) annCache.splice(i, 1);
    stage.querySelectorAll('.nc-pdf-page').forEach((wrap) => {
      if (Number(wrap.dataset.page || 0) !== ann.page) return;
      const svg = wrap.querySelector('svg.nc-pdf-hl');
      if (!svg) return;
      svg.querySelectorAll('g[data-nc-ann="' + CSS.escape(ann.id) + '"]').forEach((g) => g.remove());
    });
  };

  /* Recolore un surlignage existant (tiroir) : cache, base et <g> SVG
     déjà dessinés — sans re-rendu de la page. */
  ctl.recolorHighlight = async (ann, colorKey) => {
    const key = NC.highlightKey(colorKey);
    const target = annCache.find((a) => a.id === ann.id);
    const row = await NC.db.patchAnnotation(ann.id, { color: key }, rec.id, undefined, opts.epoch);
    if (!row) throw new Error('Annotation supprimée');
    if (target) Object.assign(target, row);
    const hex = NC.highlightHex(key);
    stage.querySelectorAll('.nc-pdf-page').forEach((wrap) => {
      if (Number(wrap.dataset.page || 0) !== ann.page) return;
      const svg = wrap.querySelector('svg.nc-pdf-hl');
      if (!svg) return;
      svg.querySelectorAll('g[data-nc-ann="' + CSS.escape(ann.id) + '"]').forEach((g) => g.setAttribute('fill', hex));
    });
    return key;
  };

  /* Catégorie (ajout n°10) : identique à l'EPUB — ne touche que le
     tiroir, jamais le rendu de la page. */
  ctl.setAnnotationCategory = async (ann, key) => {
    const val = NC.categoryMeta(key) ? key : '';
    const target = annCache.find((a) => a.id === ann.id);
    const row = await NC.db.patchAnnotation(ann.id, { category: val }, rec.id, undefined, opts.epoch);
    if (!row) throw new Error('Annotation supprimée');
    if (target) Object.assign(target, row);
    return val;
  };

  ctl.gotoAnnotation = (ann) => (ann && ann.page) ? ctl.gotoPage(ann.page) : Promise.resolve();
  ctl.restoreHighlights = async () => {
    annCache = await NC.db.annotationsFor(rec.id);
    if (destroyed) return annCache;
    stage.querySelectorAll('.nc-pdf-page').forEach((wrap) =>
      drawAnnotationsFor(Number(wrap.dataset.page), wrap));
    return annCache;
  };

  /* ── Navigation ── */
  ctl.next = async () => {
    const step = pageStep();
    if (ctl.page + step <= doc.numPages) { keepScroll(true); ctl.page += step; await render(); }
  };
  ctl.prev = async () => {
    const step = pageStep();
    if (ctl.page > 1) { keepScroll(true); ctl.page = Math.max(1, ctl.page - step); await render(); }
  };

  ctl.setSpread = async (mode) => {
    keepScroll();
    ctl.spread = mode;
    await render(true);
  };

  ctl.setFontSize = null; // non applicable au PDF

  /* Thème du contenu : pour un PDF, le mode nuit est un filtre CSS
     (inversion des pages rendues) — aucun re-rendu nécessaire. */
  ctl.setTheme = (mode) => {
    ctl.theme = NC.BOOK_THEMES[mode] ? mode : 'paper';
    return ctl.theme;
  };

  ctl.setZoom = async (z, point) => {
    keepZoomAnchor(point); // zoomer ne doit ni sauter au début, ni sauter à la fin
    ctl.zoom = Math.max(0.6, Math.min(2.2, z));
    await render(true);
    return ctl.zoom;
  };

  /* Ajustement (n°6) : « page » (tout visible, défaut), « largeur »,
     « hauteur ». Le zoom revient à 100 % — le mode EST l'ajustement,
     +/- et Ctrl+molette le multiplieront ensuite. La position de
     lecture est gardée à travers le re-rendu. */
  ctl.setFit = async (mode) => {
    ctl.fit = (mode === 'width' || mode === 'height') ? mode : 'page';
    ctl.zoom = 1;
    keepScroll();
    await render(true);
    return ctl.fit;
  };

  /* ── Vignettes de navigation (V2.18) ────────────────────────────
     Miniatures des pages pour le tiroir : chaque cellule demande son
     dessin quand elle approche de la zone visible (IntersectionObserver
     côté tiroir). Le résultat est mis en cache en dataURL JPEG (~quelques
     Ko par page) : rouvrir le tiroir, poser un signet ou changer de
     page ne redessine rien. Une petite file borne les rendus simultanés —
     scroller vite une grille de 500 pages ne doit pas noyer le worker. */
  const THUMB_W = 110;           // largeur CSS visée d'une miniature
  const THUMB_CACHE_MAX = 600;   // pages gardées en vignettes (~2 Mo au pire)
  const THUMB_MAX_PARALLEL = 6;  // rendus simultanés au maximum
  const thumbCache = new Map();  // page → dataURL
  const thumbTasks = new Set();  // rendus en vol (annulables à la fermeture)
  const thumbQueue = [];         // cellules en attente d'un créneau
  let thumbActive = 0;

  function paintThumb(canvas, url) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        canvas.width = img.width;
        canvas.height = img.height;
        canvas.getContext('2d').drawImage(img, 0, 0);
        resolve();
      };
      img.onerror = () => resolve();
      img.src = url;
    });
  }

  ctl.renderThumbnail = async (pnum, canvas) => {
    if (thumbActive >= THUMB_MAX_PARALLEL) {
      await new Promise((res) => thumbQueue.push(res));
    }
    thumbActive++;
    try {
      const key = String(pnum);
      const url = thumbCache.get(key);
      if (url) return paintThumb(canvas, url);
      const page = await doc.getPage(pnum);
      if (!canvas.isConnected) return; // tiroir refermé entre-temps : rien à dessiner
      const vp1 = page.getViewport({ scale: 1 });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const vp = page.getViewport({ scale: (THUMB_W * dpr) / vp1.width });
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const task = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
      thumbTasks.add(task);
      try { await task.promise; } catch (e) { return; } // annulé
      /* Cache borné : la plus ancienne vignette sort d'abord (FIFO). */
      if (thumbCache.size >= THUMB_CACHE_MAX) {
        thumbCache.delete(thumbCache.keys().next().value);
      }
      try { thumbCache.set(key, canvas.toDataURL('image/jpeg', 0.82)); } catch (e) {}
    } finally {
      thumbActive--;
      const next = thumbQueue.shift();
      if (next) next();
    }
  };

  /* ── Progression ── */
  ctl.percent = () => doc.numPages === 1 || ctl.page + (isDouble() ? 1 : 0) >= doc.numPages ? 1 : Math.max(0, Math.min(1, (ctl.page - 1) / (doc.numPages - 1)));
  ctl.seekPercent = async (p) => {
    ctl.page = Math.max(1, Math.min(doc.numPages, Math.round(p * (doc.numPages - 1)) + 1));
    await render();
  };
  ctl.saveProgress = () => opts.preview ? Promise.resolve() : writeProgress({
    lastPage: ctl.page,
    zoom: ctl.zoom,
    fit: ctl.fit,
    pct: ctl.percent(),
  });
  ctl.chapterLabel = () => '';

  /* ── Signets (n°8) ──
     Instantané de la position courante : le numéro de page EST la
     position (exacte et stable, contrairement au CFI d'un EPUB). */
  ctl.captureBookmark = () => ({
    page: ctl.page,
    pct: Math.round(ctl.percent() * 1000) / 1000,
    label: 'Page ' + ctl.page,
  });

  ctl.gotoBookmark = (bm) => (bm && bm.page) ? ctl.gotoPage(bm.page) : Promise.resolve();

  /* ── Sommaire ── */
  ctl.loadToc = async () => {
    try {
      const outline = await doc.getOutline();
      if (outline && outline.length) {
        ctl.outline = await buildOutline(outline);
        ctl.toc = ctl.outline;
        return ctl.toc;
      }
    } catch (e) {}
    ctl.outline = null; // → grille de pages
    ctl.toc = null;
    return null;
  };

  async function buildOutline(items) {
    const out = [];
    for (const it of items) {
      let page = null;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await doc.getDestination(dest);
        if (Array.isArray(dest) && dest[0]) page = (await doc.getPageIndex(dest[0])) + 1;
      } catch (e) {}
      const node = { label: it.title || 'Section', page, subitems: [] };
      if (it.items && it.items.length) node.subitems = await buildOutline(it.items);
      out.push(node);
    }
    return out;
  }

  ctl.gotoPage = async (p) => {
    keepScroll(true);
    ctl.page = Math.max(1, Math.min(doc.numPages, p));
    await render();
  };

  ctl.visitSavedPassage = async ({ page }) => {
    if (!Number.isInteger(page) || page < 1 || page > doc.numPages) return null;
    await ctl.gotoPage(page);
    return 'page';
  };

  /* ── Recherche texte ── */
  ctl.search = async function (query, onProgress, signal) {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const results = [];
    for (let p = 1; p <= doc.numPages; p++) {
      if (destroyed || signal?.aborted) break;
      let text = '';
      try {
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        text = tc.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ');
        page.cleanup();
      } catch (e) { continue; }
      if (destroyed || signal?.aborted) break;
      const hay = text.toLowerCase();
      let idx = hay.indexOf(q);
      let count = 0;
      while (idx !== -1 && count < 5 && results.length < 80) {
        const start = Math.max(0, idx - 42);
        results.push({
          page: p,
          snippet: text.slice(start, idx + q.length + 46).replace(/^\s+/, ''),
          target: p,
        });
        count++;
        idx = hay.indexOf(q, idx + q.length);
      }
      if (onProgress) onProgress(p, doc.numPages);
      if (p % 8 === 0) await NC.tick();
      if (results.length >= 80) break;
    }
    return results;
  };

  /* ── Capture de la (des) page(s) affichée(s) ──
     Fond identique au cadre du livre (papier ou nuit) et, en mode nuit,
     même filtre que l'écran (sinon la capture montrerait des pages
     blanches pendant que le lecteur affiche des pages sombres). */
  ctl.capture = async function () {
    const canvases = Array.from(stage.querySelectorAll('.nc-pdf-page > canvas'));
    if (!canvases.length) throw new Error('aucune page affichée');
    const gap = 22;
    const totalW = canvases.reduce((s, c) => s + c.width, 0) + gap * (canvases.length - 1);
    const totalH = Math.max(...canvases.map((c) => c.height));
    const out = document.createElement('canvas');
    out.width = totalW; out.height = totalH;
    const ctx = out.getContext('2d');
    const meta = NC.BOOK_THEMES[ctl.theme] || NC.BOOK_THEMES.paper;
    const filtersOk = typeof ctx.filter === 'string'; // indéfini sur les vieux navigateurs
    ctx.fillStyle = meta.bg;
    ctx.fillRect(0, 0, totalW, totalH);
    // Le filtre CSS porte sur la feuille et son calque déjà composé.
    // Réutiliser un seul canvas intermédiaire, uniquement si nécessaire.
    const composed = document.createElement('canvas');
    let x = 0;
    for (const c of canvases) {
      const wrap = c.closest('.nc-pdf-page');
      const box = c.getBoundingClientRect();
      const marks = box.width > 0 && box.height > 0 ? NC.snapshotAnnotationPaint(wrap, box) : [];
      const y = Math.round((totalH - c.height) / 2);
      const filter = filtersOk ? getComputedStyle(wrap).filter : 'none';
      if (filter !== 'none' && marks.length) {
        composed.width = c.width;
        composed.height = c.height;
        const layer = composed.getContext('2d');
        layer.drawImage(c, 0, 0);
        NC.paintAnnotationSnapshot(layer, marks, c.width / box.width, c.height / box.height);
        ctx.filter = filter;
        ctx.drawImage(composed, x, y);
      } else {
        if (filtersOk) ctx.filter = filter;
        ctx.drawImage(c, x, y);
        if (marks.length) NC.paintAnnotationSnapshot(ctx, marks, c.width / box.width, c.height / box.height, x, y);
      }
      x += c.width + gap;
    }
    composed.width = composed.height = 0;
    if (meta.dark && !filtersOk) {
      // Repli des navigateurs sans filtre Canvas.
      const img = ctx.getImageData(0, 0, totalW, totalH);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = 255 - d[i];
        d[i + 1] = 255 - d[i + 1];
        d[i + 2] = 255 - d[i + 2];
      }
      ctx.putImageData(img, 0, 0);
    }
    const blob = await new Promise((res) => out.toBlob(res, 'image/png'));
    if (!blob || blob.size < 2000) throw new Error('capture vide');
    return blob;
  };

  ctl.captureName = () => `nuit-calme-${NC.slug(rec.title)}-p${ctl.page}.png`;

  let resizeObserver, resizeTimer;
  ctl.resize = () => {
    if (destroyed || layoutKey() === lastLayout || !stage.offsetWidth || !stage.offsetHeight) return Promise.resolve();
    keepScroll(); return render(true);
  };
  function observeLayout() {
    if (typeof ResizeObserver !== 'function') return;
    resizeObserver = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => ctl.resize().catch(console.error), 90);
    });
    resizeObserver.observe(NC.$('#book-frame'));
  }

  ctl.destroy = () => {
    destroyed = true;
    ctl.hideSelPopup();
    clearTimeout(resizeTimer); resizeObserver?.disconnect();
    if(stage.__ncEdgeHandler){stage.removeEventListener('click',stage.__ncEdgeHandler);stage.__ncEdgeHandler=null;}
    renderGen++; // invalide tout rendu encore en vol
    ctl._tasks.forEach((t) => { try { t.cancel(); } catch (e) {} });
    ctl._tlTasks.forEach((t) => { try { t.cancel(); } catch (e) {} });
    thumbTasks.forEach((t) => { try { t.cancel(); } catch (e) {} }); // vignettes (V2.18)
    thumbTasks.clear();
    thumbCache.clear();
    detachSelHandlers(); // retire mouseup/copy du document et mousedown du stage
    if (stage.__ncNavHandlers) { // retire pan et molette du stage (n°6)
      stage.removeEventListener('pointerdown', stage.__ncNavHandlers.down);
      stage.removeEventListener('pointermove', stage.__ncNavHandlers.move);
      stage.removeEventListener('pointerup', stage.__ncNavHandlers.up);
      stage.removeEventListener('pointercancel', stage.__ncNavHandlers.cancel);
      stage.removeEventListener('wheel', stage.__ncNavHandlers.wheel);
      stage.__ncNavHandlers = null;
    }
    if (wheelTimer) { clearTimeout(wheelTimer); wheelTimer = null; }
    textCache.clear();
    task.destroy().catch((err) => console.warn('Fermeture du PDF', err));
    stage.innerHTML = '';
  };

  /* ── Ouverture ── */
  stage.hidden = false;
  try {
    await render();
    await ctl.loadToc();
    observeLayout();
  } catch (error) {
    ctl.destroy();
    throw error;
  }

  return ctl;
};
