/* ═══════════════════════ PCB Mill Studio — App Logic ════════════════════ */

// ── State ────────────────────────────────────────────────────────────────
const state = {
  sessionId: null,
  isoGcode: null,
  drlGcode: null,
  cutGcode: null,
  activeGcode: null,       // what will be sent on Start
  cncConnected: false,
  jobRunning: false,
  jogStep: 0.1,
};

// ── Init canvas ──────────────────────────────────────────────────────────
const pcbCanvas = new PCBCanvas(document.getElementById('preview-canvas'));

// ── Init G-code viewer ────────────────────────────────────────────────────
const gcodeViewer = new GcodeViewer({
  panelEl:  document.getElementById('gcode-viewer-panel'),
  gutterEl: document.getElementById('gv-gutter'),
  codeEl:   document.getElementById('gv-code'),
  titleEl:  document.getElementById('gv-title'),
  statsEl:  document.getElementById('viewer-stats'),
});

// Track which gcode is active in the viewer
state.viewerGcodeKey = null;  // 'iso' | 'drl' | 'cut' | 'custom'

// ── Init WebSocket ───────────────────────────────────────────────────────
const ws = new SerialWS(handleWsMessage);
ws.connect();

// ── Helpers ──────────────────────────────────────────────────────────────

function log(text, cls = '') {
  const el = document.getElementById('serial-log');
  const line = document.createElement('div');
  line.className = 'log-line ' + cls;
  line.textContent = `[${new Date().toLocaleTimeString()}] ${text}`;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
  // Limit log length
  while (el.children.length > 500) el.removeChild(el.firstChild);
}

function setStatus(text, badge = 'idle') {
  document.getElementById('grbl-status-badge').textContent = text;
  document.getElementById('grbl-status-badge').className = `badge badge-${badge.toLowerCase()}`;
}

function setPos(pos) {
  document.getElementById('grbl-pos').textContent =
    `X:${pos.x.toFixed(3)} Y:${pos.y.toFixed(3)} Z:${pos.z.toFixed(3)}`;
}

function statusMsg(id, text, cls = '') {
  const el = document.getElementById(id);
  if (el) { el.textContent = text; el.className = 'status-msg ' + cls; }
}

async function apiPost(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({ detail: r.statusText }));
    throw new Error(err.detail || r.statusText);
  }
  return r;
}

function downloadBlob(text, filename) {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}

// ── Tabs ─────────────────────────────────────────────────────────────────

document.querySelectorAll('.tab').forEach(btn => {
  btn.addEventListener('click', () => {
    const tabId = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${tabId}`).classList.add('active');

    // Show/hide viewer panel vs canvas
    const viewerPanel = document.getElementById('gcode-viewer-panel');
    const canvas = document.getElementById('preview-canvas');
    const canvasCoords = document.getElementById('canvas-coords');
    if (tabId === 'viewer') {
      viewerPanel.style.display = 'flex';
      canvas.style.display = 'none';
      canvasCoords.style.display = 'none';
      // Auto-load active gcode if available
      _autoLoadViewer();
    } else {
      viewerPanel.style.display = 'none';
      canvas.style.display = 'block';
      canvasCoords.style.display = '';
    }
  });
});

// ── Accordion ────────────────────────────────────────────────────────────

document.querySelectorAll('.acc-header').forEach(btn => {
  btn.addEventListener('click', () => {
    const id = btn.dataset.acc;
    const body = document.getElementById(`acc-${id}`);
    const isOpen = body.classList.contains('open');
    // Close all
    document.querySelectorAll('.acc-body').forEach(b => b.classList.remove('open'));
    document.querySelectorAll('.acc-header').forEach(h => h.classList.remove('open'));
    if (!isOpen) {
      body.classList.add('open');
      btn.classList.add('open');
    }
  });
});

// ── Drop zone / file upload ───────────────────────────────────────────────

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', e => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) uploadFile(fileInput.files[0]);
});

async function uploadFile(file) {
  statusMsg('upload-status', `Uploading ${file.name}…`, 'warn');
  const fd = new FormData();
  fd.append('file', file);

  try {
    const r = await fetch('/api/upload', { method: 'POST', body: fd });
    if (!r.ok) throw new Error((await r.json()).detail || r.statusText);
    const data = await r.json();

    state.sessionId = data.session_id;
    statusMsg('upload-status', `Loaded: ${data.layers_detected.join(', ')} — ${data.drill_count} drill holes`, 'ok');

    if (data.errors && data.errors.length) {
      data.errors.forEach(e => log('WARN: ' + e, 'warn'));
    }

    // Render preview
    pcbCanvas.setData(data);

    // Show layers section
    document.getElementById('layers-section').style.display = '';
    renderLayersList(data);

    // Update canvas info
    const b = data.bounds;
    const w = (b.maxx - b.minx).toFixed(1);
    const h = (b.maxy - b.miny).toFixed(1);
    document.getElementById('canvas-info').textContent = `${file.name} — ${w} × ${h} mm`;
    document.getElementById('board-info').textContent =
      `${w} × ${h} mm | ${data.drill_count} holes`;

    // Enable generate buttons (need session)
    document.querySelectorAll('[id^="btn-gen-"]').forEach(b => b.disabled = false);

    log(`Loaded ${file.name}: layers=[${data.layers_detected.join(',')}]`, 'info');
  } catch (err) {
    statusMsg('upload-status', `Error: ${err.message}`, 'err');
    log(`Upload error: ${err.message}`, 'error');
  }
}

function renderLayersList(data) {
  const colors = {
    copper_front: '#d4a017', copper_back: '#1e8bc3',
    outline: '#00ff88', silk_front: '#eeeeee',
    mask_front: '#88aaff', drill: '#888888',
  };
  const el = document.getElementById('layers-list');
  el.innerHTML = '';
  const layers = [...data.layers_detected];
  if (data.drill_count > 0 && !layers.includes('drill')) layers.push('drill');
  for (const name of layers) {
    const div = document.createElement('div');
    div.className = 'layer-item';
    div.innerHTML = `
      <span class="layer-dot" style="background:${colors[name] || '#888'}"></span>
      <span class="layer-name">${name.replace(/_/g, ' ')}</span>
    `;
    el.appendChild(div);
  }
}

// ── Canvas visibility checkboxes ─────────────────────────────────────────

// Canvas visibility checkboxes
document.getElementById('chk-bed').addEventListener('change', e => {
  pcbCanvas.showMachineBed = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-grid').addEventListener('change', e => {
  pcbCanvas.showGrid = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-copper').addEventListener('change', e => {
  pcbCanvas.showCopper = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-drills').addEventListener('change', e => {
  pcbCanvas.showDrills = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-outline').addEventListener('change', e => {
  pcbCanvas.showOutline = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-toolpath').addEventListener('change', e => {
  pcbCanvas.showToolpath = e.target.checked; pcbCanvas.render();
});
document.getElementById('chk-tool').addEventListener('change', e => {
  pcbCanvas.showTool = e.target.checked; pcbCanvas.render();
});
document.getElementById('btn-fit').addEventListener('click', () => pcbCanvas.fitToView());
document.getElementById('btn-fit-board').addEventListener('click', () => pcbCanvas.fitToBoard());

// ── G-code generation ─────────────────────────────────────────────────────

function getIsoParams() {
  return {
    session_id: state.sessionId,
    tool_diameter: +document.getElementById('iso-diam').value,
    tool_angle: +document.getElementById('iso-angle').value,
    depth: +document.getElementById('iso-depth').value,
    feed_xy: +document.getElementById('iso-feed-xy').value,
    feed_z: +document.getElementById('iso-feed-z').value,
    travel_speed: +document.getElementById('iso-travel').value,
    safe_z: +document.getElementById('iso-safe-z').value,
    passes: +document.getElementById('iso-passes').value,
    spindle_speed: +document.getElementById('iso-spindle').value,
  };
}

function getDrlParams() {
  return {
    session_id: state.sessionId,
    drill_depth: +document.getElementById('drl-depth').value,
    feed_z: +document.getElementById('drl-feed-z').value,
    safe_z: +document.getElementById('drl-safe-z').value,
    spindle_speed: +document.getElementById('drl-spindle').value,
  };
}

function getCutParams() {
  return {
    session_id: state.sessionId,
    tool_diameter: +document.getElementById('cut-diam').value,
    total_depth: +document.getElementById('cut-total').value,
    depth_per_pass: +document.getElementById('cut-per-pass').value,
    feed_xy: +document.getElementById('cut-feed-xy').value,
    feed_z: +document.getElementById('cut-feed-z').value,
    safe_z: +document.getElementById('cut-safe-z').value,
    spindle_speed: +document.getElementById('cut-spindle').value,
  };
}

async function generateGcode(endpoint, params, gcodeKey, dlBtn, sendBtn, filename) {
  if (!state.sessionId) return alert('Upload a Gerber ZIP first.');
  try {
    log(`Generating ${filename}…`, 'info');
    const r = await apiPost(endpoint, params);
    const text = await r.text();
    state[gcodeKey] = text;
    document.getElementById(dlBtn).disabled = false;
    document.getElementById(sendBtn).disabled = !state.cncConnected;
    // Enable view button (id pattern: btn-view-iso / btn-view-drl / btn-view-cut)
    const viewBtnId = dlBtn.replace('dl', 'view');
    const viewBtn = document.getElementById(viewBtnId);
    if (viewBtn) viewBtn.disabled = false;

    log(`${filename} generated (${text.split('\n').length} lines)`, 'ok');

    // Fetch and show toolpaths on canvas
    const tpR = await fetch(`/api/toolpaths/${state.sessionId}`);
    if (tpR.ok) pcbCanvas.setToolpaths(await tpR.json());

  } catch (err) {
    log(`Generation error: ${err.message}`, 'error');
    alert(`Generation failed:\n${err.message}`);
  }
}

document.getElementById('btn-gen-iso').addEventListener('click', () =>
  generateGcode('/api/generate/isolation', getIsoParams(), 'isoGcode', 'btn-dl-iso', 'btn-send-iso', 'isolation.gcode'));

document.getElementById('btn-gen-drl').addEventListener('click', () =>
  generateGcode('/api/generate/drill', getDrlParams(), 'drlGcode', 'btn-dl-drl', 'btn-send-drl', 'drill.gcode'));

document.getElementById('btn-gen-cut').addEventListener('click', () =>
  generateGcode('/api/generate/cutout', getCutParams(), 'cutGcode', 'btn-dl-cut', 'btn-send-cut', 'cutout.gcode'));

// Download buttons
document.getElementById('btn-dl-iso').addEventListener('click', () => downloadBlob(state.isoGcode, 'isolation.gcode'));
document.getElementById('btn-dl-drl').addEventListener('click', () => downloadBlob(state.drlGcode, 'drill.gcode'));
document.getElementById('btn-dl-cut').addEventListener('click', () => downloadBlob(state.cutGcode, 'cutout.gcode'));

// View buttons — open viewer tab with that gcode
document.getElementById('btn-view-iso').addEventListener('click', () => openViewer('iso'));
document.getElementById('btn-view-drl').addEventListener('click', () => openViewer('drl'));
document.getElementById('btn-view-cut').addEventListener('click', () => openViewer('cut'));

// Send to CNC buttons
document.getElementById('btn-send-iso').addEventListener('click', () => { state.activeGcode = state.isoGcode; scheduleJob(); });
document.getElementById('btn-send-drl').addEventListener('click', () => { state.activeGcode = state.drlGcode; scheduleJob(); });
document.getElementById('btn-send-cut').addEventListener('click', () => { state.activeGcode = state.cutGcode; scheduleJob(); });

function scheduleJob() {
  if (!state.activeGcode) return;
  // Pre-load into viewer so it's ready to track execution
  gcodeViewer.load(state.activeGcode, GCODE_NAMES[state.viewerGcodeKey] || 'gcode.gcode');
  // Switch to CNC tab
  document.querySelector('.tab[data-tab="cnc"]').click();
  document.getElementById('btn-start').disabled = false;
  log('G-code loaded and ready to send. Press ▶ Start.', 'info');
}

// ── Serial port ───────────────────────────────────────────────────────────

document.getElementById('btn-scan-ports').addEventListener('click', async () => {
  try {
    const r = await fetch('/api/serial/ports');
    const data = await r.json();
    const sel = document.getElementById('port-select');
    sel.innerHTML = '';
    if (!data.ports.length) {
      sel.innerHTML = '<option value="">No ports found</option>';
      return;
    }
    for (const p of data.ports) {
      const opt = document.createElement('option');
      opt.value = p.port;
      opt.textContent = `${p.port}${p.preferred ? ' ★' : ''} — ${p.description}`;
      if (p.preferred) opt.selected = true;
      sel.appendChild(opt);
    }
    log(`Found ${data.ports.length} port(s)`, 'info');
  } catch (err) {
    log('Port scan error: ' + err.message, 'error');
  }
});

document.getElementById('btn-connect').addEventListener('click', async () => {
  const port = document.getElementById('port-select').value;
  if (!port) return alert('Select a port first.');
  try {
    await apiPost('/api/serial/connect', { port, baud_rate: 115200 });
    state.cncConnected = true;
    log(`Connected to ${port}`, 'ok');
    document.getElementById('btn-connect').disabled = true;
    document.getElementById('btn-disconnect').disabled = false;
    document.getElementById('btn-start').disabled = !state.activeGcode;
    document.getElementById('btn-estop').disabled = false;
    // Enable send buttons if gcode is generated
    if (state.isoGcode) document.getElementById('btn-send-iso').disabled = false;
    if (state.drlGcode) document.getElementById('btn-send-drl').disabled = false;
    if (state.cutGcode) document.getElementById('btn-send-cut').disabled = false;
  } catch (err) {
    log(`Connect error: ${err.message}`, 'error');
  }
});

document.getElementById('btn-disconnect').addEventListener('click', async () => {
  try {
    await fetch('/api/serial/disconnect', { method: 'POST' });
    state.cncConnected = false;
    setStatus('Disconnected', 'disconnected');
    log('Disconnected', 'warn');
    document.getElementById('btn-connect').disabled = false;
    document.getElementById('btn-disconnect').disabled = true;
  } catch (err) {
    log('Disconnect error: ' + err.message, 'error');
  }
});

// ── Jogging ───────────────────────────────────────────────────────────────

document.querySelectorAll('.step-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.step-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    state.jogStep = parseFloat(btn.dataset.step);
  });
});

document.querySelectorAll('.jog-btn[data-axis]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (!state.cncConnected) return;
    const axis = btn.dataset.axis;
    const sign = parseFloat(btn.dataset.sign);
    const dist = sign * state.jogStep;
    ws.jog(axis, dist, 500);
    log(`Jog ${axis}${dist > 0 ? '+' : ''}${dist}mm`, 'sent');
  });
});

document.getElementById('btn-home').addEventListener('click', () => {
  if (!state.cncConnected) return;
  if (!confirm('Run homing cycle ($H)?')) return;
  ws.sendCommand('$H');
  log('Homing…', 'sent');
});


document.getElementById('btn-unlock').addEventListener('click', () => {
  if (!state.cncConnected) return;
  ws.sendCommand('$X');
  log('Unlock sent', 'sent');
});

// ── Job control ───────────────────────────────────────────────────────────

document.getElementById('btn-start').addEventListener('click', () => {
  if (!state.activeGcode || !state.cncConnected) return;
  ws.startJob(state.activeGcode);
  state.jobRunning = true;
  document.getElementById('progress-bar-wrap').style.display = '';
  document.getElementById('btn-start').disabled = true;
  document.getElementById('btn-pause').disabled = false;
  document.getElementById('btn-resume').disabled = true;
  log('Job started', 'ok');
});

document.getElementById('btn-pause').addEventListener('click', () => {
  ws.pause();
  document.getElementById('btn-pause').disabled = true;
  document.getElementById('btn-resume').disabled = false;
  log('Feed hold sent', 'warn');
});

document.getElementById('btn-resume').addEventListener('click', () => {
  ws.resume();
  document.getElementById('btn-pause').disabled = false;
  document.getElementById('btn-resume').disabled = true;
  log('Resume sent', 'ok');
});

document.getElementById('btn-estop').addEventListener('click', () => {
  ws.estop();
  state.jobRunning = false;
  document.getElementById('btn-start').disabled = false;
  document.getElementById('btn-pause').disabled = true;
  document.getElementById('btn-resume').disabled = true;
  log('EMERGENCY STOP', 'error');
});

document.getElementById('btn-clear-log').addEventListener('click', () => {
  document.getElementById('serial-log').innerHTML = '';
});

// ── WebSocket message handler ─────────────────────────────────────────────

function handleWsMessage(type, msg) {
  switch (type) {

    case 'ws_open':
      log('WebSocket connected to backend', 'info');
      break;

    case 'ws_close':
      log('WebSocket disconnected, reconnecting…', 'warn');
      break;

    case 'connected':
      setStatus('Connected', 'connected');
      break;

    case 'disconnected':
      setStatus('Disconnected', 'disconnected');
      state.cncConnected = false;
      break;

    case 'status': {
      const s = msg.status || 'Unknown';
      const badgeMap = { Idle: 'connected', Run: 'run', Hold: 'hold', Alarm: 'alarm', Home: 'hold' };
      setStatus(s, badgeMap[s] || 'idle');
      if (msg.position) {
        setPos(msg.position);
        // Update tool crosshair on canvas
        pcbCanvas.setToolPosition(msg.position.x, msg.position.y, msg.position.z);
      }
      break;
    }

    case 'response': {
      const text = msg.data || '';
      let cls = 'log-line';
      if (text === 'ok') cls = 'ok';
      else if (text.startsWith('error')) cls = 'error';
      else if (text.startsWith('<')) cls = 'status';  // status lines — suppress if noisy
      else if (text.startsWith('ALARM')) cls = 'error';
      if (!text.startsWith('<')) log(text, cls);  // skip raw status lines
      break;
    }

    case 'progress': {
      const pct = msg.total > 0 ? (msg.current / msg.total * 100) : 0;
      document.getElementById('progress-fill').style.width = pct.toFixed(1) + '%';
      document.getElementById('progress-label').textContent = `${msg.current} / ${msg.total}`;
      // Update viewer executing line
      if (gcodeViewer.rawLines.length > 0) {
        const idx = _resolveViewerLineIndex(msg.line || '');
        if (idx >= 0 && idx < gcodeViewer.rawLines.length) {
          gcodeViewer.setExecutingLine(idx);
        }
      }
      // Update toolpath execution coloring on canvas
      // Rough approximation: map progress ratio to path segments
      const ratio = msg.total > 0 ? msg.current / msg.total : 0;
      for (const [name, tp] of Object.entries(pcbCanvas.toolpaths)) {
        const total = (tp.paths || []).length;
        pcbCanvas.setExecutedSegments(name, Math.floor(ratio * total));
      }
      break;
    }

    case 'job_done':
      state.jobRunning = false;
      document.getElementById('btn-start').disabled = false;
      document.getElementById('btn-pause').disabled = true;
      document.getElementById('btn-resume').disabled = true;
      document.getElementById('progress-fill').style.width = '100%';
      gcodeViewer.resetExecution();
      pcbCanvas.resetExecution();
      log('Job complete ✓', 'ok');
      break;

    case 'job_started':
      log('Streaming started…', 'info');
      break;

    case 'job_stopped':
      state.jobRunning = false;
      document.getElementById('btn-start').disabled = false;
      document.getElementById('btn-pause').disabled = true;
      document.getElementById('btn-resume').disabled = true;
      gcodeViewer.resetExecution();
      pcbCanvas.resetExecution();
      log('Job stopped', 'warn');
      break;

    case 'error':
      log('Error: ' + (msg.data || ''), 'error');
      break;
  }
}

// ── G-code viewer controls ────────────────────────────────────────────────

const GCODE_KEYS = { iso: 'isoGcode', drl: 'drlGcode', cut: 'cutGcode' };
const GCODE_NAMES = { iso: 'isolation.gcode', drl: 'drill.gcode', cut: 'cutout.gcode', custom: 'custom.gcode' };

function openViewer(key) {
  state.viewerGcodeKey = key;
  // Switch to viewer tab
  document.querySelector('.tab[data-tab="viewer"]').click();
  // Highlight the right file-select button
  document.querySelectorAll('.viewer-file-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.gcode === key);
  });
}

function _autoLoadViewer() {
  const key = state.viewerGcodeKey || 'iso';
  _loadViewerGcode(key);
}

function _loadViewerGcode(key) {
  if (key === 'custom') return; // handled by file input

  const stateKey = GCODE_KEYS[key];
  const text = state[stateKey];
  if (!text) {
    document.getElementById('gv-title').textContent = `${GCODE_NAMES[key]} — not generated yet`;
    gcodeViewer.codeEl.innerHTML = '<span class="gv-cmt">; Generate G-code first from the G-code tab.</span>';
    gcodeViewer.gutter.innerHTML = '<span class="gutter-line">1</span>';
    ['stat-lines','stat-moves','stat-time','stat-dist'].forEach(id => document.getElementById(id).textContent = '—');
    return;
  }
  gcodeViewer.load(text, GCODE_NAMES[key]);
}

// File-select buttons in viewer sidebar
document.querySelectorAll('.viewer-file-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.viewer-file-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const key = btn.dataset.gcode;
    state.viewerGcodeKey = key;

    if (key === 'custom') {
      document.getElementById('custom-gcode-input').click();
    } else {
      _loadViewerGcode(key);
    }
  });
});

// Custom file upload
document.getElementById('custom-gcode-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    state.customGcode = ev.target.result;
    gcodeViewer.load(ev.target.result, file.name);
    state.viewerGcodeKey = 'custom';
    log(`Loaded external file: ${file.name}`, 'info');
  };
  reader.readAsText(file);
});

// Viewer download / send buttons
document.getElementById('viewer-btn-dl').addEventListener('click', () => {
  const key = state.viewerGcodeKey;
  const text = key === 'custom' ? state.customGcode : state[GCODE_KEYS[key]];
  if (text) downloadBlob(text, GCODE_NAMES[key] || 'gcode.gcode');
});

document.getElementById('viewer-btn-send').addEventListener('click', () => {
  const key = state.viewerGcodeKey;
  const text = gcodeViewer.getText(); // use potentially-edited content
  if (!text) return alert('No G-code loaded.');
  if (!state.cncConnected) return alert('Connect to CNC first.');
  // Store back so Start uses edited version
  if (key && GCODE_KEYS[key]) state[GCODE_KEYS[key]] = text;
  state.activeGcode = text;
  // Switch to CNC tab
  document.querySelector('.tab[data-tab="cnc"]').click();
  document.getElementById('btn-start').disabled = false;
  log(`G-code from viewer loaded (${text.split('\n').length} lines). Press ▶ Start.`, 'info');
});

// ── Find bar ─────────────────────────────────────────────────────────────

document.getElementById('gv-btn-find').addEventListener('click', () => {
  const bar = document.getElementById('gv-find-bar');
  bar.style.display = bar.style.display === 'none' ? 'flex' : 'none';
  if (bar.style.display !== 'none') document.getElementById('gv-find-input').focus();
});

document.getElementById('gv-find-input').addEventListener('input', (e) => {
  const count = gcodeViewer.find(e.target.value);
  document.getElementById('gv-find-count').textContent = count ? `${count} result${count !== 1 ? 's' : ''}` : 'No results';
});

document.getElementById('gv-find-next').addEventListener('click', () => gcodeViewer.findNext());
document.getElementById('gv-find-prev').addEventListener('click', () => gcodeViewer.findPrev());
document.getElementById('gv-find-close').addEventListener('click', () => {
  document.getElementById('gv-find-bar').style.display = 'none';
  gcodeViewer.find('');
});

document.getElementById('gv-find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.shiftKey ? gcodeViewer.findPrev() : gcodeViewer.findNext(); }
  if (e.key === 'Escape') document.getElementById('gv-find-close').click();
});

// ── Word wrap toggle ──────────────────────────────────────────────────────
document.getElementById('gv-wrap').addEventListener('change', (e) => {
  document.getElementById('gv-code').classList.toggle('wrap', e.target.checked);
});

// ── Track execution lines in viewer ──────────────────────────────────────

function _resolveViewerLineIndex(gcodeLineText) {
  // Map the executed gcode line back to line index in viewer
  const lines = gcodeViewer.rawLines;
  for (let i = gcodeViewer.currentLine + 1; i < lines.length; i++) {
    if (lines[i].trim() === gcodeLineText.trim()) return i;
  }
  return gcodeViewer.currentLine + 1;
}

// ── Feed Rate & Spindle Overrides ────────────────────────────────────────
// GRBL real-time override bytes (v1.1):
//   0x90 = Feed +10%   0x91 = Feed -10%   0x92 = Feed reset 100%
//   0x93 = Feed +1%    0x94 = Feed -1%
//   0x99 = Spindle +10%  0x9A = Spindle -10%  0x9B = Spindle reset
//   0x9C = Spindle +1%   0x9D = Spindle -1%
// We send via the command channel as raw characters.

let _lastFeedPct    = 100;
let _lastSpindlePct = 100;

function _sendOverride(byte) {
  if (!state.cncConnected) return;
  ws.send({ type: 'command', data: String.fromCharCode(byte) });
}

function _applyFeedOverride(newPct) {
  const delta = newPct - _lastFeedPct;
  const steps10 = Math.round(delta / 10);
  const byte = steps10 > 0 ? 0x90 : 0x91;
  for (let i = 0; i < Math.abs(steps10); i++) _sendOverride(byte);
  _lastFeedPct = newPct;
}

function _applySpindleOverride(newPct) {
  const delta = newPct - _lastSpindlePct;
  const steps10 = Math.round(delta / 10);
  const byte = steps10 > 0 ? 0x99 : 0x9A;
  for (let i = 0; i < Math.abs(steps10); i++) _sendOverride(byte);
  _lastSpindlePct = newPct;
}

document.getElementById('ovr-feed').addEventListener('input', (e) => {
  const pct = +e.target.value;
  document.getElementById('ovr-feed-val').textContent = `${pct}%`;
  document.getElementById('ovr-feed-val').style.color = pct !== 100 ? 'var(--yellow)' : 'var(--text)';
});
document.getElementById('ovr-feed').addEventListener('change', (e) => {
  _applyFeedOverride(+e.target.value);
});
document.getElementById('ovr-feed-reset').addEventListener('click', () => {
  document.getElementById('ovr-feed').value = 100;
  document.getElementById('ovr-feed-val').textContent = '100%';
  document.getElementById('ovr-feed-val').style.color = 'var(--text)';
  _sendOverride(0x92); // Feed reset
  _lastFeedPct = 100;
});

document.getElementById('ovr-spindle').addEventListener('input', (e) => {
  const pct = +e.target.value;
  document.getElementById('ovr-spindle-val').textContent = `${pct}%`;
  document.getElementById('ovr-spindle-val').style.color = pct !== 100 ? 'var(--yellow)' : 'var(--text)';
});
document.getElementById('ovr-spindle').addEventListener('change', (e) => {
  _applySpindleOverride(+e.target.value);
});
document.getElementById('ovr-spindle-reset').addEventListener('click', () => {
  document.getElementById('ovr-spindle').value = 100;
  document.getElementById('ovr-spindle-val').textContent = '100%';
  document.getElementById('ovr-spindle-val').style.color = 'var(--text)';
  _sendOverride(0x9B); // Spindle reset
  _lastSpindlePct = 100;
});

// ── Zero XYZ also updates PCB origin position on canvas ───────────────────

document.getElementById('btn-zero').addEventListener('click', () => {
  if (!state.cncConnected) return;
  ws.sendCommand('G92 X0 Y0 Z0');
  // The current machine position becomes the PCB origin
  const pos = { x: pcbCanvas.toolX || 0, y: pcbCanvas.toolY || 0 };
  pcbCanvas.originMachineX = pos.x;
  pcbCanvas.originMachineY = pos.y;
  pcbCanvas.render();
  log('Zero XYZ set — PCB origin updated on canvas', 'sent');
});

// Scan ports on load
setTimeout(() => document.getElementById('btn-scan-ports').click(), 500);
