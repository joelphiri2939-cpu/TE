/*!
 * TeachMate Past Paper viewer        homework/paper/paper-viewer.js        Version 1.0.0
 *
 * Shows an uploaded examination paper (PDF, photo or scan) exactly as it was uploaded: the original file is
 * never converted to text, so layout, mathematics and diagrams are kept. Shared by TeachMate (teacher) and
 * TeachMate Office (student).
 *
 *   TMPaper.open({ blob, name, type, title, questions: ['1(a)', '3(a)'], onClose })
 *
 * PDF pages are drawn with PDF.js (vendored in ./vendor, works offline, no scripts from the PDF are run) and only
 * the pages near the screen are kept in memory, so large papers stay usable on small Android phones.
 * Photos and scans open as images with zoom.
 */
(function (global) {
  'use strict';
  if (global.TMPaper && global.TMPaper.version) return;

  var doc = global.document;
  var base = (function () {
    try { var s = doc.currentScript && doc.currentScript.src; return s ? s.slice(0, s.lastIndexOf('/') + 1) : ''; } catch (e) { return ''; }
  })();

  var pdfPromise = null;
  function loadPdfJs() {
    if (global.pdfjsLib) return Promise.resolve(global.pdfjsLib);
    if (pdfPromise) return pdfPromise;
    pdfPromise = new Promise(function (resolve, reject) {
      var s = doc.createElement('script');
      s.src = base + 'Vendor/pdf.min.js'; s.async = true;
      s.onload = function () {
        if (!global.pdfjsLib) { reject(new Error('PDF viewer missing')); return; }
        global.pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'Vendor/pdf.worker.min.js';
        resolve(global.pdfjsLib);
      };
      s.onerror = function () { pdfPromise = null; reject(new Error('The PDF viewer could not be loaded.')); };
      doc.head.appendChild(s);
    });
    return pdfPromise;
  }

  function el(tag, attrs, kids) {
    var n = doc.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      var v = attrs[k];
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v;
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
    });
    (kids || []).forEach(function (c) { if (c) n.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); });
    return n;
  }

  var styled = false;
  function ensureStyles() {
    if (styled || !base) return; styled = true;
    var l = doc.createElement('link'); l.rel = 'stylesheet'; l.href = base + 'paper-viewer.css'; doc.head.appendChild(l);
  }

  function open(options) {
    options = options || {};
    ensureStyles();
    var blob = options.blob, type = String(options.type || (blob && blob.type) || '');
    var isPdf = /pdf/i.test(type) || /\.pdf$/i.test(options.name || '');
    var objectUrl = blob ? global.URL.createObjectURL(blob) : '';
    var zoom = 1, destroyed = false, pdf = null, pages = [], observer = null;
    var previouslyFocused = doc.activeElement;

    var pageLabel = el('span', { class: 'tmp-page', 'aria-live': 'polite', text: '' });
    var scroller = el('div', { class: 'tmp-scroll', tabindex: '0' });
    var stage = el('div', { class: 'tmp-stage' });
    scroller.appendChild(stage);
    var status = el('p', { class: 'tmp-status', text: 'Opening the paper…' });
    stage.appendChild(status);

    function setZoom(z) {
      zoom = Math.max(0.6, Math.min(3, z));
      zoomLabel.textContent = Math.round(zoom * 100) + '%';
      if (isPdf) relayout(); else if (img) img.style.width = (zoom * 100) + '%';
    }
    var zoomLabel = el('span', { class: 'tmp-zoom', text: '100%' });
    var head = el('div', { class: 'tmp-head' }, [
      el('strong', { class: 'tmp-title', text: options.title || options.name || 'Past paper' }),
      pageLabel,
      el('div', { class: 'tmp-tools' }, [
        el('button', { type: 'button', 'aria-label': 'Zoom out', text: '−', onclick: function () { setZoom(zoom - 0.25); } }),
        zoomLabel,
        el('button', { type: 'button', 'aria-label': 'Zoom in', text: '+', onclick: function () { setZoom(zoom + 0.25); } }),
        el('button', { type: 'button', 'aria-label': 'Back to answers', class: 'tmp-close', text: '×', onclick: close })
      ])]);
    var foot = null;
    if (options.questions && options.questions.length) {
      foot = el('div', { class: 'tmp-foot' }, [el('span', { class: 'tmp-foot-label', text: 'Answer:' })].concat(options.questions.map(function (q) { return el('span', { class: 'tmp-chip', text: String(q) }); })));
    }
    var back = el('div', { class: 'tmp-back', role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title || 'Past paper' }, [head, scroller, foot]);
    doc.body.appendChild(back);
    doc.body.classList.add('tmp-open');

    function onKey(e) { if (e.key === 'Escape') close(); }
    doc.addEventListener('keydown', onKey, true);

    function close() {
      if (destroyed) return; destroyed = true;
      doc.removeEventListener('keydown', onKey, true);
      if (observer) observer.disconnect();
      try { if (pdf) pdf.destroy(); } catch (e) { /* ignore */ }
      if (objectUrl) global.URL.revokeObjectURL(objectUrl);
      if (back.parentNode) back.parentNode.removeChild(back);
      doc.body.classList.remove('tmp-open');
      if (options.onClose) options.onClose({ scrollTop: scroller.scrollTop });
      try { previouslyFocused && previouslyFocused.focus && previouslyFocused.focus(); } catch (e) { /* ignore */ }
    }

    function failed(message) {
      status.textContent = message || 'This paper could not be opened here.';
      if (objectUrl) stage.appendChild(el('a', { class: 'tmp-download', href: objectUrl, download: options.name || 'paper', text: 'Download the paper instead' }));
    }

    var img = null;
    if (!blob) failed('The paper is not available.');
    else if (!isPdf) {
      img = el('img', { class: 'tmp-img', alt: options.title || 'Past paper', src: objectUrl });
      img.onload = function () { status.remove(); pageLabel.textContent = ''; if (Number.isFinite(Number(options.scrollTop))) scroller.scrollTop = Math.max(0, Number(options.scrollTop)); };
      img.onerror = function () { img.remove(); failed('This file is not a picture the app can show.'); };
      stage.appendChild(img);
    } else {
      loadPdfJs().then(function (lib) {
        return blob.arrayBuffer().then(function (buf) { return lib.getDocument({ data: buf, isEvalSupported: false, enableXfa: false, disableFontFace: false }).promise; });
      }).then(function (loaded) {
        if (destroyed) { loaded.destroy(); return; }
        pdf = loaded; status.remove();
        if (loaded.numPages > 300) {
          loaded.destroy();
          throw new Error('This PDF has more than 300 pages. Ask your teacher to upload only the required paper.');
        }
        var prepared = Promise.resolve();
        for (let pageNumber = 1; pageNumber <= loaded.numPages; pageNumber++) {
          prepared = prepared.then(function () {
            return loaded.getPage(pageNumber).then(function (page) {
              var viewport = page.getViewport({ scale: 1 });
              var holder = el('div', { class: 'tmp-pagebox', 'data-page': String(pageNumber) });
              var canvas = el('canvas', { class: 'tmp-canvas', 'aria-label': 'Page ' + pageNumber + ' of ' + loaded.numPages });
              holder.appendChild(canvas); stage.appendChild(holder);
              pages.push({ n: pageNumber, holder: holder, canvas: canvas, ratio: viewport.height / viewport.width, rendered: 0, busy: false });
              if (page.cleanup) page.cleanup();
            });
          });
        }
        return prepared.then(function () {
          pageLabel.textContent = '1 / ' + loaded.numPages;
          observer = new global.IntersectionObserver(onVisible, { root: scroller, rootMargin: '900px 0px' });
          pages.forEach(function (p) { observer.observe(p.holder); });
          relayout();
          scroller.addEventListener('scroll', trackPage, { passive: true });
          if (Number.isFinite(Number(options.scrollTop))) scroller.scrollTop = Math.max(0, Number(options.scrollTop));
        });
      }).catch(function (e) { if (!destroyed) { var message = e && /password/i.test(e.message || '') ? 'This PDF is password protected.' : e && /more than 300 pages/i.test(e.message || '') ? e.message : 'This PDF could not be opened.'; failed(message); } });
    }

    function width() { return Math.max(260, (scroller.clientWidth || 360) - 16); }
    function relayout() {
      if (!pdf) return;
      var w = width() * zoom;
      pages.forEach(function (p) { p.holder.style.width = w + 'px'; p.holder.style.height = (w * p.ratio) + 'px'; p.rendered = 0; if (p.visible) draw(p); else p.canvas.width = 0; });
    }
    function onVisible(entries) {
      entries.forEach(function (en) {
        var p = pages[Number(en.target.getAttribute('data-page')) - 1];
        p.visible = en.isIntersecting;
        if (en.isIntersecting) draw(p); else { p.canvas.width = 0; p.canvas.height = 0; p.rendered = 0; }   // free memory far from the screen
      });
    }
    function draw(p) {
      var w = width() * zoom;
      if (p.busy || p.rendered === w || destroyed) return;
      p.busy = true;
      pdf.getPage(p.n).then(function (page) {
        var dpr = Math.min(global.devicePixelRatio || 1, 2);
        var vp0 = page.getViewport({ scale: 1 });
        var scale = (w / vp0.width) * dpr;
        var vp = page.getViewport({ scale: scale });
        p.canvas.width = Math.floor(vp.width); p.canvas.height = Math.floor(vp.height);
        p.canvas.style.width = '100%'; p.canvas.style.height = '100%';
        return page.render({ canvasContext: p.canvas.getContext('2d'), viewport: vp }).promise.then(function () { p.rendered = w; });
      }).catch(function () { /* a page that cannot be drawn stays blank */ }).then(function () { p.busy = false; if (p.visible && p.rendered !== w) draw(p); });
    }
    function trackPage() {
      if (!pdf) return;
      var mid = scroller.scrollTop + scroller.clientHeight / 3, current = 1;
      for (var i = 0; i < pages.length; i++) { if (pages[i].holder.offsetTop <= mid) current = pages[i].n; else break; }
      pageLabel.textContent = current + ' / ' + pdf.numPages;
    }
    global.setTimeout(function () { try { scroller.focus(); } catch (e) { /* ignore */ } }, 50);
    return { close: close };
  }

  var api = { version: '1.0.0', open: open };
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.TMPaper = api;
  try { global.dispatchEvent(new global.Event('tmpaper-ready')); } catch (e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : globalThis);
