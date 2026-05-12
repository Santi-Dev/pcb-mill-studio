/**
 * PCBCanvas — Canvas 2D renderer for PCB layers, toolpaths and CNC machine state.
 * Features: pan/zoom, 3018 Pro bed simulation, real-time tool crosshair,
 *           metric grid, executed-vs-pending toolpath coloring.
 */
class PCBCanvas {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.ctx    = canvasEl.getContext('2d');

    this.layers    = {};
    this.toolpaths = {};
    this.bounds    = { minx: 0, miny: 0, maxx: 100, maxy: 100 };

    // CNC 3018 Pro physical work envelope (mm)
    this.machineW = 300;
    this.machineH = 180;

    // Tool position in WORK coordinates (mm), updated from GRBL status
    this.toolX = null;
    this.toolY = null;
    this.toolZ = null;

    // Toolpath execution state
    // executedSegments[tpName] = number of segments already done
    this.executedSegments = {};

    // Visibility flags
    this.showMachineBed = true;
    this.showGrid       = true;
    this.showCopper     = true;
    this.showDrills     = true;
    this.showOutline    = true;
    this.showToolpath   = true;
    this.showTool       = true;

    // Viewport transform (world mm → canvas px)
    this.scale = 1;
    this.panX  = 0;
    this.panY  = 0;

    // Pan drag state
    this._dragging  = false;
    this._dragStart = null;
    this._panStart  = null;

    // PCB origin in machine coordinates (set via Zero XYZ)
    // Default: board is centered on machine
    this.originMachineX = 0;
    this.originMachineY = 0;

    this._setupEvents();
    this._resizeObserver();
  }

  // ── Data API ──────────────────────────────────────────────────────

  setData(data) {
    if (data.preview) this.layers = data.preview;
    if (data.bounds)  this.bounds = data.bounds;
    this.toolpaths        = {};
    this.executedSegments = {};
    this.fitToView();
    this.render();
  }

  setToolpaths(tpData) {
    this.toolpaths        = tpData || {};
    this.executedSegments = {};
    this.render();
  }

  /** Called from WebSocket progress messages. */
  setToolPosition(x, y, z) {
    this.toolX = x;
    this.toolY = y;
    this.toolZ = z;
    this.render();
  }

  /** Mark how many path segments of a toolpath layer are "done". */
  setExecutedSegments(tpName, count) {
    this.executedSegments[tpName] = count;
    this.render();
  }

  resetExecution() {
    this.executedSegments = {};
    this.render();
  }

  // ── Viewport ──────────────────────────────────────────────────────

  fitToView() {
    // Fit the MACHINE BED into canvas with 40px padding
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const pad = 48;

    const scaleX = (cw - pad) / this.machineW;
    const scaleY = (ch - pad) / this.machineH;
    this.scale = Math.min(scaleX, scaleY);

    // Center machine bed in canvas
    this.panX = (cw - this.machineW * this.scale) / 2;
    this.panY = (ch - this.machineH * this.scale) / 2;
    this.render();
  }

  fitToBoard() {
    const w = this.bounds.maxx - this.bounds.minx || 50;
    const h = this.bounds.maxy - this.bounds.miny || 50;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const pad = 60;

    this.scale = Math.min((cw - pad) / w, (ch - pad) / h);

    // Center board on canvas, accounting for its origin on the machine
    const boardScreenX = this.originMachineX * this.scale;
    const boardScreenY = this.originMachineY * this.scale;
    this.panX = (cw - w * this.scale) / 2 - boardScreenX;
    this.panY = (ch - h * this.scale) / 2 - boardScreenY;
    this.render();
  }

  // Machine coordinate (mm) → canvas pixel
  // Machine origin = machine home (0,0). PCB origin offset by originMachineX/Y
  _mx(x) { return this.panX + x * this.scale; }
  _my(y) { return this.panY + (this.machineH - y) * this.scale; }

  // PCB/work coordinate (mm) → canvas pixel
  _wx(x) { return this._mx(x + this.originMachineX); }
  _wy(y) { return this._my(y + this.originMachineY); }

  // Canvas pixel → world mm (work coords)
  worldFromCanvas(px, py) {
    const machX = (px - this.panX) / this.scale;
    const machY = this.machineH - (py - this.panY) / this.scale;
    return { x: machX - this.originMachineX, y: machY - this.originMachineY };
  }

  // Canvas pixel → machine mm
  machineFromCanvas(px, py) {
    return {
      x: (px - this.panX) / this.scale,
      y: this.machineH - (py - this.panY) / this.scale,
    };
  }

  // ── Rendering ─────────────────────────────────────────────────────

  render() {
    const ctx = this.ctx;
    const { width: cw, height: ch } = this.canvas;

    ctx.clearRect(0, 0, cw, ch);

    // ① Canvas background
    ctx.fillStyle = '#080e08';
    ctx.fillRect(0, 0, cw, ch);

    // ② Machine bed
    if (this.showMachineBed) this._drawMachineBed();

    // ③ Grid (inside bed)
    if (this.showGrid) this._drawGrid();

    // ④ PCB board area
    this._drawBoardArea();

    // ⑤ PCB layers
    this._drawLayers();

    // ⑥ Toolpaths (executed + pending)
    if (this.showToolpath) this._drawToolpaths();

    // ⑦ Tool crosshair
    if (this.showTool && this.toolX !== null) this._drawToolCrosshair();

    // ⑧ Axis labels & ruler ticks on bed edge
    this._drawAxisLabels();
  }

  // ── Machine bed ───────────────────────────────────────────────────

  _drawMachineBed() {
    const ctx = this.ctx;
    const x0 = this._mx(0), y0 = this._my(this.machineH);
    const w  = this.machineW * this.scale;
    const h  = this.machineH * this.scale;

    // Bed surface
    ctx.fillStyle = '#0e1a0e';
    ctx.fillRect(x0, y0, w, h);

    // Bed border
    ctx.strokeStyle = '#1e3a1e';
    ctx.lineWidth = 2;
    ctx.setLineDash([]);
    ctx.strokeRect(x0, y0, w, h);

    // Machine label
    ctx.fillStyle = '#1e3a1e';
    ctx.font = `bold ${Math.max(10, 12 * this.scale / 2)}px monospace`;
    ctx.textAlign = 'right';
    ctx.fillText('CNC 3018 Pro  300×180mm', x0 + w - 6, y0 + 14);
    ctx.textAlign = 'left';
  }

  // ── Metric grid ───────────────────────────────────────────────────

  _drawGrid() {
    const ctx = this.ctx;

    // Adaptive grid spacing: 1, 5, 10, 25, 50mm depending on zoom
    const minPx = 20; // minimum pixel spacing between lines
    const spacings = [1, 2, 5, 10, 25, 50];
    let spacing = spacings.find(s => s * this.scale >= minPx) || 50;

    const x0 = this._mx(0), y0 = this._my(this.machineH);
    const x1 = this._mx(this.machineW), y1 = this._my(0);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.clip();

    const isMajor = v => spacing >= 10 ? v % (spacing * 5) === 0 : v % (spacing * 10) === 0;

    // Vertical lines (X)
    for (let x = 0; x <= this.machineW; x += spacing) {
      const px = this._mx(x);
      ctx.beginPath();
      ctx.moveTo(px, y0);
      ctx.lineTo(px, y1);
      ctx.strokeStyle = isMajor(x) ? 'rgba(60,100,60,0.5)' : 'rgba(30,60,30,0.35)';
      ctx.lineWidth = isMajor(x) ? 0.8 : 0.4;
      ctx.setLineDash([]);
      ctx.stroke();
    }

    // Horizontal lines (Y)
    for (let y = 0; y <= this.machineH; y += spacing) {
      const py = this._my(y);
      ctx.beginPath();
      ctx.moveTo(x0, py);
      ctx.lineTo(x1, py);
      ctx.strokeStyle = isMajor(y) ? 'rgba(60,100,60,0.5)' : 'rgba(30,60,30,0.35)';
      ctx.lineWidth = isMajor(y) ? 0.8 : 0.4;
      ctx.stroke();
    }

    ctx.restore();
  }

  // ── Board area ────────────────────────────────────────────────────

  _drawBoardArea() {
    const ctx = this.ctx;
    const w = (this.bounds.maxx - this.bounds.minx) * this.scale;
    const h = (this.bounds.maxy - this.bounds.miny) * this.scale;
    if (w <= 0 || h <= 0) return;

    const bx = this._wx(this.bounds.minx);
    const by = this._wy(this.bounds.maxy);

    // FR4 board fill
    ctx.fillStyle = '#0f2210';
    ctx.fillRect(bx, by, w, h);

    // Board border
    ctx.strokeStyle = 'rgba(0,255,136,0.3)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(bx, by, w, h);
    ctx.setLineDash([]);
  }

  // ── PCB Layers ────────────────────────────────────────────────────

  _drawLayers() {
    const ctx = this.ctx;
    const layerOrder = ['outline', 'mask_front', 'silk_front', 'copper_back', 'copper_front', 'drill'];

    for (const name of layerOrder) {
      const layer = this.layers[name];
      if (!layer || !this._layerVisible(name)) continue;

      ctx.fillStyle   = layer.color;
      ctx.strokeStyle = layer.color;
      ctx.setLineDash([]);

      if (layer.polygons) {
        for (const poly of layer.polygons) {
          this._drawPolygon(poly.exterior, poly.interiors);
        }
      }

      if (layer.circles) {
        for (const [cx, cy, r] of layer.circles) {
          const sx = this._wx(cx);
          const sy = this._wy(cy);
          const sr = Math.max(r * this.scale, 1.5);
          ctx.beginPath();
          ctx.arc(sx, sy, sr, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  _layerVisible(name) {
    if (name.includes('copper') && !this.showCopper) return false;
    if (name === 'drill'  && !this.showDrills)  return false;
    if (name === 'outline' && !this.showOutline) return false;
    return true;
  }

  // ── Toolpaths with execution state ────────────────────────────────

  _drawToolpaths() {
    const ctx = this.ctx;
    ctx.lineWidth = 1.2;

    for (const [name, tp] of Object.entries(this.toolpaths)) {
      const paths = tp.paths || [];
      const done  = this.executedSegments[name] || 0;

      paths.forEach((path, i) => {
        if (i < done) {
          // Executed: bright green
          ctx.strokeStyle = 'rgba(63,185,80,0.85)';
          ctx.setLineDash([]);
        } else if (i === done) {
          // Currently milling: white
          ctx.strokeStyle = 'rgba(255,255,255,0.95)';
          ctx.setLineDash([]);
        } else {
          // Pending: original color, dimmed
          const base = tp.color || '#ff44ff';
          ctx.strokeStyle = base + '55';
          ctx.setLineDash([2, 3]);
        }
        this._drawPath(path);
      });

      ctx.setLineDash([]);
    }
  }

  // ── Tool crosshair ────────────────────────────────────────────────

  _drawToolCrosshair() {
    const ctx = this.ctx;
    const sx  = this._wx(this.toolX);
    const sy  = this._wy(this.toolY);
    const sz  = Math.max(14, 20 * Math.min(this.scale / 3, 1));

    // Z-based opacity: tool up → faint, tool down → bright
    const zOpacity = this.toolZ !== null && this.toolZ < 0 ? 1.0 : 0.6;

    ctx.save();
    ctx.globalAlpha = zOpacity;

    // Outer circle (tool reach radius indicator)
    ctx.beginPath();
    ctx.arc(sx, sy, sz * 0.5, 0, Math.PI * 2);
    ctx.strokeStyle = this.toolZ < 0 ? '#3fb950' : '#58a6ff';
    ctx.lineWidth   = 1.5;
    ctx.setLineDash([]);
    ctx.stroke();

    // Crosshair lines
    ctx.strokeStyle = this.toolZ < 0 ? '#3fb950' : '#58a6ff';
    ctx.lineWidth   = 1;

    // Horizontal
    ctx.beginPath();
    ctx.moveTo(sx - sz, sy);
    ctx.lineTo(sx - sz * 0.6, sy);
    ctx.moveTo(sx + sz * 0.6, sy);
    ctx.lineTo(sx + sz, sy);
    ctx.stroke();

    // Vertical
    ctx.beginPath();
    ctx.moveTo(sx, sy - sz);
    ctx.lineTo(sx, sy - sz * 0.6);
    ctx.moveTo(sx, sy + sz * 0.6);
    ctx.lineTo(sx, sy + sz);
    ctx.stroke();

    // Center dot
    ctx.beginPath();
    ctx.arc(sx, sy, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = this.toolZ < 0 ? '#3fb950' : '#58a6ff';
    ctx.fill();

    // Z-depth label (shown when cutting)
    if (this.toolZ !== null && this.toolZ < 0) {
      ctx.fillStyle   = '#3fb950';
      ctx.font        = '10px monospace';
      ctx.textAlign   = 'left';
      ctx.fillText(`Z${this.toolZ.toFixed(2)}`, sx + sz * 0.6, sy - 4);
    }

    ctx.restore();
  }

  // ── Axis labels ───────────────────────────────────────────────────

  _drawAxisLabels() {
    const ctx  = this.ctx;
    const x0   = this._mx(0);
    const y0   = this._my(this.machineH);
    const y1   = this._my(0);

    ctx.fillStyle = '#2a4a2a';
    ctx.font      = '10px monospace';

    // X axis ticks (bottom of bed)
    const spacings = [1, 5, 10, 25, 50];
    const minPx = 40;
    const sp    = spacings.find(s => s * this.scale >= minPx) || 50;

    for (let x = 0; x <= this.machineW; x += sp) {
      const px = this._mx(x);
      ctx.textAlign = 'center';
      ctx.fillText(`${x}`, px, y1 + 14);
    }

    // Y axis ticks (left of bed)
    for (let y = 0; y <= this.machineH; y += sp) {
      const py = this._my(y);
      ctx.textAlign = 'right';
      ctx.fillText(`${y}`, x0 - 4, py + 3);
    }

    // PCB origin marker
    if (this.bounds.maxx > 0) {
      const ox = this._wx(0), oy = this._wy(0);
      ctx.strokeStyle = 'rgba(255,165,0,0.8)';
      ctx.lineWidth   = 1.5;
      ctx.setLineDash([]);
      const s = 8;
      ctx.beginPath();
      ctx.moveTo(ox, oy - s); ctx.lineTo(ox, oy + s);
      ctx.moveTo(ox - s, oy); ctx.lineTo(ox + s, oy);
      ctx.stroke();
      ctx.fillStyle   = 'rgba(255,165,0,0.9)';
      ctx.font        = 'bold 9px monospace';
      ctx.textAlign   = 'left';
      ctx.fillText('W0,0', ox + 6, oy - 4);
    }
  }

  // ── Draw helpers ──────────────────────────────────────────────────

  _drawPolygon(exterior, interiors) {
    const ctx = this.ctx;
    if (!exterior || exterior.length < 2) return;

    ctx.beginPath();
    ctx.moveTo(this._wx(exterior[0][0]), this._wy(exterior[0][1]));
    for (let i = 1; i < exterior.length; i++) {
      ctx.lineTo(this._wx(exterior[i][0]), this._wy(exterior[i][1]));
    }
    ctx.closePath();

    for (const interior of (interiors || [])) {
      if (!interior || interior.length < 2) continue;
      ctx.moveTo(this._wx(interior[0][0]), this._wy(interior[0][1]));
      for (let i = 1; i < interior.length; i++) {
        ctx.lineTo(this._wx(interior[i][0]), this._wy(interior[i][1]));
      }
      ctx.closePath();
    }

    ctx.fill('evenodd');
  }

  _drawPath(coords) {
    const ctx = this.ctx;
    if (!coords || coords.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(this._wx(coords[0][0]), this._wy(coords[0][1]));
    for (let i = 1; i < coords.length; i++) {
      ctx.lineTo(this._wx(coords[i][0]), this._wy(coords[i][1]));
    }
    ctx.stroke();
  }

  // ── Events ────────────────────────────────────────────────────────

  _setupEvents() {
    const canvas = this.canvas;

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      this.panX = mx - (mx - this.panX) * factor;
      this.panY = my - (my - this.panY) * factor;
      this.scale *= factor;
      this.render();
    }, { passive: false });

    canvas.addEventListener('mousedown', (e) => {
      this._dragging  = true;
      this._dragStart = { x: e.clientX, y: e.clientY };
      this._panStart  = { x: this.panX,  y: this.panY };
      canvas.style.cursor = 'grabbing';
    });

    window.addEventListener('mousemove', (e) => {
      if (this._dragging) {
        this.panX = this._panStart.x + (e.clientX - this._dragStart.x);
        this.panY = this._panStart.y + (e.clientY - this._dragStart.y);
        this.render();
      }

      // Live coordinate readout
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const work    = this.worldFromCanvas(mx, my);
      const machine = this.machineFromCanvas(mx, my);
      const el = document.getElementById('canvas-coords');
      if (el) {
        el.textContent = `W: ${work.x.toFixed(2)}, ${work.y.toFixed(2)} mm  |  M: ${machine.x.toFixed(1)}, ${machine.y.toFixed(1)} mm`;
      }
    });

    window.addEventListener('mouseup', () => {
      this._dragging = false;
      canvas.style.cursor = 'crosshair';
    });
  }

  _resizeObserver() {
    const ro = new ResizeObserver(() => {
      const p = this.canvas.parentElement;
      this.canvas.width  = p.clientWidth;
      this.canvas.height = p.clientHeight;
      this.render();
    });
    ro.observe(this.canvas.parentElement);

    const p = this.canvas.parentElement;
    this.canvas.width  = p.clientWidth;
    this.canvas.height = p.clientHeight;
  }
}

window.PCBCanvas = PCBCanvas;
