import asyncio
import json
import queue
import re
import threading
import time
from typing import Dict, List, Optional, Set

import serial
import serial.tools.list_ports
from fastapi import WebSocket

GRBL_ALARMS = {
    '1': 'Hard limit triggered — machine forced to stop',
    '2': 'G-code motion target exceeds machine travel limit',
    '3': 'Reset while in motion — positions may be lost',
    '4': 'Probe fail — probe not in expected initial state',
    '5': 'Probe fail — probe did not contact within travel',
    '6': 'Homing fail — reset during homing cycle',
    '7': 'Homing fail — door opened during homing',
    '8': 'Homing fail — pull-off failed',
    '9': 'Homing fail — limit switch not found within target',
}


class SerialController:
    def __init__(self):
        self.ser: Optional[serial.Serial] = None
        self.is_connected = False
        self.port: Optional[str] = None
        self._baud_rate: int = 115200
        self._intentional_disconnect = False

        # WebSocket clients
        self.websockets: Set[WebSocket] = set()
        self.event_loop: Optional[asyncio.AbstractEventLoop] = None

        # Command queue for non-streaming single commands
        self.command_queue: queue.Queue = queue.Queue()

        # Streaming state
        self.gcode_queue: queue.Queue = queue.Queue()
        self.streaming = False
        self.stream_paused = False
        self.stop_requested = False
        self.gcode_total = 0
        self.gcode_current = 0
        self.waiting_for_ok = False
        self.current_gcode_line = ""

        # GRBL state
        self.grbl_status = "Disconnected"
        self._prev_status = "Disconnected"
        self.grbl_position = {'x': 0.0, 'y': 0.0, 'z': 0.0}

        # Probe state
        self.probe_collecting = False
        self.probe_points: List[Dict] = []

        self._io_thread: Optional[threading.Thread] = None

    # ------------------------------------------------------------------
    # Port management
    # ------------------------------------------------------------------

    def list_ports(self) -> List[Dict]:
        ports = serial.tools.list_ports.comports()
        result = []
        for p in ports:
            dev = p.device.lower()
            preferred = any(k in dev for k in ('wch', 'usbserial', 'usbmodem', 'wchusbserial'))
            result.append({
                'port': p.device,
                'description': p.description or '',
                'preferred': preferred,
            })
        return sorted(result, key=lambda x: (not x['preferred'], x['port']))

    def connect(self, port: str, baud_rate: int = 115200) -> bool:
        try:
            self.ser = serial.Serial(port, baud_rate, timeout=0.1)
            self.is_connected = True
            self.port = port
            self._baud_rate = baud_rate
            self._intentional_disconnect = False
            self.grbl_status = "Connecting"

            time.sleep(2.0)
            self.ser.flushInput()

            self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
            self._io_thread.start()

            self._broadcast_sync({'type': 'connected', 'port': port})
            return True
        except Exception:
            self.is_connected = False
            self.grbl_status = "Disconnected"
            return False

    def disconnect(self):
        self._intentional_disconnect = True
        self.is_connected = False
        self.streaming = False
        self.stop_requested = True
        if self.ser and self.ser.is_open:
            try:
                self.ser.close()
            except Exception:
                pass
        self.grbl_status = "Disconnected"
        self._broadcast_sync({'type': 'disconnected'})

    # ------------------------------------------------------------------
    # Single command
    # ------------------------------------------------------------------

    def send_command(self, command: str) -> str:
        if not self.is_connected:
            return "error: not connected"
        event = threading.Event()
        holder: List[str] = []
        self.command_queue.put((command.strip(), event, holder))
        event.wait(timeout=10)
        return holder[0] if holder else "timeout"

    def send_realtime_byte(self, byte_val: int):
        """Send a GRBL real-time command byte (no newline)."""
        if not self.is_connected or not self.ser:
            return
        try:
            self.ser.write(bytes([byte_val]))
        except Exception:
            pass

    # ------------------------------------------------------------------
    # Streaming
    # ------------------------------------------------------------------

    def start_stream(self, gcode_text: str):
        lines = [
            ln.strip() for ln in gcode_text.splitlines()
            if ln.strip() and not ln.strip().startswith(';')
        ]
        self.gcode_queue = queue.Queue()
        for ln in lines:
            self.gcode_queue.put(ln)
        self.gcode_queue.put(None)  # sentinel

        self.gcode_total = len(lines)
        self.gcode_current = 0
        self.waiting_for_ok = False
        self.streaming = True
        self.stream_paused = False
        self.stop_requested = False

    def pause_stream(self):
        self.stream_paused = True
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(b'!')
            except Exception:
                pass

    def resume_stream(self):
        self.stream_paused = False
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(b'~')
            except Exception:
                pass

    def stop_stream(self):
        self.stop_requested = True
        self.streaming = False
        self.stream_paused = False
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(b'\x18')  # Ctrl+X soft reset
            except Exception:
                pass
        while not self.gcode_queue.empty():
            try:
                self.gcode_queue.get_nowait()
            except queue.Empty:
                break
        self._broadcast_sync({'type': 'job_stopped'})

    # ------------------------------------------------------------------
    # Background I/O thread
    # ------------------------------------------------------------------

    def _io_loop(self):
        last_poll = 0.0

        while self.is_connected:
            now = time.time()

            # ---- Read all available serial data ----
            try:
                while self.ser.in_waiting:
                    raw = self.ser.readline()
                    line = raw.decode('utf-8', errors='replace').strip()
                    if line:
                        self._handle_response(line)
            except Exception:
                self.is_connected = False
                break

            # ---- Status poll every 250 ms ----
            if now - last_poll >= 0.25:
                try:
                    self.ser.write(b'?')
                    last_poll = now
                except Exception:
                    self.is_connected = False
                    break

            # ---- Streaming mode ----
            if self.streaming and not self.stream_paused and not self.stop_requested:
                if not self.waiting_for_ok:
                    try:
                        line = self.gcode_queue.get_nowait()
                        if line is None:
                            self.streaming = False
                            self._broadcast_sync({'type': 'job_done'})
                        else:
                            try:
                                self.ser.write((line + '\n').encode())
                                self.waiting_for_ok = True
                                self.current_gcode_line = line
                            except Exception:
                                self.is_connected = False
                                break
                    except queue.Empty:
                        pass

            # ---- Non-streaming: process command queue ----
            elif not self.streaming:
                try:
                    cmd, event, holder = self.command_queue.get_nowait()
                    resp = self._send_and_wait(cmd, timeout=8.0)
                    holder.append(resp)
                    event.set()
                except queue.Empty:
                    pass

            time.sleep(0.005)

        # Thread exiting
        self.grbl_status = "Disconnected"
        self._broadcast_sync({'type': 'disconnected'})

        # Auto-reconnect if not intentional
        if not self._intentional_disconnect and self.port:
            self._schedule_reconnect()

    def _schedule_reconnect(self):
        def _worker():
            for attempt in range(1, 6):
                self._broadcast_sync({'type': 'reconnecting', 'attempt': attempt})
                time.sleep(5.0)
                if self._intentional_disconnect:
                    return
                try:
                    self.ser = serial.Serial(self.port, self._baud_rate, timeout=0.1)
                    time.sleep(2.0)
                    self.ser.flushInput()
                    self.is_connected = True
                    self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
                    self._io_thread.start()
                    self._broadcast_sync({'type': 'connected', 'port': self.port})
                    return
                except Exception:
                    pass
            self._broadcast_sync({'type': 'reconnect_failed'})

        threading.Thread(target=_worker, daemon=True).start()

    def _send_and_wait(self, cmd: str, timeout: float = 8.0) -> str:
        try:
            self.ser.write((cmd + '\n').encode())
        except Exception as e:
            return f"error: {e}"

        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                if self.ser.in_waiting:
                    raw = self.ser.readline()
                    resp = raw.decode('utf-8', errors='replace').strip()
                    if resp:
                        self._handle_response(resp)
                        if resp.startswith('ok') or resp.startswith('error'):
                            return resp
            except Exception as e:
                return f"error: {e}"
            time.sleep(0.005)
        return "timeout"

    def _handle_response(self, line: str):
        """Process one line received from GRBL."""
        # Status report
        if line.startswith('<') and '>' in line:
            self._parse_status(line)
            return

        # Probe result [PRB:x,y,z:success]
        if line.startswith('[PRB:'):
            m = re.match(r'\[PRB:([-\d.]+),([-\d.]+),([-\d.]+):(\d)\]', line)
            if m:
                px, py, pz = float(m.group(1)), float(m.group(2)), float(m.group(3))
                success = m.group(4) == '1'
                self._broadcast_sync({
                    'type': 'probe_result',
                    'x': px, 'y': py, 'z': pz,
                    'success': success,
                })
            self._broadcast_sync({'type': 'response', 'data': line})
            return

        # ALARM
        if line.startswith('ALARM:'):
            code = line.split(':')[1].strip()
            self.grbl_status = f"Alarm"
            self._broadcast_sync({
                'type': 'alarm',
                'code': code,
                'message': GRBL_ALARMS.get(code, f'GRBL Alarm {code}'),
            })
            self._broadcast_sync({'type': 'response', 'data': line})
            return

        # Broadcast raw line to UI
        self._broadcast_sync({'type': 'response', 'data': line})

        # Handle ok/error during streaming
        if self.streaming and self.waiting_for_ok:
            if line.startswith('ok') or line.startswith('error'):
                self.waiting_for_ok = False
                self.gcode_current += 1
                self._broadcast_sync({
                    'type': 'progress',
                    'current': self.gcode_current,
                    'total': self.gcode_total,
                    'line': self.current_gcode_line,
                })

    def _parse_status(self, status_str: str):
        """Parse GRBL status: <Idle|MPos:0.000,0.000,0.000|FS:0,0>"""
        try:
            inner = status_str[1:status_str.index('>')]
            parts = inner.split('|')
            new_status = parts[0]

            # Detect M0 tool change: transition from Run to Hold while current line has M0
            if (self._prev_status in ('Run',) and new_status.startswith('Hold')
                    and self.streaming and 'M0' in self.current_gcode_line.upper()):
                self._broadcast_sync({
                    'type': 'tool_change_pause',
                    'line': self.current_gcode_line,
                })

            self._prev_status = self.grbl_status
            self.grbl_status = new_status

            for part in parts[1:]:
                if part.startswith('MPos:') or part.startswith('WPos:'):
                    coords = part.split(':')[1].split(',')
                    if len(coords) >= 3:
                        self.grbl_position = {
                            'x': float(coords[0]),
                            'y': float(coords[1]),
                            'z': float(coords[2]),
                        }

            self._broadcast_sync({
                'type': 'status',
                'status': self.grbl_status,
                'position': self.grbl_position,
            })
        except Exception:
            pass

    # ------------------------------------------------------------------
    # WebSocket management
    # ------------------------------------------------------------------

    def add_websocket(self, ws: WebSocket):
        self.websockets.add(ws)
        try:
            self.event_loop = asyncio.get_event_loop()
        except RuntimeError:
            pass
        self._broadcast_sync({
            'type': 'status',
            'status': self.grbl_status,
            'position': self.grbl_position,
        })

    def remove_websocket(self, ws: WebSocket):
        self.websockets.discard(ws)

    def _broadcast_sync(self, data: Dict):
        if not self.websockets:
            return
        loop = self.event_loop
        if loop and loop.is_running():
            asyncio.run_coroutine_threadsafe(self._async_broadcast(data), loop)

    async def _async_broadcast(self, data: Dict):
        dead: Set[WebSocket] = set()
        msg = json.dumps(data)
        for ws in list(self.websockets):
            try:
                await ws.send_text(msg)
            except Exception:
                dead.add(ws)
        self.websockets -= dead

    # ------------------------------------------------------------------
    # Jog helper
    # ------------------------------------------------------------------

    def jog(self, axis: str, distance: float, feed: int):
        cmd = f"$J=G21G91{axis.upper()}{distance:.3f}F{feed}"
        if self.is_connected:
            try:
                self.ser.write((cmd + '\n').encode())
            except Exception:
                pass
