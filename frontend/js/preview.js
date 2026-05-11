/**
 * PCBCanvas — Canvas 2D renderer for PCB layers and toolpaths.
 * Supports pan (drag) and zoom (wheel).
 */
class PCBCanvas {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');

    this.layers = {};      // { name: { color, polygons?, circles? } }
    this.toolpaths = {};   // { name: { color, paths } }
    this.bounds = { minx: 0, miny: 0, maxx: 100, maxy: 100 };

    // Visibility flags
    this.showCopper  = true;
    this.showDrills  = true;
    this.showOutline = true;
    this.showToolpath = true;

    // Viewport transform
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;

    // Pan state
    this._dragging = false;
    this._dragStart = null;
    this._panStart = null;

    this._setupEvents();
    this._resizeObserver();
  }

  // ── Data loading ──────────────────────────────────────────────────

  setData(data) {
    if (data.preview) this.layers  = data.preview;
    if (data.bounds)  this.bounds  = data.bounds;
    this.toolpaths = {};
    this.fitToView();
    this.render();
  }

  setToolpaths(tpData) {
    this.toolpaths = tpData || {};
    this.render();
  }

  // ── Viewport ──────────────────────────────────────────────────────

  fitToView() {
    const w = this.bounds.maxx - this.bounds.minx || 100;
    const h = this.bounds.maxy - this.bounds.miny || 100;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const pad = 40;

    this.scale = Math.min((cw - pad) / w, (ch - pad) / h);

    // Center the board
    this.panX = (cw - w * this.scale) / 2;
    this.panY = (ch - h * this.scale) / 2;
    this.render();
  }

  // World (mm) → Canvas pixel
  _wx(x) { return this.panX + (x - this.bounds.minx) * this.scale; }
  _wy(y) { return this.panY + (this.bounds.maxy - y) * this.scale; } // flip Y

  // Canvas pixel → World mm
  worldFromCanvas(px, py) {
    return {
      x: (px - this.panX) / this.scale + this.bounds.minx,
      y: this.bounds.maxy - (py - this.panY) / this.scale,
    };
  }

  // ── Rendering ─────────────────────────────────────────────────────

  render() {
    const ctx = this.ctx;
    const { width: cw, height: ch } = this.canvas;

    ctx.clearRect(0, 0, cw, ch);

    // Background
    ctx.fillStyle = '#0a1a0a';
    ctx.fillRect(0, 0, cw, ch);

    // Board area (FR4 green)
    const bx = this._wx(this.bounds.minx);
    const by = this._wy(this.bounds.maxy);
    const bw = (this.bounds.maxx - this.bounds.minx) * this.scale;
    const bh = (this.bounds.maxy - this.bounds.miny) * this.scale;
    ctx.fillStyle = '#112211';
    ctx.fillRect(bx, by, bw, bh);

    // Draw layer order
    const layerOrder = ['outline', 'mask_front', 'silk_front', 'copper_back', 'copper_front', 'drill'];

    for (const name of layerOrder) {
      const layer = this.layers[name];
      if (!layer) continue;
      if (!this._layerVisible(name)) continue;

      ctx.fillStyle = layer.color;
      ctx.strokeStyle = layer.color;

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

    // Toolpaths
    if (this.showToolpath) {
      for (const tp of Object.values(this.toolpaths)) {
        ctx.strokeStyle = tp.color;
        ctx.lineWidth = 1;
        ctx.setLineDash([]);
        for (const path of (tp.paths || [])) {
          this._drawPath(path);
        }
      }
    }
  }

  _layerVisible(name) {
    if (name.includes('copper') && !this.showCopper) return false;
    if (name === 'drill' && !this.showDrills) return false;
    if (name === 'outline' && !this.showOutline) return false;
    return true;
  }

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

    // Wheel zoom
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

    // Pan (drag)
    canvas.addEventListener('mousedown', (e) => {
      this._dragging = true;
      this._dragStart = { x: e.clientX, y: e.clientY };
      this._panStart = { x: this.panX, y: this.panY };
      canvas.style.cursor = 'grabbing';
    });
    window.addEventListener('mousemove', (e) => {
      if (this._dragging) {
        const dx = e.clientX - this._dragStart.x;
        const dy = e.clientY - this._dragStart.y;
        this.panX = this._panStart.x + dx;
        this.panY = this._panStart.y + dy;
        this.render();
      }

      // Coordinate display
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const { x, y } = this.worldFromCanvas(mx, my);
      const el = document.getElementById('canvas-coords');
      if (el) el.textContent = `X: ${x.toFixed(2)} mm  Y: ${y.toFixed(2)} mm`;
    });
    window.addEventListener('mouseup', () => {
      this._dragging = false;
      canvas.style.cursor = 'crosshair';
    });
  }

  _resizeObserver() {
    const ro = new ResizeObserver(() => {
      const parent = this.canvas.parentElement;
      this.canvas.width  = parent.clientWidth;
      this.canvas.height = parent.clientHeight;
      this.render();
    });
    ro.observe(this.canvas.parentElement);

    // Initial size
    const parent = this.canvas.parentElement;
    this.canvas.width  = parent.clientWidth;
    this.canvas.height = parent.clientHeight;
  }
}

// Export for app.js
window.PCBCanvas = PCBCanvas;
