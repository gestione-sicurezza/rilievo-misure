'use strict';
/* Rilievo Misure — PWA per rilievi con video, foto e AR, esporta DXF per AutoCAD. */

// ---------------------------------------------------------------- utilità
const $ = s => document.querySelector(s);
const UNIT = { m: 1, cm: 100, mm: 1000 };
const state = {
  unit: localStorage.getItem('unit') || 'cm',
  project: localStorage.getItem('project') || 'Cantiere 1',
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const parseNum = s => { const v = parseFloat(String(s || '').replace(',', '.')); return isFinite(v) && v > 0 ? v : null; };
const pad = n => String(n).padStart(2, '0');
const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fmtTime = s => `${pad(Math.floor(s / 60))}:${pad(Math.floor(s % 60))}`;
const itNum = (v, dec) => v.toFixed(dec).replace('.', ',');
const decFor = u => (u === 'mm' ? 0 : u === 'cm' ? 1 : 3);
function fmt(m, u = state.unit) { return `${itNum(m * UNIT[u], decFor(u))} ${u}`; }
function safeName(s) { return (s || 'rilievo').replace(/[^\w\-àèéìòù ]+/gi, '_').trim().replace(/\s+/g, '_'); }

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------------------------------------------------------------- archivio (IndexedDB)
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('rilievi', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('items', { keyPath: 'id' });
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  req(mode, fn) {
    return new Promise((res, rej) => {
      const r = fn(this.db.transaction('items', mode).objectStore('items'));
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  },
  put(item) { return this.req('readwrite', s => s.put(item)); },
  get(id) { return this.req('readonly', s => s.get(id)); },
  all() { return this.req('readonly', s => s.getAll()); },
  del(id) { return this.req('readwrite', s => s.delete(id)); },
};

// ---------------------------------------------------------------- export: DXF / CSV / SRT
function dxfText(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7e]/g, '?'); }
function makeDXF(entities) {
  const L = [];
  const p = (c, v) => L.push(String(c), String(v));
  const n = v => (Math.round(v * 10000) / 10000).toFixed(4);
  p(0, 'SECTION'); p(2, 'HEADER'); p(9, '$ACADVER'); p(1, 'AC1009'); p(0, 'ENDSEC');
  p(0, 'SECTION'); p(2, 'ENTITIES');
  for (const e of entities) {
    if (e.t === 'line') {
      p(0, 'LINE'); p(8, e.layer); if (e.color != null) p(62, e.color);
      p(10, n(e.a[0])); p(20, n(e.a[1])); p(30, n(e.a[2] || 0));
      p(11, n(e.b[0])); p(21, n(e.b[1])); p(31, n(e.b[2] || 0));
    } else if (e.t === 'text') {
      p(0, 'TEXT'); p(8, e.layer); if (e.color != null) p(62, e.color);
      p(10, n(e.p[0])); p(20, n(e.p[1])); p(30, n(e.p[2] || 0));
      p(40, n(e.h)); p(1, dxfText(e.s));
      if (e.rot) p(50, n(e.rot));
    }
  }
  p(0, 'ENDSEC'); p(0, 'EOF');
  return L.join('\r\n') + '\r\n';
}
function csv(rows) { return '﻿' + rows.map(r => r.map(c => {
  const s = typeof c === 'number' ? itNum(c, 4) : String(c ?? '');
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}).join(';')).join('\r\n'); }
function srtTime(s) {
  const ms = Math.round(s * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${String(ms % 1000).padStart(3, '0')}`;
}
function noteText(n) { return `${n.label || 'Misura'}: ${n.value != null ? itNum(n.value, decFor(n.unit)) + ' ' + n.unit : ''}`.trim(); }
function makeSRT(notes) {
  return notes.map((n, i) => `${i + 1}\r\n${srtTime(n.t)} --> ${srtTime(n.t + 4)}\r\n${noteText(n)}\r\n`).join('\r\n');
}

// ---------------------------------------------------------------- tipi di tratto (AR)
const SEG_TYPES = {
  // aci = colore AutoCAD (gruppo 62) usato nel DXF: 7 bianco/nero, 30 arancio, 4 azzurro, 8 grigio
  muro: { label: 'Muro', color: '#ffffff', aci: 7 },
  porta: { label: 'Porta', color: '#ff9f0a', aci: 30 },
  finestra: { label: 'Finestra', color: '#64d2ff', aci: 4 },
  altro: { label: 'Altro', color: '#8e8e93', aci: 8 },
};
const segType = t => (SEG_TYPES[t] ? t : 'muro');
const samePt = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);
// Linee AR normalizzate (anche per elementi salvati prima dei tipi): [{punti, chiusa, tipi}]
function normLines(lines, types, closed) {
  return (lines || []).map((pts, i) => ({
    punti: pts,
    chiusa: Array.isArray(closed) ? !!closed[i] : pts.length > 3 && samePt(pts[0], pts[pts.length - 1]),
    tipi: Array.from({ length: Math.max(pts.length - 1, 0) }, (_, j) => segType(types?.[i]?.[j])),
  })).filter(l => l.punti.length > 1);
}
const itemLines = it => normLines(it.lines, it.types, it.closed);

// segmento -> entità DXF con quota testuale (coordinate già nell'unità scelta)
function segEntities(A, B, layer, label, h, color) {
  const ang = Math.atan2(B[1] - A[1], B[0] - A[0]) * 180 / Math.PI;
  const rot = ang > 90 || ang < -90 ? ang + 180 : ang;
  const mid = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2, ((A[2] || 0) + (B[2] || 0)) / 2];
  return [{ t: 'line', a: A, b: B, layer, color }, { t: 'text', p: mid, h, s: label, rot, layer: layer + '_QUOTE', color }];
}

// ---------------------------------------------------------------- file di ciascun elemento
async function filesFor(item) {
  const base = safeName(item.name);
  const u = state.unit, k = UNIT[u];
  const out = [];
  const T = (name, text, type = 'text/plain') => out.push(new File([text], name, { type }));
  const arFiles = (lines, b) => {
    const o = lines[0]?.punti[0] || [0, 0, 0];
    // AR: x destra, y su, z verso l'utente  ->  CAD: X=x, Y=-z, Z=y
    const cad = p => [(p[0] - o[0]) * k, -(p[2] - o[2]) * k, (p[1] - o[1]) * k];
    const ents = [], rows = [['Linea', 'Tratto', 'Tipo', `Lunghezza (${u})`, 'X1', 'Y1', 'Z1', 'X2', 'Y2', 'Z2']];
    lines.forEach(({ punti: line, tipi }, li) => {
      for (let i = 1; i < line.length; i++) {
        const A = cad(line[i - 1]), B = cad(line[i]), m = dist3(line[i - 1], line[i]), t = tipi[i - 1];
        ents.push(...segEntities(A, B, t === 'muro' ? 'RILIEVO_AR' : 'RILIEVO_AR_' + t.toUpperCase(), fmt(m), 0.04 * k, SEG_TYPES[t].aci));
        rows.push([li + 1, i, SEG_TYPES[t].label, m * k, ...A, ...B]);
      }
    });
    T(b + '.dxf', makeDXF(ents));
    T(b + '.csv', csv(rows), 'text/csv');
  };
  if (item.type === 'ar') {
    arFiles(itemLines(item), base);
  } else if (item.type === 'video') {
    const lines = itemLines(item);
    if (lines.length) arFiles(lines, base + '_AR');
    const ext = /mp4/.test(item.mime) ? 'mp4' : 'webm';
    out.push(new File([item.blob], `${base}.${ext}`, { type: item.mime }));
    if (item.notes.length) {
      T(base + '.srt', makeSRT(item.notes));
      T(base + '_misure.csv', csv([['Secondo video', 'Descrizione', 'Valore', 'Unità'],
        ...item.notes.map(n => [fmtTime(n.t), n.label, n.value ?? '', n.unit])]), 'text/csv');
    }
  } else if (item.type === 'photo') {
    out.push(new File([item.blob], base + '.jpg', { type: 'image/jpeg' }));
    if (item.lines.length || item.ref) {
      const ann = await annotatedJPG(item);
      out.push(new File([ann], base + '_misure.jpg', { type: 'image/jpeg' }));
    }
    if (item.ref && item.lines.length) {
      const pl = planeFn(item), ents = [], rows = [['Linea', `Lunghezza (${u})`, 'X1', 'Y1', 'X2', 'Y2']];
      const r = item.ref;
      const refSegs = r.mode === 'line' ? [[r.a, r.b]] : r.pts.map((p, i) => [p, r.pts[(i + 1) % 4]]);
      refSegs.forEach(([a, b]) => ents.push({ t: 'line', a: pl(a).map(v => v * k), b: pl(b).map(v => v * k), layer: 'RIFERIMENTO' }));
      item.lines.forEach((l, i) => {
        const A = pl(l.a).map(v => v * k), B = pl(l.b).map(v => v * k), m = dist(pl(l.a), pl(l.b));
        ents.push(...segEntities(A, B, 'MISURE_FOTO', fmt(m), 0.04 * k));
        rows.push([i + 1, m * k, ...A, ...B]);
      });
      T(base + '.dxf', makeDXF(ents));
      T(base + '.csv', csv(rows), 'text/csv');
    }
  }
  return out;
}

async function shareOrDownload(files, title, forceDownload) {
  if (!files.length) return toast('Niente da esportare');
  if (!forceDownload && navigator.canShare) {
    // Alcuni browser non accettano .dxf/.srt: provo tutti, poi solo quelli accettati.
    let ok = files.filter(f => { try { return navigator.canShare({ files: [f] }); } catch { return false; } });
    if (ok.length) {
      try {
        await navigator.share({ files: ok, title });
        if (ok.length < files.length) { toast('Alcuni file non condivisibili: li scarico'); download(files.filter(f => !ok.includes(f))); }
        return;
      } catch (e) { if (e.name === 'AbortError') return; }
    }
  }
  download(files);
}
function download(files) {
  files.forEach((f, i) => setTimeout(() => {
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }, i * 400));
  toast(`Scaricati ${files.length} file`);
}

// ---------------------------------------------------------------- schede
let currentTab = 'ar';
function showTab(name) {
  currentTab = name;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach(s => s.classList.toggle('active', s.id === 'tab-' + name));
  if (name !== 'video' && !V.rec) camOff();
  if (name === 'archive') renderArchive();
  if (name === 'photo') requestAnimationFrame(photoResize);
}

// ================================================================= AR (WebXR)
const AR = { session: null, gl: null, ref: null, hitSrc: null, hit: null, lines: [[]], types: [[]], closed: [], curType: 'muro', saved: false };

async function arInit() {
  let ok = false;
  try { ok = !!navigator.xr && await navigator.xr.isSessionSupported('immersive-ar'); } catch { }
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('#ar-status').innerHTML = ok
    ? 'Realtà aumentata disponibile su questo telefono.'
    : isIOS
      ? '<b>Su iPhone la misura AR nel browser non è supportata da Apple.</b> Usa le schede <b>Video</b> (annoti le misure col metro/laser) e <b>Misura foto</b> (misure con correzione prospettica), oppure l\'app Apple "Misure" e annota qui i valori.'
      : 'Realtà aumentata non disponibile: serve Chrome su Android con "Servizi Google Play per AR" installato. Le schede Video e Misura foto funzionano comunque.';
  $('#ar-start').disabled = !ok;
}

async function arStart() {
  const overlay = $('#ar-overlay');
  try {
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['hit-test', 'dom-overlay'], optionalFeatures: ['camera-access'], domOverlay: { root: overlay },
    });
    AR.session = session; AR.lines = [[]]; AR.types = [[]]; AR.closed = []; arSetType('muro'); AR.sessionId = uid(); AR.saved = false; AR.binding = null; AR.prog = null;
    overlay.hidden = false;
    const glc = document.createElement('canvas');
    AR.glc = glc;
    AR.gl = glc.getContext('webgl', { xrCompatible: true, alpha: true, preserveDrawingBuffer: true });
    await AR.gl.makeXRCompatible?.();
    session.updateRenderState({ baseLayer: new XRWebGLLayer(session, AR.gl) });
    const camOk = (session.enabledFeatures || []).includes('camera-access') && window.XRWebGLBinding;
    if (camOk) AR.binding = new XRWebGLBinding(session, AR.gl);
    $('#ar-rec').disabled = !camOk;
    $('#ar-rec').textContent = '● Rec';
    AR.ref = await session.requestReferenceSpace('local');
    const viewer = await session.requestReferenceSpace('viewer');
    AR.hitSrc = await session.requestHitTestSource({ space: viewer });
    session.addEventListener('end', arEnded);
    session.requestAnimationFrame(arFrame);
  } catch (e) {
    overlay.hidden = true;
    alert('Impossibile avviare la realtà aumentata: ' + e.message);
  }
}

function arFrame(t, frame) {
  const s = frame.session; s.requestAnimationFrame(arFrame);
  const gl = AR.gl, layer = s.renderState.baseLayer;
  gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  const pose = frame.getViewerPose(AR.ref);
  const cv = $('#ar-canvas'), ctx = cv.getContext('2d');
  const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
  if (cv.width !== W * dpr) { cv.width = W * dpr; cv.height = H * dpr; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
  if (!pose) { $('#ar-info').textContent = 'Muovi lentamente il telefono…'; return; }
  const hits = frame.getHitTestResults(AR.hitSrc);
  AR.hit = hits.length ? hits[0].getPose(AR.ref).transform.position : null;
  const hp = AR.hit ? [AR.hit.x, AR.hit.y, AR.hit.z] : null;
  const cam = pose.transform.position;
  AR.range = hp ? dist3(hp, [cam.x, cam.y, cam.z]) : null;

  const view = pose.views[0];
  drawARScene(ctx, W, H, view, hp, 1);

  // registrazione: immagine della fotocamera + misure disegnate sopra
  if (AR.rec && AR.binding && view.camera) {
    const camW = view.camera.width, camH = view.camera.height;
    const tex = AR.binding.getCameraImage(view.camera);
    if (tex) {
      drawCameraTexture(gl, tex, camW, camH);
      const comp = AR.comp;
      if (comp.width !== camW) { comp.width = camW; comp.height = camH; }
      const c2 = comp.getContext('2d');
      c2.drawImage(AR.glc, 0, 0);
      drawARScene(c2, camW, camH, view, hp, camH / H);
      pill(c2, `● ${fmtTime((performance.now() - AR.recT0) / 1000)}`, 60 * camH / H, 24 * camH / H, camH / H);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  }

  const cur = AR.lines[AR.lines.length - 1];
  let total = 0; for (let i = 1; i < cur.length; i++) total += dist3(cur[i - 1], cur[i]);
  const rec = AR.rec ? `● REC ${fmtTime((performance.now() - AR.recT0) / 1000)} · ` : '';
  $('#ar-info').textContent = rec + `[${SEG_TYPES[AR.curType].label}] ` + (!hp ? 'Cerca una superficie: muovi lentamente il telefono'
    : cur.length > 1 ? `Linea ${AR.lines.length}: totale ${fmt(total)} · distanza ${fmt(AR.range)}`
    : `Distanza dal telefono: ${fmt(AR.range)} — premi + Punto`);
}

// Disegna linee, misure e mirino su un canvas 2D grande W×H (schermo o video).
function drawARScene(ctx, W, H, view, hp, k) {
  const V = view.transform.inverse.matrix, P = view.projectionMatrix;
  const proj = p => {
    const x = p[0], y = p[1], z = p[2];
    const vx = V[0] * x + V[4] * y + V[8] * z + V[12], vy = V[1] * x + V[5] * y + V[9] * z + V[13];
    const vz = V[2] * x + V[6] * y + V[10] * z + V[14];
    const cx = P[0] * vx + P[4] * vy + P[8] * vz + P[12], cy = P[1] * vx + P[5] * vy + P[9] * vz + P[13];
    const cw = P[3] * vx + P[7] * vy + P[11] * vz + P[15];
    if (cw <= 0.01) return null;
    return [(cx / cw + 1) / 2 * W, (1 - cy / cw) / 2 * H];
  };
  const seg = (a, b, color, type, dashed) => {
    const A = proj(a), B = proj(b); if (!A || !B) return;
    ctx.strokeStyle = color; ctx.lineWidth = (type === 'muro' ? 3 : 5) * k; ctx.setLineDash(dashed ? [8 * k, 6 * k] : []);
    ctx.beginPath(); ctx.moveTo(...A); ctx.lineTo(...B); ctx.stroke(); ctx.setLineDash([]);
    pill(ctx, `${SEG_TYPES[type].label} ${fmt(dist3(a, b))}`, (A[0] + B[0]) / 2, (A[1] + B[1]) / 2, k);
  };
  AR.lines.forEach((line, li) => {
    for (let i = 1; i < line.length; i++) { const t = segType(AR.types[li]?.[i - 1]); seg(line[i - 1], line[i], SEG_TYPES[t].color, t); }
    line.forEach(p => { const q = proj(p); if (q) dot(ctx, q, 6 * k, '#0a84ff'); });
  });
  const cur = AR.lines[AR.lines.length - 1];
  if (hp && cur.length) seg(cur[cur.length - 1], hp, '#ffd60a', AR.curType, true);
  const c = hp ? proj(hp) : [W / 2, H / 2];
  if (c) {
    ctx.strokeStyle = hp ? '#2ecc71' : '#ff453a'; ctx.lineWidth = 3 * k;
    ctx.beginPath(); ctx.arc(c[0], c[1], 18 * k, 0, 7); ctx.stroke();
    dot(ctx, c, 3 * k, ctx.strokeStyle);
    if (hp && AR.range != null) pill(ctx, fmt(AR.range), c[0], c[1] + 38 * k, k);
  }
}

// Copia la texture della fotocamera AR sul canvas WebGL (fuori schermo).
function drawCameraTexture(gl, tex, w, h) {
  if (!AR.prog) {
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 a;varying vec2 v;void main(){v=a*0.5+0.5;gl_Position=vec4(a,0.,1.);}'));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, 'precision mediump float;uniform sampler2D t;varying vec2 v;void main(){gl_FragColor=texture2D(t,v);}'));
    gl.linkProgram(p);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    AR.prog = { p, buf, a: gl.getAttribLocation(p, 'a'), t: gl.getUniformLocation(p, 't') };
  }
  const { p, buf, a, t } = AR.prog;
  if (AR.glc.width !== w) { AR.glc.width = w; AR.glc.height = h; }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, w, h);
  gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(t, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

async function arRecToggle() {
  if (AR.rec) return AR.rec.stop();
  AR.comp = AR.comp || document.createElement('canvas');
  AR.comp.width = 2; AR.comp.height = 2;
  const stream = AR.comp.captureStream(30);
  try {
    AR.mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    AR.mic.getAudioTracks().forEach(tr => stream.addTrack(tr));
  } catch { AR.mic = null; }
  const mime = pickMime();
  AR.chunks = []; AR.notes = [];
  AR.rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 6e6 } : undefined);
  AR.rec.ondataavailable = e => e.data.size && AR.chunks.push(e.data);
  AR.rec.onstop = arRecSaved;
  AR.recT0 = performance.now();
  AR.rec.start(1000);
  $('#ar-rec').textContent = '■ Stop';
}
async function arRecSaved() {
  const rec = AR.rec; AR.rec = null;
  AR.mic?.getTracks().forEach(t => t.stop()); AR.mic = null;
  $('#ar-rec').textContent = '● Rec';
  const type = (rec.mimeType || 'video/webm').split(';')[0];
  const blob = new Blob(AR.chunks, { type });
  const dur = (performance.now() - AR.recT0) / 1000;
  const geo = arSnapshot();
  await DB.put({ id: uid(), type: 'video', project: state.project, name: `Video AR ${hhmm(new Date())}`, date: Date.now(), sessionId: AR.sessionId, blob, mime: type, notes: AR.notes, durata_s: dur, ...geo, summary: `${fmtTime(dur)} · ${AR.notes.length} misure AR · ${geo.lines.length} linee` });
  toast('Video con misure salvato in Archivio');
}
// Quando si registra, ogni nuova misura diventa una nota legata al secondo del video.
// li/seg = indici della linea e del tratto in AR.lines (servono ad arUndo per togliere la nota giusta).
function arNote(a, b, label, li, seg) {
  if (!AR.rec) return;
  AR.notes.push({ t: (performance.now() - AR.recT0) / 1000, li, seg, label, value: +(dist3(a, b) * UNIT[state.unit]).toFixed(decFor(state.unit)), unit: state.unit });
}
function dot(ctx, p, r, color) { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, 7); ctx.fill(); }
function pill(ctx, text, x, y, scale = 1) {
  ctx.font = `600 ${14 * scale}px system-ui,sans-serif`;
  const w = ctx.measureText(text).width + 12 * scale, h = 22 * scale;
  ctx.fillStyle = 'rgba(0,0,0,.75)';
  ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x - w / 2, y - h / 2, w, h, h / 2) : ctx.rect(x - w / 2, y - h / 2, w, h); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(text, x, y + 1);
}
// AR.lines[i] = punti della linea i; AR.types[i][j] = tipo del tratto punti[j] -> punti[j+1]; AR.closed[i] = chiusa con "Chiudi".
function arSetType(t) {
  AR.curType = segType(t);
  document.querySelectorAll('#ar-types button').forEach(b => b.classList.toggle('active', b.dataset.type === AR.curType));
}
// Numero della linea come apparirà nel rilievo salvato (arSnapshot scarta le linee con meno di 2 punti).
function arLineNo(li) { return AR.lines.slice(0, li).filter(l => l.length > 1).length + 1; }
function arAdd() {
  if (!AR.hit) return toast('Nessuna superficie sotto il mirino');
  const li = AR.lines.length - 1, cur = AR.lines[li];
  cur.push([AR.hit.x, AR.hit.y, AR.hit.z]);
  if (cur.length > 1) {
    AR.types[li].push(AR.curType);
    arNote(cur[cur.length - 2], cur[cur.length - 1], `${SEG_TYPES[AR.curType].label} - linea ${arLineNo(li)} tratto ${cur.length - 1}`, li, cur.length - 2);
  }
  navigator.vibrate?.(30);
}
function arNewLine() { if (AR.lines[AR.lines.length - 1].length) { AR.lines.push([]); AR.types.push([]); } }
function arCloseLine() {
  const li = AR.lines.length - 1, cur = AR.lines[li];
  if (cur.length < 3) return toast('Servono almeno 3 punti');
  cur.push(cur[0].slice());
  AR.types[li].push(AR.curType);
  AR.closed[li] = true;
  arNote(cur[cur.length - 2], cur[cur.length - 1], `${SEG_TYPES[AR.curType].label} - linea ${arLineNo(li)} tratto ${cur.length - 1} (chiusura)`, li, cur.length - 2);
  AR.lines.push([]); AR.types.push([]);
}
function arUndo() {
  let li = AR.lines.length - 1;
  if (!AR.lines[li].length && li > 0) { AR.lines.pop(); AR.types.pop(); AR.closed.length = li; li--; }
  const cur = AR.lines[li];
  if (cur.length > 1) {
    AR.types[li].pop();
    // durante la registrazione toglie anche la nota del tratto annullato
    if (AR.rec) {
      const seg = cur.length - 2;
      for (let k = AR.notes.length - 1; k >= 0; k--) if (AR.notes[k].li === li && AR.notes[k].seg === seg) { AR.notes.splice(k, 1); break; }
    }
  }
  cur.pop();
  AR.closed[li] = false;
}
// Copia delle linee con almeno un tratto, con tipi e flag di chiusura allineati.
function arSnapshot() {
  const out = { lines: [], types: [], closed: [] };
  AR.lines.forEach((l, i) => {
    if (l.length < 2) return;
    out.lines.push(l.map(p => p.slice()));
    out.types.push(Array.from({ length: l.length - 1 }, (_, j) => segType(AR.types[i]?.[j])));
    out.closed.push(!!AR.closed[i]);
  });
  return out;
}
async function arSave() {
  const geo = arSnapshot(), lines = geo.lines;
  if (lines.length && !AR.saved) {
    AR.saved = true;
    const n = lines.reduce((s, l) => s + l.length - 1, 0);
    await DB.put({ id: uid(), type: 'ar', project: state.project, name: `Rilievo AR ${hhmm(new Date())}`, date: Date.now(), sessionId: AR.sessionId, ...geo, summary: `${lines.length} linee, ${n} misure` });
    toast('Rilievo AR salvato in Archivio');
  }
}
async function arEnded() {
  if (AR.rec) AR.rec.stop();
  await arSave();
  $('#ar-overlay').hidden = true; AR.session = null; AR.hitSrc = null;
}

// ================================================================= VIDEO
const V = { stream: null, rec: null, chunks: [], notes: [], t0: 0, timer: 0, mime: '', wake: null };

async function camOn() {
  try {
    const video = { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } };
    try { V.stream = await navigator.mediaDevices.getUserMedia({ video, audio: true }); }
    catch { V.stream = await navigator.mediaDevices.getUserMedia({ video }); toast('Microfono non disponibile: registro senza audio'); }
    $('#cam').srcObject = V.stream; $('#cam-off').hidden = true;
    $('#cam-toggle').textContent = 'Spegni fotocamera';
    $('#rec-btn').disabled = $('#snap-btn').disabled = false;
  } catch (e) {
    alert('Impossibile accedere alla fotocamera: ' + e.message + '\nControlla i permessi del browser (serve un indirizzo https).');
  }
}
function camOff() {
  if (V.rec) return;
  V.stream?.getTracks().forEach(t => t.stop()); V.stream = null;
  $('#cam').srcObject = null; $('#cam-off').hidden = false;
  $('#cam-toggle').textContent = 'Accendi fotocamera';
  $('#rec-btn').disabled = $('#snap-btn').disabled = $('#note-btn').disabled = true;
}
function pickMime() {
  const c = ['video/mp4;codecs=avc1,mp4a', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  return c.find(m => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}
async function recToggle() {
  if (V.rec) return V.rec.stop();
  if (!window.MediaRecorder) return alert('Questo browser non supporta la registrazione video.');
  V.mime = pickMime(); V.chunks = []; V.notes = [];
  V.rec = new MediaRecorder(V.stream, V.mime ? { mimeType: V.mime, videoBitsPerSecond: 6e6 } : undefined);
  V.rec.ondataavailable = e => e.data.size && V.chunks.push(e.data);
  V.rec.onstop = recSaved;
  V.rec.start(1000);
  V.t0 = performance.now();
  try { V.wake = await navigator.wakeLock?.request('screen'); } catch { }
  $('#rec-badge').hidden = false; $('#rec-btn').textContent = '■ Stop'; $('#note-btn').disabled = false;
  $('#cam-toggle').disabled = true; renderLiveNotes();
  V.timer = setInterval(() => { $('#rec-time').textContent = fmtTime((performance.now() - V.t0) / 1000); }, 500);
}
async function recSaved() {
  clearInterval(V.timer); V.wake?.release?.(); V.wake = null;
  const mime = V.rec.mimeType || V.mime || 'video/webm';
  const blob = new Blob(V.chunks, { type: mime.split(';')[0] });
  const duration = (performance.now() - V.t0) / 1000;
  V.rec = null;
  $('#rec-badge').hidden = true; $('#rec-btn').textContent = '● Registra'; $('#note-btn').disabled = true;
  $('#cam-toggle').disabled = false;
  await DB.put({ id: uid(), type: 'video', project: state.project, name: `Video ${hhmm(new Date())}`, date: Date.now(), blob, mime: blob.type, notes: V.notes, durata_s: duration, summary: `${fmtTime(duration)} · ${V.notes.length} misure annotate` });
  toast('Video salvato in Archivio');
}
function openNote() {
  const t = (performance.now() - V.t0) / 1000;
  $('#note-time').textContent = '@ ' + fmtTime(t);
  $('#note-label').value = ''; $('#note-value').value = ''; $('#note-unit').value = state.unit;
  const dlg = $('#note-dlg');
  dlg.onclose = () => {
    if (dlg.returnValue !== 'ok') return;
    const label = $('#note-label').value.trim(), value = parseNum($('#note-value').value);
    if (!label && value == null) return;
    V.notes.push({ t, label, value, unit: $('#note-unit').value });
    renderLiveNotes();
  };
  dlg.showModal(); setTimeout(() => $('#note-label').focus(), 50);
}
function renderLiveNotes() {
  $('#live-notes').innerHTML = V.notes.map(n => `<li><span>${esc(noteText(n))}</span><span class="t">${fmtTime(n.t)}</span></li>`).join('');
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function frameToPhoto(videoEl, name) {
  const c = document.createElement('canvas');
  c.width = videoEl.videoWidth; c.height = videoEl.videoHeight;
  if (!c.width) return toast('Video non pronto');
  c.getContext('2d').drawImage(videoEl, 0, 0);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  const item = { id: uid(), type: 'photo', project: state.project, name, date: Date.now(), blob, ref: null, lines: [] };
  await DB.put(item);
  return item;
}

// ================================================================= MISURA SU FOTO
const P = { item: null, img: null, tool: 'measure', view: { s: 1, tx: 0, ty: 0 }, ptr: new Map(), drag: null, pinch: null, rectPts: [], loupe: null };
const cvs = () => $('#photo-canvas');

function solveLinear(A, b) { // eliminazione di Gauss con pivot
  const n = b.length;
  for (let i = 0; i < n; i++) {
    let m = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;
    [A[i], A[m]] = [A[m], A[i]]; [b[i], b[m]] = [b[m], b[i]];
    if (Math.abs(A[i][i]) < 1e-12) return null;
    for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -X * x, -X * y]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -Y * x, -Y * y]); b.push(Y);
  }
  return solveLinear(A, b);
}
function planeFn(item) {
  const r = item.ref; if (!r) return null;
  if (r.mode === 'line') { const k = r.len / dist(r.a, r.b); return p => [p[0] * k, -p[1] * k]; }
  const h = r.H;
  return p => { const w = h[6] * p[0] + h[7] * p[1] + 1; return [(h[0] * p[0] + h[1] * p[1] + h[2]) / w, (h[3] * p[0] + h[4] * p[1] + h[5]) / w]; };
}
function lenOf(item, a, b) { const f = planeFn(item); return f ? dist(f(a), f(b)) : null; }

async function openPhoto(item) {
  P.item = item; P.rectPts = []; P.drag = null;
  const url = URL.createObjectURL(item.blob);
  const img = new Image(); img.src = url; await img.decode();
  P.img = img;
  showTab('photo');
  photoResize(); photoFit(); photoHint();
}
function photoResize() {
  const c = cvs(), dpr = devicePixelRatio || 1;
  c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr;
  photoDraw();
}
function photoFit() {
  if (!P.img) return;
  const c = cvs(), s = Math.min(c.width / P.img.width, c.height / P.img.height);
  P.view = { s, tx: (c.width - P.img.width * s) / 2, ty: (c.height - P.img.height * s) / 2 };
  photoDraw();
}
const toImg = q => [(q[0] - P.view.tx) / P.view.s, (q[1] - P.view.ty) / P.view.s];
const toScr = p => [p[0] * P.view.s + P.view.tx, p[1] * P.view.s + P.view.ty];
function evPos(e) { const r = cvs().getBoundingClientRect(), dpr = devicePixelRatio || 1; return [(e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr]; }

function photoHint() {
  const it = P.item, h = $('#photo-hint');
  if (!it) return;
  const tool = P.tool;
  h.innerHTML = tool === 'refline' ? 'Trascina una linea su un oggetto di lunghezza nota, poi inseriscine la misura.'
    : tool === 'refrect' ? `Tocca i 4 angoli del rettangolo noto: <b>alto‑sx, alto‑dx, basso‑dx, basso‑sx</b> (${P.rectPts.length}/4).`
    : tool === 'pan' ? 'Trascina per spostare, pizzica (o rotellina) per lo zoom. Doppio tocco: adatta.'
    : !it.ref ? '<b>Prima imposta un riferimento</b> (segmento o rettangolo) per avere misure reali.'
    : `Riferimento ${it.ref.mode === 'rect' ? 'rettangolo (prospettiva corretta)' : 'segmento'} impostato. Trascina per misurare. ${it.lines.length} misure.`;
}

function photoDraw() {
  const c = cvs(), ctx = c.getContext('2d'), dpr = devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = '#222'; ctx.fillRect(0, 0, c.width, c.height);
  if (!P.img) return;
  const { s, tx, ty } = P.view;
  ctx.setTransform(s, 0, 0, s, tx, ty); ctx.drawImage(P.img, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  drawAnnotations(ctx, toScr, dpr, P.item, P.drag, P.rectPts);
  if (P.loupe) drawLoupe(ctx, P.loupe, dpr);
}

function drawAnnotations(ctx, T, k, item, drag, rectPts) {
  const line = (a, b, color, w = 2.5) => {
    const A = T(a), B = T(b); ctx.strokeStyle = color; ctx.lineWidth = w * k;
    ctx.beginPath(); ctx.moveTo(...A); ctx.lineTo(...B); ctx.stroke();
    dot(ctx, A, 4 * k, color); dot(ctx, B, 4 * k, color);
  };
  const label = (a, b) => {
    const L = lenOf(item, a, b); if (L == null) return;
    const A = T(a), B = T(b); pill(ctx, fmt(L), (A[0] + B[0]) / 2, (A[1] + B[1]) / 2, k);
  };
  const r = item?.ref;
  if (r?.mode === 'line') { line(r.a, r.b, '#ffd60a'); pill(ctx, 'RIF ' + fmt(r.len), ...T([(r.a[0] + r.b[0]) / 2, (r.a[1] + r.b[1]) / 2]), k); }
  if (r?.mode === 'rect') {
    for (let i = 0; i < 4; i++) line(r.pts[i], r.pts[(i + 1) % 4], '#ffd60a');
    pill(ctx, `RIF ${fmt(r.w)} × ${fmt(r.h)}`, ...T(r.pts.reduce((m, p) => [m[0] + p[0] / 4, m[1] + p[1] / 4], [0, 0])), k);
  }
  (rectPts || []).forEach((p, i) => { dot(ctx, T(p), 6 * k, '#ffd60a'); if (i) line(rectPts[i - 1], p, '#ffd60a'); });
  item?.lines.forEach(l => { line(l.a, l.b, '#00e5ff'); label(l.a, l.b); });
  if (drag?.type === 'line') { line(drag.a, drag.b, drag.ref ? '#ffd60a' : '#ff9f0a'); if (!drag.ref) label(drag.a, drag.b); }
  if (drag?.type === 'point') dot(ctx, T(drag.p), 6 * k, '#ff9f0a');
}

function drawLoupe(ctx, q, dpr) {
  const R = 70 * dpr, zoom = 3, c = cvs();
  const cx = q[0] < c.width / 2 ? c.width - R - 10 * dpr : R + 10 * dpr, cy = R + 10 * dpr;
  ctx.save(); ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.clip();
  ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, 2 * R, 2 * R);
  const s = P.view.s * zoom, ip = toImg(q);
  const T = p => [(p[0] - ip[0]) * s + cx, (p[1] - ip[1]) * s + cy];
  ctx.setTransform(s, 0, 0, s, cx - ip[0] * s, cy - ip[1] * s); ctx.drawImage(P.img, 0, 0);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  drawAnnotations(ctx, T, dpr, P.item, P.drag, P.rectPts);
  ctx.strokeStyle = '#ff2d55'; ctx.lineWidth = 1.5 * dpr;
  ctx.beginPath(); ctx.moveTo(cx - 14 * dpr, cy); ctx.lineTo(cx + 14 * dpr, cy); ctx.moveTo(cx, cy - 14 * dpr); ctx.lineTo(cx, cy + 14 * dpr); ctx.stroke();
  ctx.restore();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 3 * dpr; ctx.beginPath(); ctx.arc(cx, cy, R, 0, 7); ctx.stroke();
}

function nearestHandle(q) {
  const it = P.item, lim = 26 * (devicePixelRatio || 1); let best = null, bd = lim;
  const test = (obj, key) => { const d = dist(toScr(obj[key]), q); if (d < bd) { bd = d; best = { obj, key }; } };
  it.lines.forEach(l => { test(l, 'a'); test(l, 'b'); });
  if (it.ref?.mode === 'line') { test(it.ref, 'a'); test(it.ref, 'b'); }
  if (it.ref?.mode === 'rect') it.ref.pts.forEach((_, i) => test(it.ref.pts, i));
  return best;
}

let lastTap = 0;
function onDown(e) {
  if (!P.img) return;
  cvs().setPointerCapture(e.pointerId);
  const q = evPos(e); P.ptr.set(e.pointerId, q);
  if (P.ptr.size === 2) {
    const [a, b] = [...P.ptr.values()];
    P.pinch = { d: dist(a, b), c: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], v: { ...P.view } };
    P.drag = null; P.loupe = null; photoDraw(); return;
  }
  if (P.ptr.size > 2) return;
  if (P.tool === 'pan') {
    if (Date.now() - lastTap < 300) photoFit();
    lastTap = Date.now();
    P.drag = { type: 'pan', q, v: { ...P.view } }; return;
  }
  const ip = toImg(q);
  const h = P.tool !== 'refrect' || P.item.ref ? nearestHandle(q) : null;
  if (h && P.tool === 'measure') P.drag = { type: 'move', ...h };
  else if (P.tool === 'refrect') P.drag = { type: 'point', p: ip };
  else P.drag = { type: 'line', a: ip, b: ip, ref: P.tool === 'refline' };
  P.loupe = q; photoDraw();
}
function onMove(e) {
  if (!P.ptr.has(e.pointerId)) return;
  const q = evPos(e); P.ptr.set(e.pointerId, q);
  if (P.pinch && P.ptr.size === 2) {
    const [a, b] = [...P.ptr.values()], { d, c, v } = P.pinch;
    const s = Math.min(Math.max(v.s * dist(a, b) / d, 0.05), 40);
    const nc = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], ic = [(c[0] - v.tx) / v.s, (c[1] - v.ty) / v.s];
    P.view = { s, tx: nc[0] - ic[0] * s, ty: nc[1] - ic[1] * s }; photoDraw(); return;
  }
  const d = P.drag; if (!d) return;
  if (d.type === 'pan') { P.view = { s: d.v.s, tx: d.v.tx + q[0] - d.q[0], ty: d.v.ty + q[1] - d.q[1] }; }
  else if (d.type === 'line') d.b = toImg(q);
  else if (d.type === 'point') d.p = toImg(q);
  else if (d.type === 'move') { d.obj[d.key] = toImg(q); if (P.item.ref?.mode === 'rect') recomputeRect(); }
  P.loupe = d.type === 'pan' ? null : q; photoDraw();
}
async function onUp(e) {
  P.ptr.delete(e.pointerId);
  if (P.pinch) { if (P.ptr.size < 2) P.pinch = null; P.drag = null; P.loupe = null; photoDraw(); return; }
  const d = P.drag; P.drag = null; P.loupe = null;
  if (!d) return photoDraw();
  const it = P.item;
  if (d.type === 'line') {
    if (dist(toScr(d.a), toScr(d.b)) < 10 * (devicePixelRatio || 1)) return photoDraw();
    if (d.ref) {
      photoDraw();
      const v = parseNum(prompt(`Lunghezza reale del riferimento (${state.unit}):`));
      if (v) { it.ref = { mode: 'line', a: d.a, b: d.b, len: v / UNIT[state.unit] }; setTool('measure'); }
    } else {
      if (!it.ref) toast('Imposta prima un riferimento per vedere la misura');
      it.lines.push({ a: d.a, b: d.b });
    }
  } else if (d.type === 'point') {
    P.rectPts.push(d.p);
    if (P.rectPts.length === 4) {
      photoDraw();
      const w = parseNum(prompt(`Larghezza reale del rettangolo (lato alto, ${state.unit}):`));
      const h = w && parseNum(prompt(`Altezza reale del rettangolo (lato sinistro, ${state.unit}):`));
      if (w && h) {
        it.ref = { mode: 'rect', pts: P.rectPts, w: w / UNIT[state.unit], h: h / UNIT[state.unit] };
        recomputeRect();
        if (!it.ref.H) { it.ref = null; alert('Angoli non validi: riprova toccandoli nell\'ordine indicato.'); }
        else setTool('measure');
      }
      P.rectPts = [];
    }
  }
  photoHint(); photoDraw();
  await DB.put(it);
}
function recomputeRect() {
  const r = P.item.ref;
  r.H = homography(r.pts, [[0, r.h], [r.w, r.h], [r.w, 0], [0, 0]]);
}
function setTool(t) {
  P.tool = t; P.rectPts = [];
  document.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  photoHint(); photoDraw();
}
async function photoUndo() {
  const it = P.item; if (!it) return;
  if (P.rectPts.length) P.rectPts.pop();
  else if (it.lines.length) it.lines.pop();
  else if (it.ref && confirm('Rimuovere il riferimento?')) it.ref = null;
  await DB.put(it); photoHint(); photoDraw();
}

async function annotatedJPG(item) {
  const url = URL.createObjectURL(item.blob), img = new Image(); img.src = url; await img.decode();
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
  drawAnnotations(ctx, p => p, Math.max(img.width, img.height) / 1000, item, null, []);
  URL.revokeObjectURL(url);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
}

// ================================================================= ARCHIVIO
async function renderArchive() {
  const items = (await DB.all()).sort((a, b) => b.date - a.date);
  const box = $('#archive-list');
  if (!items.length) { box.innerHTML = '<p class="hint">Ancora nessun rilievo.</p>'; return; }
  const groups = {};
  items.forEach(i => (groups[i.project] ||= []).push(i));
  box.innerHTML = '';
  Object.keys(groups).sort((a, b) => (a === state.project ? -1 : b === state.project ? 1 : a.localeCompare(b))).forEach(pr => {
    const h = document.createElement('div'); h.className = 'proj'; h.textContent = '📁 ' + pr; box.appendChild(h);
    groups[pr].forEach(it => box.appendChild(card(it)));
  });
}
function card(it) {
  const el = document.createElement('div'); el.className = 'card';
  const ico = it.type === 'photo' ? `<img src="${URL.createObjectURL(it.blob)}" alt="">` : `<div class="ico">${it.type === 'video' ? '🎬' : '📐'}</div>`;
  const summary = it.type === 'photo' ? `${it.ref ? 'riferimento ok' : 'senza riferimento'} · ${it.lines.length} misure` : it.summary;
  el.innerHTML = `${ico}<div class="body"><div class="name">${esc(it.name)}</div>
    <div class="meta">${new Date(it.date).toLocaleString('it-IT')} · ${esc(summary)}</div>
    <div class="bar">
      ${it.type !== 'ar' ? '<button data-a="open">Apri</button>' : ''}
      <button data-a="share" class="primary">Invia</button>
      <button data-a="dl">Scarica</button>
      <button data-a="ren">Rinomina</button>
      <button data-a="del" class="danger">Elimina</button>
    </div></div>`;
  el.addEventListener('click', async e => {
    const a = e.target.dataset?.a; if (!a) return;
    const fresh = await DB.get(it.id);
    if (a === 'open') fresh.type === 'photo' ? openPhoto(fresh) : openVideo(fresh);
    if (a === 'share') shareOrDownload(await filesFor(fresh), fresh.name);
    if (a === 'dl') shareOrDownload(await filesFor(fresh), fresh.name, true);
    if (a === 'ren') { const n = prompt('Nuovo nome:', fresh.name); if (n?.trim()) { fresh.name = n.trim(); await DB.put(fresh); renderArchive(); } }
    if (a === 'del' && confirm(`Eliminare "${fresh.name}"? Non si può annullare.`)) { await DB.del(fresh.id); renderArchive(); }
  });
  return el;
}
let playing = null;
function openVideo(it) {
  playing = it;
  const pl = $('#player'); pl.src = URL.createObjectURL(it.blob);
  $('#play-title').textContent = it.name;
  $('#play-notes').innerHTML = it.notes.map((n, i) => `<li data-i="${i}"><span>${esc(noteText(n))}</span><span class="t">${fmtTime(n.t)}</span></li>`).join('')
    || '<li>Nessuna misura annotata</li>';
  $('#play-dlg').showModal();
}
async function exportProject() {
  const items = (await DB.all()).filter(i => i.project === state.project);
  if (!items.length) return toast('Nessun elemento nel progetto ' + state.project);
  const files = []; for (const it of items) files.push(...await filesFor(it));
  shareOrDownload(files, state.project);
}

// ---------------------------------------------------------------- pacchetto rilievo per Claude Code (formato rilievo-misure/1)
const r6 = v => Math.round(v * 1e6) / 1e6;
const isoDate = ms => new Date(ms ?? Date.now()).toISOString();
const videoExt = it => (/mp4/.test(it.mime || '') ? 'mp4' : 'webm');
function lineeJSON(it) {
  return itemLines(it).map(l => ({ punti: l.punti.map(p => p.map(r6)), chiusa: l.chiusa, tipi: l.tipi }));
}
// Funzione pura: dagli elementi del progetto al JSON del pacchetto + elenco dei file multimediali da allegare.
function buildPackage(items, project, unit, now = Date.now()) {
  const used = new Set(), media = [];
  const uniq = (base, ext) => {
    let n = `${base}.${ext}`, i = 2;
    while (used.has(n.toLowerCase())) n = `${base}_${i++}.${ext}`;
    used.add(n.toLowerCase()); return n;
  };
  // Una sessione AR salvata sia come rilievo 'ar' sia come video AR: la geometria va una sola volta nel pacchetto.
  // Il video la porta solo se manca il rilievo 'ar' della stessa sessione, e in quel caso solo l'ultimo video della sessione.
  const sorted = [...items].sort((a, b) => a.date - b.date);
  const arSessions = new Set(sorted.filter(it => it.type === 'ar' && it.sessionId).map(it => it.sessionId));
  const lastVideo = new Map();
  sorted.forEach(it => { if (it.type === 'video' && it.sessionId) lastVideo.set(it.sessionId, it); });
  const videoHasGeo = it => !it.sessionId || (!arSessions.has(it.sessionId) && lastVideo.get(it.sessionId) === it);
  const elementi = sorted.map(it => {
    const head = { tipo: it.type === 'photo' ? 'foto' : it.type, id: it.id, nome: it.name, data: isoDate(it.date) };
    if (it.type === 'ar') return { ...head, sistema: 'webxr-local-m', linee: lineeJSON(it) };
    if (it.type === 'video') {
      const file = uniq(safeName(it.name), videoExt(it)); media.push({ item: it, file });
      const el = {
        ...head, file, durata_s: typeof it.durata_s === 'number' ? Math.round(it.durata_s * 10) / 10 : null,
        note: (it.notes || []).map(n => ({ t: Math.round(n.t * 100) / 100, descrizione: n.label || '', valore: n.value ?? null, unita: n.unit || unit })),
      };
      // 'linee' solo per i video registrati in AR (i video normali non hanno il campo lines)
      if (Array.isArray(it.lines)) {
        el.linee = videoHasGeo(it) ? lineeJSON(it) : [];
        if (el.linee.length) el.sistema = 'webxr-local-m';
      }
      return el;
    }
    if (it.type === 'photo') {
      const file = uniq(safeName(it.name), 'jpg'); media.push({ item: it, file });
      const r = it.ref, pl = planeFn(it);
      const riferimento = !r ? null : r.mode === 'line' ? { modo: 'segmento', lunghezza_m: r6(r.len) }
        : { modo: 'rettangolo', larghezza_m: r6(r.w), altezza_m: r6(r.h) };
      const misure = pl ? (it.lines || []).map(l => {
        const A = pl(l.a).map(r6), B = pl(l.b).map(r6);
        return { a: A, b: B, lunghezza_m: r6(dist(A, B)), tipo: 'altro' };
      }) : [];
      return { ...head, file, riferimento, misure };
    }
    return null;
  }).filter(Boolean);
  return {
    json: { formato: 'rilievo-misure/1', progetto: project, esportato: isoDate(now), unita_app: unit, elementi },
    media,
  };
}
async function exportPackage() {
  const items = (await DB.all()).filter(i => i.project === state.project);
  if (!items.length) return toast('Nessun elemento nel progetto ' + state.project);
  const { json, media } = buildPackage(items, state.project, state.unit);
  const jf = new File([JSON.stringify(json, null, 1)], `${safeName(state.project)}_rilievo.json`, { type: 'application/json' });
  const files = [jf, ...media.map(m => new File([m.item.blob], m.file, { type: m.item.type === 'photo' ? 'image/jpeg' : (m.item.mime || m.item.blob.type) }))];
  let jsonOk = false;
  try { jsonOk = !!navigator.canShare?.({ files: [jf] }); } catch { }
  // Se il telefono non permette di condividere il .json, scarico tutto insieme così i file restano uniti.
  if (!jsonOk) { download(files); return toast(`Scarico il pacchetto (${files.length} file) nella cartella Download: se Chrome chiede di scaricare più file, tocca Consenti, altrimenti video e foto mancano. Poi invialo al PC da lì`, 9000); }
  shareOrDownload(files, `${state.project} - pacchetto rilievo`);
}

// ================================================================= avvio
async function main() {
  await DB.open();
  navigator.storage?.persist?.();
  $('#project').value = state.project; $('#unit').value = state.unit;
  $('#project').addEventListener('change', e => { state.project = e.target.value.trim() || 'Cantiere 1'; localStorage.setItem('project', state.project); if (currentTab === 'archive') renderArchive(); });
  $('#unit').addEventListener('change', e => { state.unit = e.target.value; localStorage.setItem('unit', state.unit); photoDraw(); photoHint(); if (currentTab === 'archive') renderArchive(); });
  document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));

  // AR
  arInit();
  $('#ar-start').onclick = arStart;
  $('#ar-add').onclick = arAdd; $('#ar-newline').onclick = arNewLine; $('#ar-close').onclick = arCloseLine;
  $('#export-project').onclick = exportProject;
  $('#export-package').onclick = exportPackage;
  $('#ar-undo').onclick = arUndo; $('#ar-rec').onclick = arRecToggle; $('#ar-save').onclick = async () => { await arSave(); AR.session?.end(); };
  $('#ar-overlay').addEventListener('beforexrselect', e => e.preventDefault());
  $('#ar-types').addEventListener('click', e => { const b = e.target.closest('button[data-type]'); if (b) { arSetType(b.dataset.type); navigator.vibrate?.(15); } });
  arSetType(AR.curType);

  // Video
  $('#cam-toggle').onclick = () => (V.stream ? camOff() : camOn());
  $('#rec-btn').onclick = recToggle;
  $('#note-btn').onclick = openNote;
  $('#snap-btn').onclick = async () => { const it = await frameToPhoto($('#cam'), `Foto ${hhmm(new Date())}`); if (it) { toast('Foto salvata: imposta il riferimento'); if (!V.rec) openPhoto(it); } };
  document.addEventListener('visibilitychange', () => { if (document.hidden && V.rec) V.rec.stop(); });

  // Foto
  const c = cvs();
  c.addEventListener('pointerdown', onDown); c.addEventListener('pointermove', onMove);
  c.addEventListener('pointerup', onUp); c.addEventListener('pointercancel', onUp);
  c.addEventListener('wheel', e => {
    if (!P.img) return; e.preventDefault();
    const q = evPos(e), f = Math.exp(-e.deltaY / 400), ip = toImg(q), s = Math.min(Math.max(P.view.s * f, 0.05), 40);
    P.view = { s, tx: q[0] - ip[0] * s, ty: q[1] - ip[1] * s }; photoDraw();
  }, { passive: false });
  document.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => setTool(b.dataset.tool));
  $('#photo-undo').onclick = photoUndo;
  $('#photo-file').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const item = { id: uid(), type: 'photo', project: state.project, name: f.name.replace(/\.\w+$/, ''), date: Date.now(), blob: f, ref: null, lines: [] };
    await DB.put(item); openPhoto(item); e.target.value = '';
  };
  addEventListener('resize', () => currentTab === 'photo' && photoResize());

  // Player
  $('#play-close').onclick = () => { $('#player').pause(); $('#play-dlg').close(); };
  $('#play-notes').onclick = e => { const li = e.target.closest('li[data-i]'); if (li) $('#player').currentTime = playing.notes[li.dataset.i].t; };
  $('#play-frame').onclick = async () => {
    const pl = $('#player'); pl.pause();
    const it = await frameToPhoto(pl, `${playing.name} - ${fmtTime(pl.currentTime)}`);
    if (it) { $('#play-dlg').close(); openPhoto(it); }
  };

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
  installBanner();
}

// ---------------------------------------------------------------- installazione sul telefono
let installEvt = null;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; installBanner(); });
addEventListener('appinstalled', () => { $('#install').hidden = true; toast('App installata: trovi l\'icona GS sulla schermata Home'); });
function installBanner() {
  const box = $('#install'); if (!box) return;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  if (standalone || sessionStorage.getItem('noInstall')) { box.hidden = true; return; }
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  // browser interni di WhatsApp, Facebook, Instagram, Telegram, Gmail...
  const inApp = /WhatsApp|FBAN|FBAV|Instagram|Telegram|; wv\)|GSA\//.test(ua);
  const text = $('#install-text'), btn = $('#install-btn'), chrome = $('#open-chrome');
  btn.hidden = chrome.hidden = true;
  if (android && inApp) {
    text.innerHTML = '<b>Per installare l\'app aprila in Chrome.</b> Sei nel browser interno di un\'altra app (es. WhatsApp), che non permette l\'installazione.';
    chrome.href = `intent://${location.host}${location.pathname}#Intent;scheme=https;package=com.android.chrome;end`;
    chrome.hidden = false;
  } else if (ios && (inApp || !/Safari/.test(ua) || /CriOS|FxiOS|EdgiOS/.test(ua))) {
    text.innerHTML = '<b>Per installare l\'app aprila in Safari:</b> tocca i tre puntini o "Apri nel browser", poi in Safari <b>Condividi ⬆︎ → Aggiungi alla schermata Home</b>.';
  } else if (ios) {
    text.innerHTML = '<b>Installa l\'app:</b> tocca <b>Condividi ⬆︎</b> in basso, poi <b>Aggiungi alla schermata Home</b>.';
  } else if (installEvt) {
    text.innerHTML = '<b>Installa l\'app sul telefono</b>: avrai l\'icona GS sulla schermata Home e funzionerà anche senza rete.';
    btn.hidden = false;
  } else if (android) {
    text.innerHTML = '<b>Installa l\'app:</b> menu <b>⋮</b> di Chrome in alto a destra → <b>Installa app</b> (o <b>Aggiungi a schermata Home</b>).';
  } else { box.hidden = true; return; }
  box.hidden = false;
  btn.onclick = async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; installBanner(); };
  $('#install-close').onclick = () => { sessionStorage.setItem('noInstall', '1'); box.hidden = true; };
}
main();
