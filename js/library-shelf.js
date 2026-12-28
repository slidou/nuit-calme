/* Optional visual shelf, metadata derived locally and only for visible cards.
   No IndexedDB writes, no external resources, no invented pagination. */
'use strict';
NC.shelf = (() => {
  const key = 'nc-library-view-v1';
  const fallback = [65, 64, 59];
  const cards = new WeakMap(), colors = new Map(), pages = new Map();
  let grid, observer, mode = 'classic', activeTools, generation = 0;
  let colorQueue = [], pageQueue = [], busyColor = false, busyPage = false;
  function hash(s) { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619); return h >>> 0; }
  const visible = () => grid && grid.getClientRects().length > 0 && !document.getElementById('view-library').hidden;
  const realCount = n => Number.isSafeInteger(n) && n > 0 && n <= 100000;
  // Thickness, not physical height. A monotone compressed scale keeps a
  // 20-page brochure and a 1000-page tome distinguishable on mobile.
  const width = n => realCount(n) ? Math.round(44 + 52 * Math.min(1, Math.log1p(n / 40) / Math.log1p(1500 / 40))) : 64;
  const colorCSS = c => 'rgb(' + c.join(',') + ')';
  const luminance = c => c.map(v => { const s = v / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4; }).reduce((a,v,i) => a + v * [.2126,.7152,.0722][i], 0);
  const ink = c => (luminance(c) + .05) / .05 >= 1.05 / (luminance(c) + .05) ? '#000000' : '#ffffff';
  function palette(bytes) {
    // Quantized histogram, averaged within the leading bucket; modest
    // saturation weighting avoids a small coloured logo winning over a
    // black/white cover. Alpha is respected.
    const bins = new Map();
    for(let i=0;i<bytes.length;i+=4) {
      const [r,g,b,a] = [bytes[i],bytes[i+1],bytes[i+2],bytes[i+3]];
      if(a<160) continue;
      const k=(r>>5)*64+(g>>5)*8+(b>>5), bin=bins.get(k)||[0,0,0,0,0];
      const chroma=(Math.max(r,g,b)-Math.min(r,g,b))/255;
      bin[0]++; bin[1]+=r;bin[2]+=g;bin[3]+=b;bin[4]+=1+chroma*.22;
      bins.set(k,bin);
    }
    const winner=[...bins.values()].sort((a,b)=>b[4]-a[4])[0];
    return winner ? winner.slice(1,4).map(n=>Math.round(n/winner[0])) : fallback.slice();
  }
  const localCover = c => typeof c === 'string' && /^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i.test(c) && c.length < 16*1024*1024;
  async function sample(cover) {
    if(!localCover(cover)) return fallback.slice();
    const img = new Image();
    let timer;
    try {
      await new Promise((resolve,reject) => {timer=setTimeout(()=>reject(new Error('cover timeout')),2500);img.onload=resolve;img.onerror=reject;img.src=cover;});
      const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});if(!ctx)return fallback.slice();
      ctx.drawImage(img,0,0,32,32);return palette(ctx.getImageData(0,0,32,32).data);
    } catch { return fallback.slice(); }
    finally {clearTimeout(timer);img.onload=img.onerror=null;}
  }
  async function pdfPageCount(book) {
    // Do not open a worker for books with no physical pagination. Bounded
    // memory on low-resource devices: massive files keep neutral thickness.
    if(book.type!=='pdf'||!Number.isFinite(book.size)||book.size>64*1024*1024) return null;
    let task,timer;
    try {
      const row=await NC.db.getBook(book.id);if(!row||row.type!=='pdf'||!row.data||row.data.byteLength>64*1024*1024)return null;
      task=pdfjsLib.getDocument({data:row.data,isEvalSupported:false,disableAutoFetch:true,disableStream:true,disableFontFace:true});
      const document=await Promise.race([task.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('pagination timeout')),10000);})]);
      return realCount(document.numPages)?document.numPages:null;
    } catch {return null;} finally {clearTimeout(timer);try{await task?.destroy();}catch{}}
  }
  // EPUB 3: accept only an explicit, contiguous, numeric editorial page-list
  // (1..N), with distinct internal targets. This is a declared edition
  // pagination, never an estimate based on font, word count or spine items.
  async function epubPageCount(book) {
    if(book.type!=='epub'||!Number.isFinite(book.size)||book.size>32*1024*1024)return null;
    try {
      const row=await NC.db.getBook(book.id);if(!row||row.type!=='epub'||!row.data||row.data.byteLength>32*1024*1024)return null;
      const zip=await NC.archive.load(row.data,'epub');
      let remaining = 8 * 1024 * 1024;
      const readXml=async name=>{
        const file=zip.file(name);if(!file)return null;
        const bytes=await NC.archive.read(file,Math.min(remaining,1024*1024));
        remaining-=bytes.byteLength;
        const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        if(/<!DOCTYPE|<!ENTITY/i.test(text))return null;
        const doc=new DOMParser().parseFromString(text,'application/xml');
        return doc.getElementsByTagName('parsererror').length?null:doc;
      };
      // URL is used only to normalize archive-relative references, never fetched.
      const resolve=(relative,base)=>{
        if(!relative||/[\\\u0000]/.test(relative)||/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(relative))return null;
        const u=new URL(relative,'https://archive.invalid/'+base);
        if(u.origin!=='https://archive.invalid'||u.search)return null;
        const entry=decodeURIComponent(u.pathname.slice(1));
        if(!entry||!zip.file(entry))return null;
        return {entry,fragment:decodeURIComponent(u.hash.slice(1))};
      };
      const container=await readXml('META-INF/container.xml');
      const raw=container?.getElementsByTagNameNS('*','rootfile')[0]?.getAttribute('full-path');
      const opf=resolve(raw,'');if(!opf)return null;
      const packageDoc=await readXml(opf.entry);
      const pkg=packageDoc?.documentElement;
      const opfNS='http://www.idpf.org/2007/opf';
      if(pkg?.namespaceURI!==opfNS||pkg.localName!=='package'||!/^3(?:\.\d+)?$/.test(pkg.getAttribute('version')))return null;
      const items=[...pkg.getElementsByTagNameNS(opfNS,'item')];
      const navItems=items.filter(x=>(x.getAttribute('properties')||'').split(/\s+/).includes('nav'));
      const spineIds=new Set([...pkg.getElementsByTagNameNS(opfNS,'itemref')].map(item=>item.getAttribute('idref')));
      const chapters=new Set();
      for(const item of items){
        if(!spineIds.has(item.getAttribute('id'))||item.getAttribute('media-type')!=='application/xhtml+xml')continue;
        const target=resolve(item.getAttribute('href'),opf.entry);
        if(target&&!target.fragment)chapters.add(target.entry);
      }
      if(navItems.length!==1)return null;
      const navPath=resolve(navItems[0].getAttribute('href'),opf.entry);if(!navPath)return null;
      const navDoc=await readXml(navPath.entry);
      const lists=[...(navDoc?.getElementsByTagNameNS('*','nav')||[])].filter(n=>(n.getAttributeNS('http://www.idpf.org/2007/ops','type')||n.getAttribute('epub:type')||'').split(/\s+/).includes('page-list'));
      if(lists.length!==1)return null;
      const anchors=[...lists[0].getElementsByTagNameNS('*','a')];if(!realCount(anchors.length))return null;
      const visited=new Set(), chapterIds=new Map();
      for(let i=0;i<anchors.length;i++){
        const a=anchors[i],label=a.textContent.trim(),dest=resolve(a.getAttribute('href'),navPath.entry);
        if(label!==String(i+1)||!dest||!chapters.has(dest.entry))return null;
        const target=JSON.stringify([dest.entry,dest.fragment]);
        if(visited.has(target))return null;
        visited.add(target);
        if(!chapterIds.has(dest.entry)){
          if(chapterIds.size>=128)return null;
          const doc=await readXml(dest.entry);
          if(doc?.documentElement.namespaceURI!=='http://www.w3.org/1999/xhtml'||doc.documentElement.localName!=='html')return null;
          const ids=new Map();
          for(const node of doc.querySelectorAll('[id]')){
            const id=node.getAttribute('id');
            ids.set(id,(ids.get(id)||0)+1);
          }
          chapterIds.set(dest.entry,ids);
        }
        if(dest.fragment&&chapterIds.get(dest.entry).get(dest.fragment)!==1)return null;
      }
      return anchors.length;
    } catch {return null;}
  }

  function applyColor(card,c){card.style.setProperty('--shelf-color',colorCSS(c));card.style.setProperty('--shelf-ink',ink(c));}
  function applyPages(card,n){
    const row=cards.get(card);if(!row)return;
    card.style.setProperty('--shelf-width',width(n)+'px');
    card.dataset.shelfPages=realCount(n)?String(n):'unknown';
    const label=row.book.title+(row.book.author?' — '+row.book.author:'')+
      (realCount(n)?' · '+n+(row.book.type==='epub'?' pages (repères EPUB)':' pages'):' · pagination non disponible');
    row.spine.title=label;row.label=label;
    row.pagination=label.slice(label.lastIndexOf(' · ')+3);
    if(mode==='shelf'){row.cover.title=label;row.cover.querySelector('.card-open').setAttribute('aria-description',row.pagination);}
  }
  function boundedSet(map,k,v){if(map.size>=600)map.delete(map.keys().next().value);map.set(k,v);}
  function prune(queue, flag) {
    return queue.filter(({card}) => {
      const bounds=card.getBoundingClientRect();
      if(card.isConnected&&bounds.bottom>=-180&&bounds.top<=innerHeight+180&&bounds.right>=-180&&bounds.left<=innerWidth+180)return true;
      const row=cards.get(card);
      if(row)row[flag]=false;
      if(card.isConnected)observer?.observe(card);
      return false;
    });
  }
  function enqueue(card) {
    if(mode!=='shelf'||!card.isConnected||!visible())return;
    const r=cards.get(card);if(!r)return;
    colorQueue=prune(colorQueue,'colorPending');
    pageQueue=prune(pageQueue,'pagePending');
    if(colors.has(r.book.id))applyColor(card,colors.get(r.book.id));
    else if(!r.colorPending){r.colorPending=true;colorQueue.push({card,book:r.book,generation});pumpColor();}
    if(pages.has(r.book.id))applyPages(card,pages.get(r.book.id));
    else if((r.book.type==='pdf'||r.book.type==='epub')&&!r.pagePending){r.pagePending=true;pageQueue.push({card,book:r.book,generation});pumpPage();}
  }
  async function pumpColor(){
    if(busyColor)return;busyColor=true;
    try{while(colorQueue.length){
      const job=colorQueue.shift(),r=cards.get(job.card);
      if(!r)continue;
      try{if(job.generation!==generation||mode!=='shelf'||!job.card.isConnected||!visible())continue;
        const c=colors.has(job.book.id)?colors.get(job.book.id):await sample(job.book.cover);
        if(job.generation===generation){boundedSet(colors,job.book.id,c);if(job.card.isConnected)applyColor(job.card,c);}
      }finally{r.colorPending=false;}
    }}finally{busyColor=false;}
  }
  async function pumpPage(){
    if(busyPage)return;busyPage=true;
    try{while(pageQueue.length){
      const job=pageQueue.shift(),r=cards.get(job.card);
      if(!r)continue;
      try{if(job.generation!==generation||mode!=='shelf'||!job.card.isConnected||!visible())continue;
        const n=pages.has(job.book.id)?pages.get(job.book.id):await (job.book.type=== 'pdf' ? pdfPageCount(job.book) : epubPageCount(job.book));
        if(job.generation===generation){boundedSet(pages,job.book.id,n);if(job.card.isConnected)applyPages(job.card,n);}
      }finally{r.pagePending=false;}
    }}finally{busyPage=false;}
  }
  function observe(card){if(mode==='shelf'){const row=cards.get(card);if(row?.label){row.cover.title=row.label;row.cover.querySelector('.card-open').setAttribute('aria-description',row.pagination);}if(observer)observer.observe(card);}}
  function closeTools(){if(!activeTools)return;activeTools.classList.remove('shelf-actions-open');cards.get(activeTools)?.tools.setAttribute('aria-expanded','false');activeTools=null;}
  function decorate(card,book,cover,del){
    const spine=document.createElement('span');spine.className='shelf-spine';spine.setAttribute('aria-hidden','true');
    const t=document.createElement('span');t.className='shelf-title';t.textContent=book.title;spine.append(t);cover.append(spine);
    card.classList.toggle('shelf-face',localCover(book.cover)&&hash(book.id)%5===0);
    const tools=document.createElement('button');tools.type='button';tools.className='shelf-tools';
    tools.textContent='···';tools.setAttribute('aria-label','Actions pour '+book.title);tools.setAttribute('aria-expanded','false');
    tools.addEventListener('click',e=>{e.stopPropagation();const was=activeTools===card;closeTools();if(!was){activeTools=card;card.classList.add('shelf-actions-open');tools.setAttribute('aria-expanded','true');}});
    card.insertBefore(tools,del);cards.set(card,{book,cover,spine,tools,colorPending:false,pagePending:false});
    applyColor(card,fallback);applyPages(card,null);
  }
  function attachVisible(){if(!grid)return;for(const card of grid.querySelectorAll('.card'))observe(card);}
  function setMode(next){mode=next==='shelf'?'shelf':'classic';closeTools();grid.classList.toggle('shelf-mode',mode==='shelf');
    document.getElementById('lib-view-classic').setAttribute('aria-pressed',String(mode==='classic'));
    document.getElementById('lib-view-shelf').setAttribute('aria-pressed',String(mode==='shelf'));
    try{localStorage.setItem(key,mode);}catch{}
    if(mode==='shelf')attachVisible();else{observer?.disconnect();for(const card of grid.querySelectorAll('.card')){const row=cards.get(card);row?.cover.removeAttribute('title');row?.cover.querySelector('.card-open').removeAttribute('aria-description');}}
  }
  function resetCards(){closeTools();observer?.disconnect();for(const job of colorQueue){const row=cards.get(job.card);if(row)row.colorPending=false;}for(const job of pageQueue){const row=cards.get(job.card);if(row)row.pagePending=false;}colorQueue=[];pageQueue=[];}
  function invalidate(){generation++;colors.clear();pages.clear();resetCards();}
  function init(target){
    grid=target;if('IntersectionObserver' in window)observer=new IntersectionObserver(entries=>{for(const e of entries)if(e.isIntersecting&&e.target.isConnected){observer.unobserve(e.target);enqueue(e.target);}}, {rootMargin:'180px'});
    document.getElementById('lib-view-classic').addEventListener('click',()=>setMode('classic'));
    document.getElementById('lib-view-shelf').addEventListener('click',()=>setMode('shelf'));
    document.addEventListener('click',e=>{if(activeTools&&!activeTools.contains(e.target)&&!e.target.closest('#card-pop'))closeTools();});
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&activeTools?.contains(e.target)){const button=cards.get(activeTools)?.tools;closeTools();button?.focus();}});
    let choice;try{choice=localStorage.getItem(key);}catch{}setMode(choice);
  }
  return {init,decorate,observe,invalidate,resetCards,attachVisible, width,palette,ink,realCount};
})();