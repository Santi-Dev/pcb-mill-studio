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


class SerialController:
    def __init__(self):
        self.ser: Optional[serial.Serial] = None
        self.is_connected = False
        self.port: Optional[str] = None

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
        self.grbl_position = {'x': 0.0, 'y': 0.0, 'z': 0.0}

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
            self.grbl_status = "Connecting"

            # Allow GRBL to boot, flush startup message
            time.sleep(2.0)
            self.ser.flushInput()

            self._io_thread = threading.Thread(target=self._io_loop, daemon=True)
            self._io_thread.start()

            self._broadcast_sync({'type': 'connected', 'port': port})
            return True
        except Exception as e:
            self.is_connected = False
            self.grbl_status = "Disconnected"
            return False

    def disconnect(self):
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
    # Single command (blocking from caller's perspective)
    # ------------------------------------------------------------------

    def send_command(self, command: str) -> str:
        if not self.is_connected:
            return "error: not connected"
        event = threading.Event()
        holder: List[str] = []
        self.command_queue.put((command.strip(), event, holder))
        event.wait(timeout=10)
        return holder[0] if holder else "timeout"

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
                self.ser.write(b'!')  # GRBL feed hold
            except Exception:
                pass

    def resume_stream(self):
        self.stream_paused = False
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(b'~')  # GRBL cycle resume
            except Exception:
                pass

    def stop_stream(self):
        self.stop_requested = True
        self.streaming = False
        self.stream_paused = False
        if self.ser and self.ser.is_open:
            try:
                self.ser.write(b'\x18')  # Ctrl+X — soft reset
            except Exception:
                pass
        # Drain the queue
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
                            # Done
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

    def _send_and_wait(self, cmd: str, timeout: float = 8.0) -> str:
        """Send a raw command and wait for ok/error response."""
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
        if line.startswith('<') and '>' in line:
            self._parse_status(line)
            return  # status responses don't count as ok/error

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
            self.grbl_status = parts[0]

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
        # Capture the running event loop from the WebSocket handler
        try:
            self.event_loop = asyncio.get_event_loop()
        except RuntimeError:
            pass
        # Send current state to the new client
        self._broadcast_sync({
            'type': 'status',
            'status': self.grbl_status,
            'position': self.grbl_position,
        })

    def remove_websocket(self, ws: WebSocket):
        self.websockets.discard(ws)

    def _broadcast_sync(self, data: Dict):
        """Schedule a broadcast from either the IO thread or the main thread."""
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
        """Send a GRBL jog command (v1.1+)."""
        cmd = f"$J=G21G91{axis.upper()}{distance:.3f}F{feed}"
        if self.is_connected:
            try:
                self.ser.write((cmd + '\n').encode())
            except Exception:
                pass
