from datetime import datetime
from typing import List, Tuple, Dict, Any, Optional

from shapely.geometry import Polygon, MultiPolygon, LinearRing
from shapely.ops import unary_union

from backend.gerber_parser import get_session
from backend.models import IsolationParams, DrillParams, CutoutParams


# ---------------------------------------------------------------------------
# Header / Footer helpers
# ---------------------------------------------------------------------------

def _header(spindle_speed: int, comment: str) -> List[str]:
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    return [
        f"; PCB Mill Studio — {comment}",
        f"; Generated: {now}",
        "G21  ; mm",
        "G90  ; absolute",
        "G94  ; feed per minute",
        f"M3 S{spindle_speed}  ; spindle on",
        "G4 P2  ; wait 2s for spindle",
    ]


def _footer(safe_z: float) -> List[str]:
    return [
        "M5       ; spindle off",
        f"G0 Z{safe_z + 8:.3f}  ; lift",
        "G0 X0 Y0  ; park",
        "M30      ; end",
    ]


# ---------------------------------------------------------------------------
# Path generation helpers
# ---------------------------------------------------------------------------

def _coords_to_gcode(
    coords: List[Tuple[float, float]],
    depth: float,
    feed_xy: int,
    feed_z: int,
    safe_z: float,
) -> List[str]:
    """Mill a closed or open polygon path at given depth."""
    if len(coords) < 2:
        return []

    lines = []
    x0, y0 = coords[0]
    lines.append(f"G0 Z{safe_z:.3f}")
    lines.append(f"G0 X{x0:.4f} Y{y0:.4f}")
    lines.append(f"G1 Z{depth:.4f} F{feed_z}")

    for x, y in coords[1:]:
        lines.append(f"G1 X{x:.4f} Y{y:.4f} F{feed_xy}")

    # Close path if not already closed
    if coords[0] != coords[-1]:
        lines.append(f"G1 X{x0:.4f} Y{y0:.4f} F{feed_xy}")

    lines.append(f"G0 Z{safe_z:.3f}")
    return lines


def _extract_paths(geom) -> List[List[Tuple[float, float]]]:
    """Return a flat list of coordinate-lists from any Shapely geometry."""
    paths = []
    if geom is None or geom.is_empty:
        return paths

    if geom.geom_type == 'Polygon':
        paths.append(list(geom.exterior.coords))
        for interior in geom.interiors:
            paths.append(list(interior.coords))
    elif geom.geom_type in ('MultiPolygon', 'GeometryCollection'):
        for g in geom.geoms:
            paths.extend(_extract_paths(g))
    elif geom.geom_type in ('LineString', 'LinearRing'):
        paths.append(list(geom.coords))
    elif geom.geom_type == 'MultiLineString':
        for g in geom.geoms:
            paths.append(list(g.coords))

    return paths


# ---------------------------------------------------------------------------
# Isolation routing
# ---------------------------------------------------------------------------

def generate_isolation(params: IsolationParams) -> Optional[str]:
    session = get_session(params.session_id)
    if not session:
        return None

    copper = session['geometries'].get('copper_front')
    if copper is None or copper.is_empty:
        return None

    tool_radius = params.tool_diameter / 2.0
    cut_depth = -abs(params.depth)

    lines = _header(params.spindle_speed, "Isolation Routing")

    for pass_num in range(1, params.passes + 1):
        offset_dist = tool_radius * pass_num
        isolation_zone = copper.buffer(offset_dist, resolution=32)

        if isolation_zone.is_empty:
            continue

        lines.append(f"")
        lines.append(f"; === Isolation pass {pass_num}/{params.passes} — offset {offset_dist:.3f}mm ===")

        for path in _extract_paths(isolation_zone):
            lines.extend(_coords_to_gcode(
                path, cut_depth,
                params.feed_xy, params.feed_z, params.safe_z
            ))

    lines.extend(_footer(params.safe_z))
    gcode = "\n".join(lines)

    # Build preview toolpath data
    preview_paths = []
    for pass_num in range(1, params.passes + 1):
        offset_dist = (params.tool_diameter / 2.0) * pass_num
        zone = copper.buffer(offset_dist, resolution=32)
        for path in _extract_paths(zone):
            preview_paths.append([[round(x, 4), round(y, 4)] for x, y in path])

    session.setdefault('toolpaths', {})['isolation'] = {
        'color': '#ff44ff',
        'paths': preview_paths,
    }

    return gcode


# ---------------------------------------------------------------------------
# Drilling
# ---------------------------------------------------------------------------

def generate_drill(params: DrillParams) -> Optional[str]:
    session = get_session(params.session_id)
    if not session:
        return None

    drills = session.get('drills', [])
    if not drills:
        return None

    drill_depth = -abs(params.drill_depth)

    # Group by diameter
    by_diam: Dict[str, List] = {}
    for hit in drills:
        key = f"{hit['diameter']:.4f}"
        by_diam.setdefault(key, []).append(hit)

    lines = _header(params.spindle_speed, "Drilling")

    first_tool = True
    for diam_str, hits in sorted(by_diam.items()):
        diam = float(diam_str)
        lines.append("")
        lines.append(f"; === Drill {diam:.3f}mm — {len(hits)} holes ===")

        if not first_tool:
            lines.append("M5       ; stop spindle for tool change")
            lines.append("M0       ; pause — install drill")
            lines.append(f"M3 S{params.spindle_speed}  ; restart spindle")
            lines.append("G4 P2")
        first_tool = False

        for hit in hits:
            x, y = hit['x'], hit['y']
            lines.append(f"G0 Z{params.safe_z:.3f}")
            lines.append(f"G0 X{x:.4f} Y{y:.4f}")
            lines.append(f"G1 Z{drill_depth:.4f} F{params.feed_z}")
            lines.append(f"G0 Z{params.safe_z:.3f}")

    lines.extend(_footer(params.safe_z))
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Board cutout
# ---------------------------------------------------------------------------

def generate_cutout(params: CutoutParams) -> Optional[str]:
    session = get_session(params.session_id)
    if not session:
        return None

    outline = session['geometries'].get('outline')
    if outline is None or outline.is_empty:
        # Fall back to bounding box of all geometry
        all_geoms = [g for g in session['geometries'].values()
                     if g is not None and not g.is_empty]
        if not all_geoms:
            return None
        combined = unary_union(all_geoms)
        bounds = combined.bounds
        from shapely.geometry import box
        outline = box(*bounds)

    # Offset outline outward by half tool diameter so tool center follows edge
    tool_radius = params.tool_diameter / 2.0
    cut_outline = outline.buffer(tool_radius, resolution=32)

    total_depth = abs(params.total_depth)
    depth_per_pass = abs(params.depth_per_pass)
    num_passes = max(1, int(total_depth / depth_per_pass + 0.999))

    lines = _header(params.spindle_speed, "Board Cutout")
    lines.append(f"; Tool: {params.tool_diameter}mm end mill, {num_passes} passes")

    for pass_num in range(1, num_passes + 1):
        current_depth = min(pass_num * depth_per_pass, total_depth)
        cut_depth = -current_depth
        lines.append("")
        lines.append(f"; === Cutout pass {pass_num}/{num_passes} — depth {current_depth:.3f}mm ===")

        for path in _extract_paths(cut_outline):
            lines.extend(_coords_to_gcode(
                path, cut_depth,
                params.feed_xy, params.feed_z, params.safe_z
            ))

    lines.extend(_footer(params.safe_z))
    gcode = "\n".join(lines)

    # Store preview toolpath
    preview_paths = []
    for path in _extract_paths(cut_outline):
        preview_paths.append([[round(x, 4), round(y, 4)] for x, y in path])

    session.setdefault('toolpaths', {})['cutout'] = {
        'color': '#ff8800',
        'paths': preview_paths,
    }

    return gcode


def get_toolpaths(session_id: str) -> Dict:
    session = get_session(session_id)
    if not session:
        return {}
    return session.get('toolpaths', {})
