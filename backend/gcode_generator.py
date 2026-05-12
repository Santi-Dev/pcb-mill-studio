import re
from datetime import datetime
from typing import List, Tuple, Dict, Any, Optional

from shapely.geometry import Polygon, MultiPolygon, LinearRing, box
from shapely.ops import unary_union

from backend.gerber_parser import get_session
from backend.models import IsolationParams, DrillParams, CutoutParams, ProbeParams, HeightMapParams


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
    height_map: Optional[List[Dict]] = None,
) -> List[str]:
    """Mill a closed or open polygon path at given depth."""
    if len(coords) < 2:
        return []

    lines = []
    x0, y0 = coords[0]
    lines.append(f"G0 Z{safe_z:.3f}")
    lines.append(f"G0 X{x0:.4f} Y{y0:.4f}")

    if height_map:
        z_off = _idw_interpolate(height_map, x0, y0)
        lines.append(f"G1 Z{depth + z_off:.4f} F{feed_z}")
    else:
        lines.append(f"G1 Z{depth:.4f} F{feed_z}")

    for x, y in coords[1:]:
        if height_map:
            z_off = _idw_interpolate(height_map, x, y)
            lines.append(f"G1 X{x:.4f} Y{y:.4f} Z{depth + z_off:.4f} F{feed_xy}")
        else:
            lines.append(f"G1 X{x:.4f} Y{y:.4f} F{feed_xy}")

    # Close path if not already closed
    if coords[0] != coords[-1]:
        if height_map:
            z_off = _idw_interpolate(height_map, x0, y0)
            lines.append(f"G1 X{x0:.4f} Y{y0:.4f} Z{depth + z_off:.4f} F{feed_xy}")
        else:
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
# Height map helpers
# ---------------------------------------------------------------------------

def _idw_interpolate(points: List[Dict], x: float, y: float) -> float:
    """Inverse-distance-weighted interpolation of Z at (x, y)."""
    if not points:
        return 0.0
    total_w, total_z = 0.0, 0.0
    for p in points:
        d2 = (p['x'] - x) ** 2 + (p['y'] - y) ** 2
        if d2 < 1e-8:
            return float(p['z'])
        w = 1.0 / d2
        total_w += w
        total_z += w * float(p['z'])
    return total_z / total_w if total_w > 0 else 0.0


def apply_height_map_to_gcode(gcode: str, points: List[Dict]) -> str:
    """Apply Z surface height correction to a G-code string using probe data."""
    if not points:
        return gcode

    result = []
    curr_x, curr_y = 0.0, 0.0

    for line in gcode.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(';'):
            result.append(line)
            continue

        x_m = re.search(r'[Xx]([-\d.]+)', line)
        y_m = re.search(r'[Yy]([-\d.]+)', line)
        z_m = re.search(r'[Zz]([-\d.]+)', line)

        if x_m:
            curr_x = float(x_m.group(1))
        if y_m:
            curr_y = float(y_m.group(1))

        if z_m:
            prog_z = float(z_m.group(1))
            if prog_z < 0:
                z_off = _idw_interpolate(points, curr_x, curr_y)
                new_z = prog_z + z_off
                line = re.sub(r'[Zz][-\d.]+', f'Z{new_z:.4f}', line, count=1)

        result.append(line)

    return '\n'.join(result)


# ---------------------------------------------------------------------------
# Isolation routing
# ---------------------------------------------------------------------------

def generate_isolation(params: IsolationParams) -> Optional[str]:
    session = get_session(params.session_id)
    if not session:
        return None

    copper = session['geometries'].get(params.layer or 'copper_front')
    if copper is None or copper.is_empty:
        # Try alternate layer name
        copper = session['geometries'].get('copper_front')
        if copper is None or copper.is_empty:
            return None

    tool_radius = params.tool_diameter / 2.0
    cut_depth = -abs(params.depth)

    # Load stored height map if apply_height_map is set
    height_map = None
    if params.apply_height_map:
        height_map = session.get('height_map_points')

    lines = _header(params.spindle_speed, f"Isolation Routing ({params.layer or 'copper_front'})")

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
                params.feed_xy, params.feed_z, params.safe_z,
                height_map=height_map,
            ))

    lines.extend(_footer(params.safe_z))
    gcode = "\n".join(lines)

    # Store generated gcode in session for height map apply
    session.setdefault('generated', {})['isolation'] = gcode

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
    gcode = "\n".join(lines)
    session.setdefault('generated', {})['drill'] = gcode
    return gcode


# ---------------------------------------------------------------------------
# Board cutout
# ---------------------------------------------------------------------------

def generate_cutout(params: CutoutParams) -> Optional[str]:
    session = get_session(params.session_id)
    if not session:
        return None

    outline = session['geometries'].get('outline')
    if outline is None or outline.is_empty:
        all_geoms = [g for g in session['geometries'].values()
                     if g is not None and not g.is_empty]
        if not all_geoms:
            return None
        combined = unary_union(all_geoms)
        bounds = combined.bounds
        outline = box(*bounds)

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

    preview_paths = []
    for path in _extract_paths(cut_outline):
        preview_paths.append([[round(x, 4), round(y, 4)] for x, y in path])

    session.setdefault('toolpaths', {})['cutout'] = {
        'color': '#ff8800',
        'paths': preview_paths,
    }
    session.setdefault('generated', {})['cutout'] = gcode
    return gcode


# ---------------------------------------------------------------------------
# Z Probe G-code
# ---------------------------------------------------------------------------

def generate_probe_single(params: ProbeParams) -> str:
    lines = [
        "; PCB Mill Studio — Z Probe (single point)",
        "G21 G90 G94",
        f"; Touch plate thickness: {params.plate_thickness}mm",
        f"G38.2 Z-{abs(params.max_depth):.3f} F{params.probe_feed}  ; probe toward bed",
        f"G92 Z{params.plate_thickness:.4f}  ; set Z=plate_thickness at contact",
        f"G0 Z{params.safe_z:.3f}  ; lift",
        "M30",
    ]
    return '\n'.join(lines)


def generate_probe_grid(params: HeightMapParams) -> Optional[str]:
    from backend.gerber_parser import get_session as _gs
    session = _gs(params.session_id)
    if not session:
        return None

    bounds = session.get('bounds', {})
    min_x = bounds.get('minx', 0.0)
    min_y = bounds.get('miny', 0.0)
    max_x = bounds.get('maxx', 50.0)
    max_y = bounds.get('maxy', 50.0)

    gx = max(params.grid_x, 1)
    gy = max(params.grid_y, 1)

    xs = [min_x + (max_x - min_x) * i / (gx - 1) for i in range(gx)] if gx > 1 else [(min_x + max_x) / 2]
    ys = [min_y + (max_y - min_y) * j / (gy - 1) for j in range(gy)] if gy > 1 else [(min_y + max_y) / 2]

    lines = [
        f"; PCB Mill Studio — Height Map Probe {gx}x{gy} ({gx * gy} points)",
        "G21 G90 G94",
        f"; Board: X{min_x:.1f}-{max_x:.1f} Y{min_y:.1f}-{max_y:.1f}",
        f"G0 Z{params.safe_z:.3f}",
    ]

    for j, y in enumerate(ys):
        row = xs if j % 2 == 0 else list(reversed(xs))
        for x in row:
            lines.append(f"G0 X{x:.3f} Y{y:.3f}  ; move to probe point")
            lines.append(f"G38.2 Z-{abs(params.max_depth):.3f} F{params.probe_feed}")
            lines.append(f"G0 Z{params.safe_z:.3f}")

    lines.append("M30")
    return '\n'.join(lines)


# ---------------------------------------------------------------------------
# Toolpath / session accessors
# ---------------------------------------------------------------------------

def get_toolpaths(session_id: str) -> Dict:
    session = get_session(session_id)
    if not session:
        return {}
    return session.get('toolpaths', {})


def store_height_map(session_id: str, points: List[Dict]) -> bool:
    session = get_session(session_id)
    if not session:
        return False
    session['height_map_points'] = points
    return True


def apply_height_map_endpoint(session_id: str, gcode_key: str, points: List[Dict]) -> Optional[str]:
    """Apply height map to a previously generated gcode stored in session."""
    session = get_session(session_id)
    if not session:
        return None
    gcode = session.get('generated', {}).get(gcode_key)
    if not gcode:
        return None
    return apply_height_map_to_gcode(gcode, points)
