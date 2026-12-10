/**
 * TeachMate Homework — Universal diagram and annotation engine
 * File: homework/diagram_editor.js   (used by homework/authoring.js)
 *
 * Subject independent: it knows nothing about what an image represents.
 * The original image is never modified. Annotations are stored separately with
 * coordinates normalised (0..1) to the original image; line and text sizes are
 * fractions of its longer side. renderFlattened() bakes the learner-visible
 * result (crop, rotation, covers, marks) without teacher-only annotations.
 */
(function (global) {
  'use strict';

  const COLORS = ['#191a23', '#e5383b', '#1d6fe8', '#12924f', '#f08c00', '#8b3fd9', '#b9ff66', '#ffffff'];
  const SYMBOLS = ['°', 'θ', 'α', 'β', 'π', 'Δ', 'Ω', 'µ', 'λ', '±', '×', '÷', '√', '²', '³', '≈', '→', '⇌'];
  const TOOLS = [
    ['select', '↖', 'Select'], ['pan', '✋', 'Pan'], ['erase', '⌫', 'Erase'], ['marker', 'Ⓧ', 'Part marker'],

    ['arrow', '↗', 'Arrow'], ['line', '╱', 'Line'], ['text', 'T', 'Text'],
    ['rect', '▭', 'Box'], ['ellipse', '◯', 'Circle'], ['free', '✎', 'Draw'],
    ['measure', '↔', 'Measure'], ['angle', '∠', 'Angle'], ['cover', '▮', 'Cover'],
    ['crop', '⌗', 'Crop']
  ];
  const HINTS = {
    select: 'Tap a mark to select it. Drag to move it, or drag a round handle to resize.',
    erase: 'Tap or drag across any annotation to erase it. The original image stays untouched.',
    pan: 'Drag to move around. Pinch or use + and − to zoom.',
    marker: 'Drag from the part to where its letter should sit, or tap to place a letter on the part.',
    angle: 'Tap three points: end of one side, the corner, end of the other side.',
    cover: 'Drag a white patch over a printed label you want to hide from learners.',
    crop: 'Drag around the area to keep. The original image is not changed.',
    text: 'Tap where the text should go, then type it below.'
  };

  const clamp = function (v, lo, hi) { return Math.min(hi, Math.max(lo, v)); };
  function uid() {
    return global.crypto && global.crypto.randomUUID ? global.crypto.randomUUID()
      : 'a-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function normalize(diagram) {
    const d = diagram || {};
    return {
      imageId: d.imageId || '',
      imageSize: Number(d.imageSize) || 0,
      width: Number(d.width) || 0,
      height: Number(d.height) || 0,
      rotation: [0, 90, 180, 270].indexOf(d.rotation) >= 0 ? d.rotation : 0,
      crop: d.crop || null,
      annotations: Array.isArray(d.annotations) ? d.annotations : []
    };
  }

  // Next unused marker name: X, Y, Z, then A, B, C ...
  function nextLetter(annotations) {
    const used = new Set(annotations.filter(function (a) { return a.type === 'marker'; }).map(function (a) { return a.text; }));
    const order = 'XYZABCDEFGHJKLMNPQRSTUVW'.split('');
    const free = order.find(function (l) { return !used.has(l); });
    if (free) return free;
    let n = 1;
    while (used.has(String(n))) n++;
    return String(n);
  }

  /* Turns one annotation into drawing primitives in original-image pixels.
     The same primitives drive the on-screen SVG and the flattened canvas. */
  function primitives(a, d) {
    const L = Math.max(d.width, d.height);
    const p = a.pts.map(function (pt) { return [pt[0] * d.width, pt[1] * d.height]; });
    const w = (a.width || 0.005) * L;
    const fs = (a.size || 0.035) * L;
    const color = a.color || '#191a23';
    const out = [];
    const line = function (pts, extra) { out.push(Object.assign({ k: 'path', pts: pts, stroke: color, w: w }, extra)); };
    const label = function (x, y, text) { if (text) out.push({ k: 'text', x: x, y: y, text: text, size: fs, fill: color }); };
    const head = function (from, to) {
      const ang = Math.atan2(to[1] - from[1], to[0] - from[0]);
      const len = Math.max(w * 4, L * 0.018);
      out.push({ k: 'path', fill: color, closed: true, pts: [to,
        [to[0] - len * Math.cos(ang - 0.45), to[1] - len * Math.sin(ang - 0.45)],
        [to[0] - len * Math.cos(ang + 0.45), to[1] - len * Math.sin(ang + 0.45)]] });
    };

    if (a.type === 'line') line(p);
    else if (a.type === 'arrow') { line(p); head(p[0], p[1]); }
    else if (a.type === 'free') line(p);
    else if (a.type === 'measure') {
      const ang = Math.atan2(p[1][1] - p[0][1], p[1][0] - p[0][0]) + Math.PI / 2;
      const t = L * 0.015;
      line(p);
      p.forEach(function (e) { line([[e[0] - t * Math.cos(ang), e[1] - t * Math.sin(ang)], [e[0] + t * Math.cos(ang), e[1] + t * Math.sin(ang)]]); });
      label((p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2, a.text);
    } else if (a.type === 'angle') {
      line(p);
      if (p.length === 3) {
        const v = p[1];
        const a1 = Math.atan2(p[0][1] - v[1], p[0][0] - v[0]);
        let sweep = Math.atan2(p[2][1] - v[1], p[2][0] - v[0]) - a1;
        while (sweep > Math.PI) sweep -= 2 * Math.PI;
        while (sweep < -Math.PI) sweep += 2 * Math.PI;
        const r = Math.min(L * 0.06, Math.hypot(p[0][0] - v[0], p[0][1] - v[1]) * 0.5, Math.hypot(p[2][0] - v[0], p[2][1] - v[1]) * 0.5);
        const arc = [];
        for (let i = 0; i <= 18; i++) arc.push([v[0] + r * Math.cos(a1 + sweep * i / 18), v[1] + r * Math.sin(a1 + sweep * i / 18)]);
        line(arc);
        label(v[0] + (r + fs) * Math.cos(a1 + sweep / 2), v[1] + (r + fs) * Math.sin(a1 + sweep / 2), a.text);
      }
    } else if (a.type === 'rect' || a.type === 'cover' || a.type === 'ellipse') {
      const x = Math.min(p[0][0], p[1][0]), y = Math.min(p[0][1], p[1][1]);
      const rw = Math.abs(p[1][0] - p[0][0]), rh = Math.abs(p[1][1] - p[0][1]);
      if (a.type === 'ellipse') out.push({ k: 'ellipse', cx: x + rw / 2, cy: y + rh / 2, rx: rw / 2, ry: rh / 2, stroke: color, w: w });
      else out.push({ k: 'rect', x: x, y: y, w: rw, h: rh, fill: a.type === 'cover' ? '#ffffff' : null, stroke: a.type === 'cover' ? null : color, sw: w });
    } else if (a.type === 'text') label(p[0][0], p[0][1], a.text);
    else if (a.type === 'marker') {
      const target = p[0], at = p[1];
      const r = fs * Math.max(0.8, String(a.text || '').length * 0.4);
      if (Math.hypot(at[0] - target[0], at[1] - target[1]) > r) {
        line([at, target]);
        out.push({ k: 'ellipse', cx: target[0], cy: target[1], rx: w * 1.6, ry: w * 1.6, fill: color });
      }
      out.push({ k: 'ellipse', cx: at[0], cy: at[1], rx: r, ry: r, fill: '#ffffff', stroke: color, w: w });
      out.push({ k: 'text', x: at[0], y: at[1], text: a.text, size: fs, fill: '#191a23' });
    }
    return out;
  }

  // The visible area of the rotated image, in rotated-image pixels.
  function frame(d) {
    const swap = d.rotation % 180 !== 0;
    const rw = swap ? d.height : d.width, rh = swap ? d.width : d.height;
    const c = d.crop;
    if (!c) return { x: 0, y: 0, w: rw, h: rh };
    const corners = [[c.x, c.y], [c.x + c.w, c.y + c.h]].map(function (pt) { return rotatePoint(pt[0] * d.width, pt[1] * d.height, d); });
    return {
      x: Math.min(corners[0][0], corners[1][0]), y: Math.min(corners[0][1], corners[1][1]),
      w: Math.abs(corners[1][0] - corners[0][0]), h: Math.abs(corners[1][1] - corners[0][1])
    };
  }
  function rotatePoint(x, y, d) {
    if (d.rotation === 90) return [d.height - y, x];
    if (d.rotation === 180) return [d.width - x, d.height - y];
    if (d.rotation === 270) return [y, d.width - x];
    return [x, y];
  }
  function rotationTransform(d) {
    if (d.rotation === 90) return 'translate(' + d.height + ' 0) rotate(90)';
    if (d.rotation === 180) return 'translate(' + d.width + ' ' + d.height + ') rotate(180)';
    if (d.rotation === 270) return 'translate(0 ' + d.width + ') rotate(270)';
    return '';
  }

  function loadImage(blob) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('This image could not be read.')); };
      img.src = url;
    });
  }

  // Learner-safe PNG: teacher-only marks excluded, covered and cropped content removed from the pixels.
  function renderFlattened(blob, diagram, maxSide) {
    const d = normalize(diagram);
    return loadImage(blob).then(function (img) {
      const f = frame(d);
      const scale = Math.min(1, (maxSide || 1600) / Math.max(f.w, f.h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(f.w * scale));
      canvas.height = Math.max(1, Math.round(f.h * scale));
      const c = canvas.getContext('2d');
      c.fillStyle = '#fff';
      c.fillRect(0, 0, canvas.width, canvas.height);
      c.scale(scale, scale);
      c.translate(-f.x, -f.y);
      if (d.rotation === 90) { c.translate(d.height, 0); c.rotate(Math.PI / 2); }
      else if (d.rotation === 180) { c.translate(d.width, d.height); c.rotate(Math.PI); }
      else if (d.rotation === 270) { c.translate(0, d.width); c.rotate(-Math.PI / 2); }
      c.drawImage(img, 0, 0, d.width, d.height);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      d.annotations.filter(function (a) { return !a.teacherOnly; }).forEach(function (a) {
        primitives(a, d).forEach(function (s) {
          c.beginPath();
          if (s.k === 'text') {
            c.save();
            c.translate(s.x, s.y);
            c.rotate(-d.rotation * Math.PI / 180);
            c.font = '700 ' + s.size + 'px sans-serif';
            c.textAlign = 'center';
            c.textBaseline = 'middle';
            c.lineWidth = s.size * 0.18;
            c.strokeStyle = s.fill === '#ffffff' ? '#191a23' : '#ffffff';
            c.strokeText(s.text, 0, 0);
            c.fillStyle = s.fill;
            c.fillText(s.text, 0, 0);
            c.restore();
            return;
          }
          if (s.k === 'path') {
            s.pts.forEach(function (pt, i) { if (i) c.lineTo(pt[0], pt[1]); else c.moveTo(pt[0], pt[1]); });
            if (s.closed) c.closePath();
          } else if (s.k === 'ellipse') c.ellipse(s.cx, s.cy, s.rx, s.ry, 0, 0, Math.PI * 2);
          else c.rect(s.x, s.y, s.w, s.h);
          if (s.fill) { c.fillStyle = s.fill; c.fill(); }
          if (s.stroke) { c.strokeStyle = s.stroke; c.lineWidth = s.k === 'rect' ? s.sw : s.w; c.stroke(); }
        });
      });
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (out) { if (out) resolve(out); else reject(new Error('Could not prepare the diagram.')); }, 'image/png');
      });
    });
  }

  /* ── Learner-facing description (used by data.js when publishing) ─────
     Contains only what a learner may see: no teacher-only marks, no editor
     ids, and no covers (covers are burned into the base image instead). */
  function learnerDiagram(diagram) {
    const d = normalize(diagram);
    return {
      schema: 1, imageId: d.imageId, width: d.width, height: d.height, rotation: d.rotation, crop: d.crop,
      annotations: d.annotations.filter(function (a) { return !a.teacherOnly && a.type !== 'cover'; }).map(function (a, i) {
        return { id: 'a' + (i + 1), type: a.type, pts: a.pts, color: a.color, width: a.width, size: a.size, text: a.text || '' };
      })
    };
  }

  // Cropped-out areas and covered labels must not travel inside the learner's image.
  function needsRedaction(diagram) {
    const d = normalize(diagram);
    return !!d.crop || d.annotations.some(function (a) { return a.type === 'cover'; });
  }

  // Same picture, same proportions, with covers and cropped-out areas painted white.
  function redactedBase(blob, diagram, maxSide) {
    const d = normalize(diagram);
    return loadImage(blob).then(function (img) {
      const scale = Math.min(1, (maxSide || 3000) / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const c = canvas.getContext('2d');
      c.drawImage(img, 0, 0, canvas.width, canvas.height);
      c.fillStyle = '#ffffff';
      const W = canvas.width, H = canvas.height;
      if (d.crop) {
        const x = d.crop.x * W, y = d.crop.y * H, w = d.crop.w * W, h = d.crop.h * H;
        c.fillRect(0, 0, W, y); c.fillRect(0, y + h, W, H - y - h);
        c.fillRect(0, y, x, h); c.fillRect(x + w, y, W - x - w, h);
      }
      d.annotations.filter(function (a) { return a.type === 'cover'; }).forEach(function (a) {
        c.fillRect(Math.min(a.pts[0][0], a.pts[1][0]) * W, Math.min(a.pts[0][1], a.pts[1][1]) * H, Math.abs(a.pts[1][0] - a.pts[0][0]) * W, Math.abs(a.pts[1][1] - a.pts[0][1]) * H);
      });
      const type = /^image\/(jpeg|webp)$/.test(blob.type) ? blob.type : 'image/png';
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (out) { if (out) resolve(out); else reject(new Error('Could not prepare the diagram image.')); }, type, 0.92);
      });
    });
  }

  function create(React) {
    const h = React.createElement;
    const useState = React.useState, useEffect = React.useEffect, useRef = React.useRef;

    function Shape(s, key, rotation) {
      if (s.k === 'text') {
        return h('text', {
          key: key, x: s.x, y: s.y, fontSize: s.size, fill: s.fill, fontWeight: 700, fontFamily: 'sans-serif',
          textAnchor: 'middle', dominantBaseline: 'central', paintOrder: 'stroke',
          stroke: s.fill === '#ffffff' ? '#191a23' : '#ffffff', strokeWidth: s.size * 0.18,
          transform: rotation ? 'rotate(' + (-rotation) + ' ' + s.x + ' ' + s.y + ')' : undefined
        }, s.text);
      }
      const common = { key: key, fill: s.fill || 'none', stroke: s.stroke || 'none', strokeWidth: s.k === 'rect' ? s.sw : s.w, strokeLinecap: 'round', strokeLinejoin: 'round' };
      if (s.k === 'ellipse') return h('ellipse', Object.assign(common, { cx: s.cx, cy: s.cy, rx: s.rx, ry: s.ry }));
      if (s.k === 'rect') return h('rect', Object.assign(common, { x: s.x, y: s.y, width: s.w, height: s.h }));
      return h('path', Object.assign(common, { d: s.pts.map(function (pt, i) { return (i ? 'L' : 'M') + pt[0] + ' ' + pt[1]; }).join('') + (s.closed ? 'Z' : '') }));
    }

    // Hides everything outside the crop, even where the screen is a different shape.
    let clipCount = 0;
    function useClip(f) {
      const id = React.useState(function () { return 'tmd-clip-' + (++clipCount) + '-' + uid(); })[0];
      return {
        url: 'url(#' + id + ')',
        def: h('clipPath', { id: id }, h('rect', { x: f.x, y: f.y, width: f.w, height: f.h }))
      };
    }

    function useObjectUrl(blob) {
      const [url, setUrl] = useState('');
      useEffect(function () {
        if (!blob) { setUrl(''); return undefined; }
        const next = URL.createObjectURL(blob);
        setUrl(next);
        return function () { URL.revokeObjectURL(next); };
      }, [blob]);
      return url;
    }

    // Read-only teacher view of a diagram (includes teacher-only marks).
    function Figure(props) {
      const d = normalize(props.diagram);
      const url = useObjectUrl(props.blob);
      const clip = useClip(frame(d));
      if (!url || !d.width) return h('div', { className: 'tmd-missing' }, 'Image not available on this device.');
      const f = frame(d);
      return h('svg', { className: 'tmd-figure', viewBox: [f.x, f.y, f.w, f.h].join(' '), role: 'img', 'aria-label': props.alt || 'Diagram' },
        clip.def,
        h('g', { clipPath: clip.url },
          h('g', { transform: rotationTransform(d) },
            h('image', { href: url, width: d.width, height: d.height, preserveAspectRatio: 'none' }),
            d.annotations.map(function (a) {
              return h('g', { key: a.id }, primitives(a, d).map(function (s, i) { return Shape(s, i, d.rotation); }));
            })
          )
        )
      );
    }

    function Editor(props) {
      const [d, setD] = useState(function () { return normalize(props.diagram); });
      const [tool, setTool] = useState(props.initialTool || 'select');
      const [selected, setSelected] = useState('');
      const [style, setStyle] = useState({ color: '#191a23', width: 0.005, size: 0.035 });
      const [view, setView] = useState({ z: 1, dx: 0, dy: 0 });
      const [past, setPast] = useState([]);
      const [future, setFuture] = useState([]);
      const [draft, setDraft] = useState(null);
      const url = useObjectUrl(props.blob);
      const svgRef = useRef(null), layerRef = useRef(null), gesture = useRef(null), pointers = useRef(new Map()), rootRef = useRef(null);
      const live = useRef(d);
      live.current = d;

      useEffect(function () { if (rootRef.current) rootRef.current.focus(); }, []);

      function commit(next, before) {
        const previous = before || live.current;
        setPast(function (list) { return list.concat(previous).slice(-60); });
        setFuture([]);
        live.current = next;
        setD(next);
        props.onChange(next);
      }
      function show(next) { live.current = next; setD(next); }
      function undo() {
        if (!past.length) return;
        const prev = past[past.length - 1];
        setPast(past.slice(0, -1));
        setFuture(future.concat(live.current));
        show(prev); props.onChange(prev); setDraft(null);
      }
      function redo() {
        if (!future.length) return;
        const next = future[future.length - 1];
        setFuture(future.slice(0, -1));
        setPast(past.concat(live.current));
        show(next); props.onChange(next);
      }
      const withAnnotations = function (list) { return Object.assign({}, live.current, { annotations: list }); };
      const current = d.annotations.find(function (a) { return a.id === selected; });

      function patchSelected(patch) {
        if (!current) return;
        commit(withAnnotations(d.annotations.map(function (a) { return a.id === selected ? Object.assign({}, a, patch) : a; })));
      }
      function removeSelected() {
        if (!current) return;
        commit(withAnnotations(d.annotations.filter(function (a) { return a.id !== selected; })));
        setSelected('');
      }
      function eraseAt(e, gestureState, directTarget) {
        const element = directTarget || (document.elementFromPoint ? document.elementFromPoint(e.clientX, e.clientY) : e.target);
        const hit = element && element.closest ? element.closest('[data-ann]') : null;
        const id = hit && hit.getAttribute('data-ann');
        if (!id || gestureState.erased.has(id)) return;
        const annotations = live.current.annotations;
        if (!annotations.some(function (a) { return a.id === id; })) return;
        gestureState.erased.add(id);
        gestureState.changed = true;
        show(withAnnotations(annotations.filter(function (a) { return a.id !== id; })));
        if (selected === id) setSelected('');
      }
      function add(annotation) {
        const a = Object.assign({ id: uid(), color: style.color, width: style.width, size: style.size, text: '' }, annotation);
        commit(withAnnotations(live.current.annotations.concat(a)));
        setSelected(a.id);
      }

      // Screen position -> normalised coordinates of the original image.
      function toImage(e) {
        const m = layerRef.current.getScreenCTM();
        if (!m) return [0, 0];
        const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
        return [clamp(pt.x / d.width, 0, 1), clamp(pt.y / d.height, 0, 1)];
      }
      function unitsPerPixel() {
        const m = layerRef.current && layerRef.current.getScreenCTM();
        return m ? 1 / (Math.hypot(m.a, m.b) || 1) : 1;
      }

      function down(e) {
        e.preventDefault();
        try { svgRef.current.setPointerCapture(e.pointerId); } catch (err) { /* pointer already released */ }
        pointers.current.set(e.pointerId, [e.clientX, e.clientY]);
        if (pointers.current.size === 2) {
          const pts = Array.from(pointers.current.values());
          if (gesture.current && gesture.current.before) show(gesture.current.before);
          setDraft(null);
          gesture.current = { kind: 'pinch', dist: Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]), z: view.z };
          return;
        }
        const point = toImage(e);
        const target = e.target.closest ? e.target.closest('[data-ann],[data-handle]') : null;
        const handle = target && target.getAttribute('data-handle');
        if (handle !== null && handle !== undefined && current) {
          gesture.current = { kind: 'handle', index: Number(handle), id: current.id, before: d, original: current };
        } else if (tool === 'erase') {
          gesture.current = { kind: 'erase', before: d, erased: new Set(), changed: false };
          eraseAt(e, gesture.current, target);
        } else if (tool === 'select') {
          const id = target ? target.getAttribute('data-ann') : '';
          setSelected(id || '');
          gesture.current = id ? { kind: 'move', id: id, start: point, before: d, original: d.annotations.find(function (a) { return a.id === id; }) }
            : { kind: 'pan', x: e.clientX, y: e.clientY, view: view };
        } else if (tool === 'pan') gesture.current = { kind: 'pan', x: e.clientX, y: e.clientY, view: view };
        else if (tool === 'text') gesture.current = { kind: 'text', point: point };
        else if (tool === 'angle') gesture.current = { kind: 'angle', point: point };
        else {
          gesture.current = { kind: 'create', start: point };
          setDraft({ type: tool, pts: [point, point], color: style.color, width: style.width, size: style.size, text: tool === 'marker' ? nextLetter(d.annotations) : '' });
        }
      }

      function move(e) {
        if (!pointers.current.has(e.pointerId)) return;
        pointers.current.set(e.pointerId, [e.clientX, e.clientY]);
        const g = gesture.current;
        if (!g) return;
        if (g.kind === 'pinch') {
          const pts = Array.from(pointers.current.values());
          if (pts.length === 2) {
            const dist = Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]);
            setView(function (v) { return Object.assign({}, v, { z: clamp(g.z * dist / (g.dist || 1), 1, 8) }); });
          }
          return;
        }
        if (g.kind === 'erase') { eraseAt(e, g); return; }
        if (g.kind === 'pan') {
          const u = unitsPerPixel();
          setView({ z: g.view.z, dx: g.view.dx - (e.clientX - g.x) * u, dy: g.view.dy - (e.clientY - g.y) * u });
          return;
        }
        const point = toImage(e);
        if (g.kind === 'create') {
          setDraft(function (cur) {
            if (!cur) return cur;
            if (cur.type === 'free') return Object.assign({}, cur, { pts: cur.pts.concat([point]) });
            if (cur.type === 'marker') return Object.assign({}, cur, { pts: [g.start, point] });
            return Object.assign({}, cur, { pts: [g.start, point] });
          });
          return;
        }
        if (g.kind !== 'move' && g.kind !== 'handle') return;
        const o = g.original;
        let pts;
        if (g.kind === 'move') {
          const xs = o.pts.map(function (p) { return p[0]; }), ys = o.pts.map(function (p) { return p[1]; });
          const dx = clamp(point[0] - g.start[0], -Math.min.apply(null, xs), 1 - Math.max.apply(null, xs));
          const dy = clamp(point[1] - g.start[1], -Math.min.apply(null, ys), 1 - Math.max.apply(null, ys));
          pts = o.pts.map(function (p) { return [p[0] + dx, p[1] + dy]; });
        } else if (o.type === 'free') {
          // single handle: scale the stroke from its top-left corner
          const xs = o.pts.map(function (p) { return p[0]; }), ys = o.pts.map(function (p) { return p[1]; });
          const x0 = Math.min.apply(null, xs), y0 = Math.min.apply(null, ys);
          const sx = Math.max(0.05, (point[0] - x0) / ((Math.max.apply(null, xs) - x0) || 1));
          const sy = Math.max(0.05, (point[1] - y0) / ((Math.max.apply(null, ys) - y0) || 1));
          pts = o.pts.map(function (p) { return [clamp(x0 + (p[0] - x0) * sx, 0, 1), clamp(y0 + (p[1] - y0) * sy, 0, 1)]; });
        } else pts = o.pts.map(function (p, i) { return i === g.index ? point : p; });
        g.changed = true;
        show(withAnnotations(live.current.annotations.map(function (a) { return a.id === g.id ? Object.assign({}, a, { pts: pts }) : a; })));
      }

      function up(e) {
        pointers.current.delete(e.pointerId);
        const g = gesture.current;
        if (!g) return;
        if (g.kind === 'pinch') { if (!pointers.current.size) gesture.current = null; return; }
        gesture.current = null;
        if (e.type === 'pointercancel') { if (g.before) show(g.before); setDraft(null); return; }
        if ((g.kind === 'move' || g.kind === 'handle') && g.changed) commit(live.current, g.before);
        else if (g.kind === 'erase' && g.changed) commit(live.current, g.before);
        else if (g.kind === 'text') { add({ type: 'text', pts: [g.point], text: 'Text' }); setTool('select'); }
        else if (g.kind === 'angle') {
          const pts = (draft && draft.type === 'angle' ? draft.pts : []).concat([g.point]);
          if (pts.length === 3) { setDraft(null); add({ type: 'angle', pts: pts }); }
          else setDraft({ type: 'angle', pts: pts, color: style.color, width: style.width, size: style.size });
        } else if (g.kind === 'create' && draft) {
          const a = draft.pts[0], b = draft.pts[draft.pts.length - 1];
          const tiny = Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;
          setDraft(null);
          if (draft.type === 'crop') {
            if (!tiny) {
              commit(Object.assign({}, live.current, { crop: { x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(a[0] - b[0]), h: Math.abs(a[1] - b[1]) } }));
              setView({ z: 1, dx: 0, dy: 0 });
              setTool('select');
            }
          } else if (draft.type === 'marker') add({ type: 'marker', pts: tiny ? [a, a] : [a, b], text: draft.text });
          else if (draft.type === 'free') { if (draft.pts.length > 2) add({ type: 'free', pts: draft.pts }); }
          else if (!tiny) add({ type: draft.type, pts: [a, b] });
        }
      }

      function zoom(factor) { setView(function (v) { return Object.assign({}, v, { z: clamp(v.z * factor, 1, 8) }); }); }
      function rotate() {
        commit(Object.assign({}, d, { rotation: (d.rotation + 90) % 360 }));
        setView({ z: 1, dx: 0, dy: 0 });
      }

      function keys(e) {
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName);
        if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); if (selected || draft) { setSelected(''); setDraft(null); } else props.onClose(); return; }
        if (typing) return;
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
        else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
        else if ((e.key === 'Delete' || e.key === 'Backspace') && current) { e.preventDefault(); removeSelected(); }
        else if (current && /^Arrow/.test(e.key)) {
          e.preventDefault();
          const step = e.shiftKey ? 0.02 : 0.004;
          const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
          const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
          patchSelected({ pts: current.pts.map(function (p) { return [clamp(p[0] + dx, 0, 1), clamp(p[1] + dy, 0, 1)]; }) });
        }
      }

      const f = frame(d);
      const clip = useClip(f);
      const vw = f.w / view.z, vh = f.h / view.z;
      const vx = clamp(f.x + (f.w - vw) / 2 + view.dx, f.x, f.x + f.w - vw);
      const vy = clamp(f.y + (f.h - vh) / 2 + view.dy, f.y, f.y + f.h - vh);
      const u = unitsPerPixel();

      let handles = [];
      if (current) {
        if (current.type === 'free') handles = [[Math.max.apply(null, current.pts.map(function (p) { return p[0]; })), Math.max.apply(null, current.pts.map(function (p) { return p[1]; }))]];
        else handles = current.pts;
      }

      const btn = function (label, onClick, extra) {
        return h('button', Object.assign({ type: 'button', className: 'tmd-btn', onClick: onClick }, extra), label);
      };
      const styleValue = current || style;
      const setStyleValue = function (patch) { setStyle(Object.assign({}, style, patch)); if (current) patchSelected(patch); };
      const hasText = current && ['text', 'marker', 'measure', 'angle'].indexOf(current.type) >= 0;

      return h('div', { className: 'tmd', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Diagram editor', tabIndex: -1, ref: rootRef, onKeyDown: keys },
        h('div', { className: 'tmd-top' },
          h('strong', null, 'Diagram editor'),
          h('div', { className: 'tmd-top-actions' },
            btn('↶', undo, { disabled: !past.length, title: 'Undo', 'aria-label': 'Undo' }),
            btn('↷', redo, { disabled: !future.length, title: 'Redo', 'aria-label': 'Redo' }),
            btn('⟳', rotate, { title: 'Rotate', 'aria-label': 'Rotate 90 degrees' }),
            btn('−', function () { zoom(1 / 1.4); }, { title: 'Zoom out', 'aria-label': 'Zoom out' }),
            btn('+', function () { zoom(1.4); }, { title: 'Zoom in', 'aria-label': 'Zoom in' }),
            btn('Done', props.onClose, { className: 'tmd-btn tmd-done' })
          )
        ),
        h('div', { className: 'tmd-tools', role: 'toolbar', 'aria-label': 'Drawing tools' },
          TOOLS.map(function (t) {
            return h('button', {
              key: t[0], type: 'button', className: 'tmd-tool' + (tool === t[0] ? ' is-active' : ''), 'aria-pressed': tool === t[0],
              onClick: function () { setTool(t[0]); setDraft(null); if (t[0] !== 'select') setSelected(''); }
            }, h('span', { 'aria-hidden': true }, t[1]), h('small', null, t[2]));
          })
        ),
        h('div', { className: 'tmd-stage' },
          url && d.width ? h('svg', {
            ref: svgRef, viewBox: [vx, vy, vw, vh].join(' '), className: 'tmd-canvas tmd-tool-' + tool,
            onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: up,
            onWheel: function (e) { zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); }
          },
            clip.def,
            h('g', { clipPath: clip.url }, h('g', { ref: layerRef, transform: rotationTransform(d) },
              h('image', { href: url, width: d.width, height: d.height, preserveAspectRatio: 'none' }),
              d.annotations.map(function (a) {
                const shapes = primitives(a, d);
                return h('g', { key: a.id, 'data-ann': a.id, opacity: a.teacherOnly ? 0.55 : 1 },
                  // wide invisible targets so thin lines are easy to touch
                  shapes.filter(function (s) { return s.k !== 'text'; }).map(function (s, i) {
                    return Shape(Object.assign({}, s, { stroke: 'transparent', fill: a.type === 'cover' ? 'transparent' : null, w: 26 * u, sw: 26 * u }), 'hit' + i, d.rotation);
                  }),
                  shapes.map(function (s, i) { return Shape(s, i, d.rotation); }),
                  a.type === 'cover' ? h('rect', Object.assign({ x: Math.min(a.pts[0][0], a.pts[1][0]) * d.width, y: Math.min(a.pts[0][1], a.pts[1][1]) * d.height, width: Math.abs(a.pts[1][0] - a.pts[0][0]) * d.width, height: Math.abs(a.pts[1][1] - a.pts[0][1]) * d.height }, { fill: 'none', stroke: '#9aa0ac', strokeWidth: u, strokeDasharray: 4 * u })) : null
                );
              }),
              draft ? h('g', { opacity: 0.8, pointerEvents: 'none' },
                (draft.type === 'crop' ? primitives(Object.assign({}, draft, { type: 'rect' }), d) : primitives(draft, d)).map(function (s, i) { return Shape(s, i, d.rotation); }),
                draft.type === 'angle' ? draft.pts.map(function (p, i) { return h('circle', { key: 'p' + i, cx: p[0] * d.width, cy: p[1] * d.height, r: 5 * u, fill: draft.color }); }) : null
              ) : null,
              handles.map(function (p, i) {
                return h('g', { key: 'h' + i, 'data-handle': i, className: 'tmd-handle' },
                  h('circle', { cx: p[0] * d.width, cy: p[1] * d.height, r: 20 * u, fill: 'transparent' }),
                  h('circle', { cx: p[0] * d.width, cy: p[1] * d.height, r: 8 * u, fill: '#b9ff66', stroke: '#191a23', strokeWidth: 2 * u })
                );
              })
            ))
          ) : h('p', { className: 'tmd-missing' }, 'Loading image…')
        ),
        h('div', { className: 'tmd-props' },
          h('p', { className: 'tmd-hint' }, current ? 'Selected: ' + (TOOLS.find(function (t) { return t[0] === current.type; }) || [0, 0, current.type])[2] : (HINTS[tool] || 'Drag on the image to draw.')),
          hasText ? h('div', { className: 'tmd-text-row' },
            h('input', {
              type: 'text', maxLength: current.type === 'marker' ? 6 : 120, value: current.text || '', 'aria-label': 'Annotation text',
              placeholder: current.type === 'measure' ? 'e.g. 5 cm (optional)' : current.type === 'angle' ? 'e.g. θ or 40° (optional)' : 'Type here',
              onFocus: function (e) { e.target.select(); },
              onChange: function (e) { patchSelected({ text: e.target.value }); }
            }),
            h('div', { className: 'tmd-symbols' }, SYMBOLS.map(function (s) {
              return btn(s, function () { patchSelected({ text: (current.text || '') + s }); }, { key: s });
            }))
          ) : null,
          h('div', { className: 'tmd-style-row' },
            h('div', { className: 'tmd-colors' }, COLORS.map(function (c) {
              return h('button', { key: c, type: 'button', className: 'tmd-color' + (styleValue.color === c ? ' is-active' : ''), style: { background: c }, 'aria-label': 'Colour ' + c, onClick: function () { setStyleValue({ color: c }); } });
            })),
            h('label', null, 'Line', h('input', { type: 'range', min: 0.002, max: 0.02, step: 0.001, value: styleValue.width, onChange: function (e) { setStyleValue({ width: Number(e.target.value) }); } })),
            h('label', null, 'Text', h('input', { type: 'range', min: 0.015, max: 0.1, step: 0.005, value: styleValue.size, onChange: function (e) { setStyleValue({ size: Number(e.target.value) }); } })),
            current ? btn(current.teacherOnly ? 'Teacher only ✓' : 'Visible to learners', function () { patchSelected({ teacherOnly: !current.teacherOnly }); }, { disabled: current.type === 'cover' || current.type === 'marker' }) : null,
            current ? btn('Delete', removeSelected, { className: 'tmd-btn tmd-delete' }) : null,
            d.crop ? btn('Remove crop', function () { commit(Object.assign({}, d, { crop: null })); setView({ z: 1, dx: 0, dy: 0 }); }) : null
          )
        )
      );
    }

    return { Editor: Editor, Figure: Figure, useObjectUrl: useObjectUrl };
  }

  global.TeachMateDiagramEditor = Object.freeze({
    version: '1.0.0',
    create: create,
    normalize: normalize,
    nextLetter: nextLetter,
    loadImage: loadImage,
    renderFlattened: renderFlattened,
    learnerDiagram: learnerDiagram,
    needsRedaction: needsRedaction,
    redactedBase: redactedBase
  });
})(window);
