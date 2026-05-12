/**
 * SerialWS — WebSocket client for real-time CNC communication.
 * Handles connection lifecycle, message dispatch, and auto-reconnect.
 */
class SerialWS {
  constructor(onMessage) {
    this.onMessage = onMessage;  // callback(type, data)
    this.ws = null;
    this.connected = false;
    this._reconnectTimer = null;
    this._intentionalClose = false;
  }

  connect() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    const url = `ws://${location.host}/ws/serial`;
    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      this.connected = true;
      clearTimeout(this._reconnectTimer);
      this.onMessage('ws_open', null);
    };

    this.ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        this.onMessage(msg.type, msg);
      } catch (_) {}
    };

    this.ws.onclose = () => {
      this.connected = false;
      this.onMessage('ws_close', null);
      if (!this._intentionalClose) {
        this._reconnectTimer = setTimeout(() => this.connect(), 3000);
      }
    };

    this.ws.onerror = () => {
      this.ws.close();
    };
  }

  disconnect() {
    this._intentionalClose = true;
    clearTimeout(this._reconnectTimer);
    if (this.ws) this.ws.close();
  }

  send(data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }

  sendCommand(cmd) {
    this.send({ type: 'command', data: cmd });
  }

  jog(axis, distance, feed) {
    this.send({ type: 'jog', axis, distance, feed });
  }

  startJob(gcode) {
    this.send({ type: 'start_job', gcode });
  }

  sendRealtime(byte) {
    // Send GRBL real-time byte (override, feed hold, etc.) — no newline
    this.send({ type: 'realtime', byte });
  }

  pause()  { this.send({ type: 'pause'  }); }
  resume() { this.send({ type: 'resume' }); }
  stop()   { this.send({ type: 'stop'   }); }
  estop()  { this.send({ type: 'estop'  }); }
}

window.SerialWS = SerialWS;
