/**
 * GcodeViewer — syntax-highlighted G-code viewer with line tracking,
 * find/replace, editable content, and execution state display.
 *
 * Inspired by Candle, UGS, and bCNC, adapted for the browser.
 */

class GcodeViewer {
  constructor({ panelEl, gutterEl, codeEl, titleEl, statsEl }) {
    this.panel    = panelEl;
    this.gutter   = gutterEl;
    this.codeEl   = codeEl;
    this.titleEl  = titleEl;
    this.statsEl  = statsEl;

    this.rawLines   = [];      // original string lines
    this.lineEls    = [];      // span elements, one per line
    this.gutterEls  = [];      // gutter span elements

    this.currentLine  = -1;   // line being executed (0-based)
    this.execDone     = new Set(); // lines already executed

    this.searchMatches  = [];
    this.searchCurrent  = -1;

    this._setupScrollSync();
  }

  // ── Public API ─────────────────────────────────────────────────────

  load(text, filename) {
    this.rawLines   = text.split('\n');
    this.currentLine  = -1;
    this.execDone     = new Set();
    this.searchMatches  = [];
    this.searchCurrent  = -1;

    if (this.titleEl) this.titleEl.textContent = filename || 'gcode';

    this._render();
    this._updateStats();
    this.scrollTo(0);
  }

  /** Highlight the line currently being sent to GRBL. */
  setExecutingLine(lineIndex) {
    // Mark previous as executed
    if (this.currentLine >= 0 && this.currentLine < this.lineEls.length) {
      this.execDone.add(this.currentLine);
      this._setLineState(this.currentLine, 'executed');
    }

    this.currentLine = lineIndex;

    if (lineIndex >= 0 && lineIndex < this.lineEls.length) {
      this._setLineState(lineIndex, 'executing');
      this._setGutterState(lineIndex, 'exec');
      this.scrollToLine(lineIndex);
    }

    // Update progress badge
    const badge = document.getElementById('gv-exec-badge');
    if (badge) {
      const total = this.rawLines.filter(l => l.trim() && !l.trim().startsWith(';')).length;
      badge.textContent = `${lineIndex + 1} / ${total}`;
      badge.style.display = '';
    }
  }

  /** Reset execution state (after job done / stopped). */
  resetExecution() {
    this.execDone.forEach(i => this._setLineState(i, ''));
    if (this.currentLine >= 0) this._setLineState(this.currentLine, '');
    this.currentLine = -1;
    this.execDone.clear();
    const badge = document.getElementById('gv-exec-badge');
    if (badge) badge.style.display = 'none';
  }

  /** Return the (potentially edited) G-code text. */
  getText() {
    return this.rawLines.join('\n');
  }

  scrollTo(lineIndex) { this.scrollToLine(lineIndex); }

  scrollToLine(i) {
    const el = this.lineEls[i];
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  // ── Find ────────────────────────────────────────────────────────────

  find(query) {
    // Clear previous
    this.searchMatches.forEach(i => {
      this._removeClass(this.lineEls[i], 'search-match');
      this._removeClass(this.lineEls[i], 'search-current');
    });
    this.searchMatches = [];
    this.searchCurrent = -1;

    if (!query) return 0;
    const q = query.toLowerCase();

    this.rawLines.forEach((line, i) => {
      if (line.toLowerCase().includes(q)) {
        this.searchMatches.push(i);
        this._addClass(this.lineEls[i], 'search-match');
      }
    });

    if (this.searchMatches.length) {
      this.searchCurrent = 0;
      this._highlightCurrent();
    }
    return this.searchMatches.length;
  }

  findNext() {
    if (!this.searchMatches.length) return;
    this._removeClass(this.lineEls[this.searchMatches[this.searchCurrent]], 'search-current');
    this.searchCurrent = (this.searchCurrent + 1) % this.searchMatches.length;
    this._highlightCurrent();
  }

  findPrev() {
    if (!this.searchMatches.length) return;
    this._removeClass(this.lineEls[this.searchMatches[this.searchCurrent]], 'search-current');
    this.searchCurrent = (this.searchCurrent - 1 + this.searchMatches.length) % this.searchMatches.length;
    this._highlightCurrent();
  }

  _highlightCurrent() {
    const i = this.searchMatches[this.searchCurrent];
    this._addClass(this.lineEls[i], 'search-current');
    this.scrollToLine(i);
  }

  // ── Rendering ───────────────────────────────────────────────────────

  _render() {
    this.codeEl.innerHTML  = '';
    this.gutter.innerHTML  = '';
    this.lineEls   = [];
    this.gutterEls = [];

    for (let i = 0; i < this.rawLines.length; i++) {
      // Code line
      const span = document.createElement('span');
      span.className = 'gv-line';
      span.dataset.line = i;
      span.innerHTML = _highlightLine(this.rawLines[i]) + '\n';

      // Listen for edits (contenteditable on parent)
      this.codeEl.appendChild(span);
      this.lineEls.push(span);

      // Gutter line
      const g = document.createElement('span');
      g.className = 'gutter-line';
      g.textContent = i + 1;
      this.gutter.appendChild(g);
      this.gutterEls.push(g);
    }

    // Sync gutter height when code scrolls
    this.codeEl.addEventListener('scroll', () => {
      this.gutter.scrollTop = this.codeEl.scrollTop;
    }, { passive: true });
  }

  _updateStats() {
    const lines = this.rawLines;
    const totalLines = lines.length;

    // Count G0/G1/G2/G3 moves
    const moves = lines.filter(l => /^\s*G[01230]/i.test(l)).length;

    // Estimate time (very rough: assume avg 300mm/min, 2mm avg move)
    const feedLines = lines.filter(l => /F(\d+)/i.test(l));
    let avgFeed = 300;
    if (feedLines.length) {
      const feeds = feedLines.map(l => { const m = l.match(/F(\d+)/i); return m ? +m[1] : 300; });
      avgFeed = feeds.reduce((a,b) => a+b, 0) / feeds.length;
    }

    // Rough distance estimate from G1 moves
    let dist = 0;
    let px = 0, py = 0;
    for (const line of lines) {
      const xm = line.match(/X([+-]?\d+\.?\d*)/i);
      const ym = line.match(/Y([+-]?\d+\.?\d*)/i);
      if (xm || ym) {
        const nx = xm ? +xm[1] : px;
        const ny = ym ? +ym[1] : py;
        dist += Math.sqrt((nx-px)**2 + (ny-py)**2);
        px = nx; py = ny;
      }
    }

    const estSec = (dist / avgFeed) * 60;
    const estMin = Math.ceil(estSec / 60);

    document.getElementById('stat-lines').textContent = totalLines.toLocaleString();
    document.getElementById('stat-moves').textContent = moves.toLocaleString();
    document.getElementById('stat-time').textContent  = estMin > 0 ? `~${estMin} min` : '—';
    document.getElementById('stat-dist').textContent  = dist > 0 ? `${dist.toFixed(0)} mm` : '—';
  }

  // ── State helpers ───────────────────────────────────────────────────

  _setLineState(i, state) {
    const el = this.lineEls[i];
    if (!el) return;
    el.classList.remove('executing', 'executed', 'highlight');
    if (state) el.classList.add(state);
  }

  _setGutterState(i, state) {
    const el = this.gutterEls[i];
    if (!el) return;
    el.classList.remove('exec', 'active');
    if (state) el.classList.add(state);
    // Remove exec from others
    if (state === 'exec') {
      this.gutterEls.forEach((g, j) => { if (j !== i) g.classList.remove('exec'); });
    }
  }

  _addClass(el, cls) { if (el) el.classList.add(cls); }
  _removeClass(el, cls) { if (el) el.classList.remove(cls); }

  // ── Scroll sync ─────────────────────────────────────────────────────

  _setupScrollSync() {
    // Gutter scrolls with code (set up in _render after each load)
  }
}

// ── Syntax highlighter ────────────────────────────────────────────────────

function _highlightLine(raw) {
  if (!raw) return '';

  const line = raw.trimEnd();

  // Full-line comment
  if (/^\s*;/.test(line)) {
    return `<span class="gv-cmt">${_esc(line)}</span>`;
  }

  // Split inline comment
  const commentIdx = line.indexOf(';');
  const code  = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const comment = commentIdx >= 0 ? line.slice(commentIdx) : '';

  let result = code
    // G-codes
    .replace(/\b(G\d+(?:\.\d+)?)\b/gi, '<span class="gv-g">$1</span>')
    // M-codes
    .replace(/\b(M\d+)\b/gi, '<span class="gv-m">$1</span>')
    // Spindle S
    .replace(/\b(S\d+)\b/gi, '<span class="gv-s">$1</span>')
    // Feed F
    .replace(/\b(F\d+(?:\.\d+)?)\b/gi, '<span class="gv-f">$1</span>')
    // Coordinates X Y Z I J K R
    .replace(/\b([XYZIJKR])([+-]?\d+\.?\d*)\b/gi, '<span class="gv-xyz">$1$2</span>');

  if (comment) {
    result += `<span class="gv-cmt">${_esc(comment)}</span>`;
  }

  return result;
}

function _esc(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

window.GcodeViewer = GcodeViewer;
