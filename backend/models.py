from pydantic import BaseModel, Field
from typing import Optional


class IsolationParams(BaseModel):
    session_id: str
    tool_diameter: float = Field(default=0.1, description="V-bit tip diameter in mm")
    tool_angle: float = Field(default=30.0, description="V-bit angle in degrees")
    depth: float = Field(default=0.1, description="Cut depth in mm (positive, will be negated)")
    feed_xy: int = Field(default=300, description="XY feed rate in mm/min")
    feed_z: int = Field(default=100, description="Z plunge feed rate in mm/min")
    travel_speed: int = Field(default=800, description="Rapid travel speed in mm/min")
    safe_z: float = Field(default=2.0, description="Safe Z height in mm")
    spindle_speed: int = Field(default=10000, description="Spindle RPM")
    passes: int = Field(default=1, description="Number of isolation passes (wider isolation with more passes)")


class DrillParams(BaseModel):
    session_id: str
    drill_depth: float = Field(default=1.7, description="Drill depth in mm (positive, will be negated)")
    feed_z: int = Field(default=80, description="Z drill feed rate in mm/min")
    safe_z: float = Field(default=2.0, description="Safe Z height in mm")
    spindle_speed: int = Field(default=10000, description="Spindle RPM")


class CutoutParams(BaseModel):
    session_id: str
    tool_diameter: float = Field(default=2.0, description="End mill diameter in mm")
    total_depth: float = Field(default=2.0, description="Total cut depth in mm (positive)")
    depth_per_pass: float = Field(default=0.5, description="Depth per pass in mm (positive)")
    feed_xy: int = Field(default=200, description="XY feed rate in mm/min")
    feed_z: int = Field(default=80, description="Z plunge feed rate in mm/min")
    safe_z: float = Field(default=2.0, description="Safe Z height in mm")
    spindle_speed: int = Field(default=10000, description="Spindle RPM")


class SerialConnectRequest(BaseModel):
    port: str
    baud_rate: int = 115200


class SerialCommandRequest(BaseModel):
    command: str


class StreamGcodeRequest(BaseModel):
    gcode: str
