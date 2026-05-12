import asyncio
import json
import uuid
from pathlib import Path
from typing import Optional

import uvicorn
from fastapi import FastAPI, File, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from backend.gerber_parser import process_zip, get_session
from backend.gcode_generator import (
    generate_isolation, generate_drill, generate_cutout, get_toolpaths,
    generate_probe_single, generate_probe_grid,
    apply_height_map_endpoint, store_height_map,
)
from backend.serial_controller import SerialController
from backend.models import (
    IsolationParams, DrillParams, CutoutParams,
    ProbeParams, HeightMapParams, HeightMapData,
    SerialConnectRequest, SerialCommandRequest, StreamGcodeRequest,
    RealtimeByteRequest,
)

app = FastAPI(title="PCB Mill Studio", version="1.0.0")

UPLOAD_DIR = Path("uploads")
UPLOAD_DIR.mkdir(exist_ok=True)

serial_ctrl = SerialController()

app.mount("/static", StaticFiles(directory="frontend"), name="static")


@app.get("/")
async def root():
    return FileResponse("frontend/index.html")


# ---------------------------------------------------------------------------
# Gerber / ZIP upload
# ---------------------------------------------------------------------------

@app.post("/api/upload")
async def upload_gerber(file: UploadFile = File(...)):
    session_id = str(uuid.uuid4())
    session_dir = UPLOAD_DIR / session_id
    session_dir.mkdir(parents=True)

    zip_path = session_dir / (file.filename or "upload.zip")
    content = await file.read()
    with open(zip_path, "wb") as f:
        f.write(content)

    try:
        result = process_zip(zip_path, session_dir)
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ---------------------------------------------------------------------------
# G-code generation
# ---------------------------------------------------------------------------

@app.post("/api/generate/isolation")
async def api_generate_isolation(params: IsolationParams):
    session = get_session(params.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    gcode = generate_isolation(params)
    if gcode is None:
        raise HTTPException(status_code=422, detail="No copper layer found in session")

    return Response(
        content=gcode,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=isolation.gcode"},
    )


@app.post("/api/generate/drill")
async def api_generate_drill(params: DrillParams):
    session = get_session(params.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    gcode = generate_drill(params)
    if gcode is None:
        raise HTTPException(status_code=422, detail="No drill data found in session")

    return Response(
        content=gcode,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=drill.gcode"},
    )


@app.post("/api/generate/cutout")
async def api_generate_cutout(params: CutoutParams):
    session = get_session(params.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    gcode = generate_cutout(params)
    if gcode is None:
        raise HTTPException(status_code=422, detail="No outline layer found in session")

    return Response(
        content=gcode,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=cutout.gcode"},
    )


@app.get("/api/toolpaths/{session_id}")
async def api_toolpaths(session_id: str):
    return get_toolpaths(session_id)


# ---------------------------------------------------------------------------
# Probe G-code
# ---------------------------------------------------------------------------

@app.post("/api/probe/single")
async def api_probe_single(params: ProbeParams):
    gcode = generate_probe_single(params)
    return Response(
        content=gcode,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=probe_z.gcode"},
    )


@app.post("/api/probe/grid")
async def api_probe_grid(params: HeightMapParams):
    session = get_session(params.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    gcode = generate_probe_grid(params)
    if gcode is None:
        raise HTTPException(status_code=422, detail="Session not found")

    return Response(
        content=gcode,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=height_map.gcode"},
    )


@app.post("/api/probe/store")
async def api_probe_store(data: HeightMapData):
    session = get_session(data.session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    store_height_map(data.session_id, data.points)
    return {"stored": len(data.points)}


@app.post("/api/probe/apply")
async def api_probe_apply(data: HeightMapData):
    """Apply stored height map to isolation G-code and return corrected version."""
    result = apply_height_map_endpoint(data.session_id, 'isolation', data.points)
    if result is None:
        raise HTTPException(status_code=404, detail="No isolation G-code generated yet")
    return Response(
        content=result,
        media_type="text/plain",
        headers={"Content-Disposition": "attachment; filename=isolation_leveled.gcode"},
    )


# ---------------------------------------------------------------------------
# Serial / CNC control
# ---------------------------------------------------------------------------

@app.get("/api/serial/ports")
async def list_ports():
    return {"ports": serial_ctrl.list_ports()}


@app.post("/api/serial/connect")
async def connect_serial(req: SerialConnectRequest):
    success = serial_ctrl.connect(req.port, req.baud_rate)
    if not success:
        raise HTTPException(status_code=500, detail=f"Failed to connect to {req.port}")
    return {"connected": True, "port": req.port}


@app.post("/api/serial/disconnect")
async def disconnect_serial():
    serial_ctrl.disconnect()
    return {"disconnected": True}


@app.post("/api/serial/send")
async def send_command(req: SerialCommandRequest):
    if not serial_ctrl.is_connected:
        raise HTTPException(status_code=400, detail="Not connected to CNC")
    response = serial_ctrl.send_command(req.command)
    return {"response": response}


@app.post("/api/serial/realtime")
async def send_realtime(req: RealtimeByteRequest):
    """Send a GRBL real-time control byte (override, feed hold, etc.)."""
    if not serial_ctrl.is_connected:
        raise HTTPException(status_code=400, detail="Not connected to CNC")
    serial_ctrl.send_realtime_byte(req.byte)
    return {"ok": True}


@app.post("/api/serial/jog")
async def jog(axis: str, distance: float, feed: int = 500):
    if not serial_ctrl.is_connected:
        raise HTTPException(status_code=400, detail="Not connected to CNC")
    serial_ctrl.jog(axis, distance, feed)
    return {"ok": True}


# ---------------------------------------------------------------------------
# WebSocket — bidirectional CNC streaming
# ---------------------------------------------------------------------------

@app.websocket("/ws/serial")
async def websocket_serial(websocket: WebSocket):
    await websocket.accept()
    serial_ctrl.add_websocket(websocket)

    try:
        while True:
            text = await websocket.receive_text()
            try:
                msg = json.loads(text)
            except json.JSONDecodeError:
                continue

            msg_type = msg.get("type", "")

            if msg_type == "command":
                serial_ctrl.send_command(msg.get("data", ""))

            elif msg_type == "realtime":
                # Real-time byte sent as raw byte (no newline)
                byte_val = msg.get("byte")
                if byte_val is not None:
                    serial_ctrl.send_realtime_byte(int(byte_val))

            elif msg_type == "jog":
                serial_ctrl.jog(msg["axis"], msg["distance"], msg.get("feed", 500))

            elif msg_type == "start_job":
                gcode = msg.get("gcode", "")
                if gcode:
                    serial_ctrl.start_stream(gcode)
                    await websocket.send_text(json.dumps({"type": "job_started"}))

            elif msg_type == "pause":
                serial_ctrl.pause_stream()

            elif msg_type == "resume":
                serial_ctrl.resume_stream()

            elif msg_type == "stop":
                serial_ctrl.stop_stream()

            elif msg_type == "estop":
                serial_ctrl.stop_stream()

    except WebSocketDisconnect:
        pass
    finally:
        serial_ctrl.remove_websocket(websocket)


if __name__ == "__main__":
    print("PCB Mill Studio starting…")
    print("Open http://localhost:8000 in your browser")
    uvicorn.run(app, host="0.0.0.0", port=8000, reload=False, log_level="info")
