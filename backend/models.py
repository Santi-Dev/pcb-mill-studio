from pydantic import BaseModel, Field
from typing import Optional, List


class IsolationParams(BaseModel):
    session_id: str
    layer: str = Field(default="copper_front", description="copper_front or copper_back")
    tool_diameter: float = Field(default=0.1)
    tool_angle: float = Field(default=30.0)
    depth: float = Field(default=0.1)
    feed_xy: int = Field(default=300)
    feed_z: int = Field(default=100)
    travel_speed: int = Field(default=800)
    safe_z: float = Field(default=2.0)
    spindle_speed: int = Field(default=10000)
    passes: int = Field(default=1)
    apply_height_map: bool = Field(default=False)


class DrillParams(BaseModel):
    session_id: str
    drill_depth: float = Field(default=1.7)
    feed_z: int = Field(default=80)
    safe_z: float = Field(default=2.0)
    spindle_speed: int = Field(default=10000)


class CutoutParams(BaseModel):
    session_id: str
    tool_diameter: float = Field(default=2.0)
    total_depth: float = Field(default=2.0)
    depth_per_pass: float = Field(default=0.5)
    feed_xy: int = Field(default=200)
    feed_z: int = Field(default=80)
    safe_z: float = Field(default=2.0)
    spindle_speed: int = Field(default=10000)


class ProbeParams(BaseModel):
    session_id: str
    plate_thickness: float = Field(default=1.524, description="Touch plate thickness in mm")
    probe_feed: int = Field(default=20, description="Probe feed rate mm/min")
    max_depth: float = Field(default=5.0, description="Maximum probe depth mm")
    safe_z: float = Field(default=2.0)


class HeightMapParams(BaseModel):
    session_id: str
    grid_x: int = Field(default=5, description="Probe points in X direction")
    grid_y: int = Field(default=5, description="Probe points in Y direction")
    plate_thickness: float = Field(default=1.524)
    probe_feed: int = Field(default=20)
    max_depth: float = Field(default=5.0)
    safe_z: float = Field(default=2.0)


class HeightMapData(BaseModel):
    session_id: str
    points: List[dict]  # [{x, y, z}, ...]


class SerialConnectRequest(BaseModel):
    port: str
    baud_rate: int = 115200


class SerialCommandRequest(BaseModel):
    command: str


class RealtimeByteRequest(BaseModel):
    byte: int  # raw GRBL real-time byte value


class StreamGcodeRequest(BaseModel):
    gcode: str
