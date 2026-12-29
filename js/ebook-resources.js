/* Ressources ebooks : aucun fetch ni accès au stockage. */
(() => {
  'use strict';
  const trigger = document.getElementById('btn-ebook-resources');
  const dialog = document.getElementById('ebook-resources');
  const close = document.getElementById('ebook-resources-close');
  if (!trigger || !dialog || !close) return;

  trigger.addEventListener('click', () => {
    if (!dialog.open) dialog.showModal();
  });
  close.addEventListener('click', () => dialog.close());
  // Ne pas fermer lors d’un clic dans le contenu du panneau.
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (trigger.isConnected && !trigger.closest('[hidden]')) trigger.focus();
  });
})();
