/* NUIT CALME V4 — visual reader-only preferences.
   All changes are decorative; no storage/reader engine writes. */
'use strict';
NC.readerAppearance = (() => {
  const keys={look:'nc-reader-look-v1',motion:'nc-reader-motion-v1'};
  const fallback=[88,63,45];
  let generation=0, look='bound', motion=true;
  const read=(key,fallback)=>{try{return localStorage.getItem(key)??fallback;}catch{return fallback;}};
  const save=(key,value)=>{try{localStorage.setItem(key,value);}catch{}};
  function applyLook(){document.body.dataset.readerLook=look;}
  function setBinding(rgb){
    // A restrained binding sampled from the local cover. Pure presentation;
    // a darkened edge keeps the warm charcoal/gold identity of Nuit Calme.
    const muted=rgb.map((v,i)=>Math.round(v*.69+fallback[i]*.31));
    document.getElementById('book-frame').style.setProperty('--nc-binding', 'rgb('+muted.join(',')+')');
  }
  async function sampleCover(cover,token){
    if(typeof cover!=='string'||!/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,/i.test(cover)||cover.length>16*1024*1024)return;
    const image=new Image();let timer;
    try{
      await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('cover timeout')),1600);image.onload=resolve;image.onerror=reject;image.src=cover;});
      if(token!==generation)return;
      const canvas=document.createElement('canvas');canvas.width=24;canvas.height=24;
      const context=canvas.getContext('2d',{willReadFrequently:true});if(!context)return;
      context.drawImage(image,0,0,24,24);
      const palette=NC.shelf?.palette;
      if(palette)setBinding(palette(context.getImageData(0,0,24,24).data));
    }catch{}finally{clearTimeout(timer);image.onload=image.onerror=null;}
  }
  function open(book){
    const token=++generation;
    look=read(keys.look,'bound')==='classic'?'classic':'bound';
    motion=read(keys.motion,'on')!=='off';
    applyLook();setBinding(fallback);
    // Asynchronous and read-only; a stale cover can never tint the next book.
    void sampleCover(book?.cover,token);
  }
  function close(){generation++;delete document.body.dataset.readerLook;document.getElementById('book-frame').style.removeProperty('--nc-binding');}
  function motionAllowed(){return motion&&!matchMedia('(prefers-reduced-motion: reduce)').matches;}
  function options(body){
    const section=document.createElement('div');section.className='reader-appearance-options';
    const title=document.createElement('h4');title.textContent='Aspect et mouvement';section.append(title);
    function control(label,on,change,detail){
      const row=document.createElement('button');row.className='appearance-opt';row.type='button';
      const text=document.createElement('span');text.className='appearance-label';text.textContent=label;
      const state=document.createElement('span');state.className='appearance-state';state.setAttribute('aria-hidden','true');
      function sync(){const value=on();row.setAttribute('aria-pressed',String(value));row.classList.toggle('current',value);state.textContent=value?'Activé':'Désactivé';}
      if(detail)row.setAttribute('aria-description',detail);
      row.append(text,state);sync();row.addEventListener('click',()=>{change();sync();});section.append(row);
    }
    control('Habillage relié',()=>look==='bound',()=>{look=look==='bound'?'classic':'bound';save(keys.look,look);applyLook();const ctl=NC.reader?._state()?.ctl;if(ctl?.type==='pdf')void ctl.resize().catch(console.error);},'Reliure et ombres, sans changement de la mise en page.');
    control('Animation de page',()=>motion,()=>{motion=!motion;save(keys.motion,motion?'on':'off');},'Le mouvement réduit du système reste prioritaire, même en mode concentration.');
    body.append(section);
  }
  // Animate a bounded, transient copy of the already-rendered PDF page.
  // Never save or transmit its pixels; the actual text and annotation layer
  // remain untouched. Only the decorative overlay is transformed.
  function preparePdfTurn(overlay, frame, dir, spread) {
    // Les deux styles limitent la transition à la feuille.
    const stage = frame.querySelector('#pdf-stage');
    const pages = Array.from(stage.querySelectorAll('.nc-pdf-page'));
    const f = frame.getBoundingClientRect(), viewport = stage.getBoundingClientRect();
    const screen = window.visualViewport;
    const l = Math.max(screen?.offsetLeft || 0, f.left, viewport.left + stage.clientLeft);
    const t = Math.max(screen?.offsetTop || 0, f.top, viewport.top + stage.clientTop);
    const r = Math.min((screen?.offsetLeft || 0)+(screen?.width ?? innerWidth), f.right, viewport.left + stage.clientLeft + stage.clientWidth);
    const bot = Math.min((screen?.offsetTop || 0)+(screen?.height ?? innerHeight), f.bottom, viewport.top + stage.clientTop + stage.clientHeight);
    // The requested leaf may be only partly visible or entirely outside
    // a zoomed viewport. Animate its visible pixels, or the other visible
    // leaf if necessary; never copy pixels outside the visible reading area.
    const ordered = spread && dir>0 ? [...pages].reverse() : pages;
    let visible;
    for(const page of ordered) {
      const source = page.querySelector('canvas'), b = source?.getBoundingClientRect();
      if(!source?.width || !source.height || !b || b.width<1 || b.height<1) continue;
      const left=Math.max(l,b.left), top=Math.max(t,b.top), right=Math.min(r,b.right), bottom=Math.min(bot,b.bottom);
      if(right-left>=1 && bottom-top>=1){visible={page,source,b,left,top,width:right-left,height:bottom-top};break;}
    }
    if(!visible)return false;
    const {page,source,b,left,top,width,height}=visible;
    Object.assign(overlay.style,{left:(left-f.left)+'px',top:(top-f.top)+'px',right:'auto',bottom:'auto',width:width+'px',height:height+'px'});
    if (look !== 'bound') return true;
    const sx=(left-b.left)*source.width/b.width, sy=(top-b.top)*source.height/b.height;
    const sw=width*source.width/b.width, sh=height*source.height/b.height;
    const factor=Math.min(1,1600/Math.max(sw,sh));
    try{
      const copy=document.createElement('canvas');
      copy.width=Math.max(1,Math.floor(sw*factor));copy.height=Math.max(1,Math.floor(sh*factor));
      copy.getContext('2d').drawImage(source,sx,sy,sw,sh,0,0,copy.width,copy.height);
      copy.style.filter=getComputedStyle(page).filter;
      overlay.dataset.materialPdf='true';
      overlay.appendChild(copy);
      return true;
    }catch{return true;} // decorative classic fallback, never suppress navigation
  }
  return {open,close,options,motionAllowed,preparePdfTurn};
})();