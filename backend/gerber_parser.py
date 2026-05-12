import zipfile
import re
from pathlib import Path
from typing import Optional, Dict, List, Any, Tuple

from shapely.geometry import Point, Polygon, LineString, box as shapely_box
from shapely.ops import unary_union
from shapely.affinity import translate, rotate as shapely_rotate

try:
    from gerbonara import GerberFile, ExcellonFile
    from gerbonara.graphic_primitives import MM, Circle, Line, Rectangle, ArcPoly
    GERBONARA_OK = True
except ImportError:
    GERBONARA_OK = False
    print("WARNING: gerbonara not installed. Run: pip install gerbonara")

# In-memory session storage
sessions: Dict[str, Dict] = {}

# Layer detection patterns (lowercased filename matching)
LAYER_PATTERNS = {
    'copper_front': [
        r'.*\.gtl$', r'.*f[_\-]?cu[_\-.].*', r'.*copper[_\-]?front.*',
        r'.*top[_\-]?copper.*', r'.*f\.cu\.gbr$', r'.*front.*copper.*',
    ],
    'copper_back': [
        r'.*\.gbl$', r'.*b[_\-]?cu[_\-.].*', r'.*copper[_\-]?back.*',
        r'.*bottom[_\-]?copper.*', r'.*b\.cu\.gbr$',
    ],
    'drill': [
        r'.*\.drl$', r'.*\.exc$', r'.*excellon.*', r'.*drill.*\.(txt|drl|exc)$',
        r'.*\.(ncd|xln)$', r'.*pth\.(drl|txt)$', r'.*npth\.(drl|txt)$',
        r'.*drill.*', r'.*\.txt$',
    ],
    'outline': [
        r'.*\.gko$', r'.*edge[_\-]?cuts.*', r'.*board[_\-]?outline.*',
        r'.*\.gm1$', r'.*outline.*\.gbr$', r'.*profile.*',
    ],
    'silk_front': [r'.*\.gto$', r'.*f[_\-]?silk.*'],
    'mask_front': [r'.*\.gts$', r'.*f[_\-]?mask.*'],
}


def detect_layer(filename: str) -> Optional[str]:
    name = filename.lower()
    for layer_type, patterns in LAYER_PATTERNS.items():
        for pattern in patterns:
            if re.match(pattern, name):
                return layer_type
    return None


def process_zip(zip_path: Path, session_dir: Path) -> Dict[str, Any]:
    """Extract ZIP, detect layers, parse geometries, return preview data."""
    extract_dir = session_dir / "extracted"
    extract_dir.mkdir(exist_ok=True)

    with zipfile.ZipFile(zip_path, 'r') as zf:
        zf.extractall(extract_dir)

    # Collect all files recursively
    all_files = [p for p in extract_dir.rglob("*") if p.is_file()]

    # Detect layer for each file (first match wins per layer type)
    chosen: Dict[str, Path] = {}
    undetected: List[str] = []
    for f in sorted(all_files):
        layer = detect_layer(f.name)
        if layer and layer not in chosen:
            chosen[layer] = f
        elif not layer:
            undetected.append(f.name)

    # Parse each detected layer
    geometries: Dict[str, Any] = {}
    drill_data: List[Dict] = []
    errors: List[str] = []

    for layer_type, filepath in chosen.items():
        if layer_type == 'drill':
            hits, err = _parse_excellon(filepath)
            drill_data.extend(hits)
            if err:
                errors.append(err)
        else:
            geom, err = _parse_gerber(filepath)
            geometries[layer_type] = geom
            if err:
                errors.append(err)

    # Compute global bounding box and normalize origin to (0,0)
    all_shapes = [g for g in geometries.values() if g is not None and not g.is_empty]
    drill_pts = [Point(d['x'], d['y']) for d in drill_data]

    if all_shapes or drill_pts:
        combined = unary_union(all_shapes + drill_pts)
        bounds = combined.bounds  # (minx, miny, maxx, maxy)
        dx, dy = -bounds[0], -bounds[1]
    else:
        bounds = (0, 0, 100, 100)
        dx, dy = 0.0, 0.0

    # Translate everything to origin
    norm_geoms: Dict[str, Any] = {}
    for k, g in geometries.items():
        if g is not None and not g.is_empty:
            norm_geoms[k] = translate(g, dx, dy)

    norm_drills = [
        {'x': round(d['x'] + dx, 4), 'y': round(d['y'] + dy, 4), 'diameter': round(d['diameter'], 4)}
        for d in drill_data
    ]

    board_w = round(bounds[2] - bounds[0], 3)
    board_h = round(bounds[3] - bounds[1], 3)

    session_id = session_dir.name
    sessions[session_id] = {
        'geometries': norm_geoms,
        'drills': norm_drills,
        'bounds': {'minx': 0, 'miny': 0, 'maxx': board_w, 'maxy': board_h},
        'files': {k: str(v) for k, v in chosen.items()},
    }

    # Build preview data
    layer_colors = {
        'copper_front': '#d4a017',
        'copper_back':  '#1e8bc3',
        'outline':      '#00ff88',
        'silk_front':   '#dddddd',
        'mask_front':   '#6688ff',
    }
    preview_layers: Dict[str, Any] = {}
    for name, geom in norm_geoms.items():
        if geom is None or geom.is_empty:
            continue
        preview_layers[name] = {
            'color': layer_colors.get(name, '#888888'),
            'polygons': _geometry_to_json(geom),
        }
    if norm_drills:
        preview_layers['drill'] = {
            'color': '#222222',
            'circles': [[d['x'], d['y'], d['diameter'] / 2] for d in norm_drills],
        }

    return {
        'session_id': session_id,
        'layers_detected': list(chosen.keys()),
        'drill_count': len(norm_drills),
        'bounds': sessions[session_id]['bounds'],
        'preview': preview_layers,
        'errors': errors,
        'undetected_files': [f for f in undetected if not f.startswith('.')],
    }


# ---------------------------------------------------------------------------
# Gerber parsing (gerbonara 0.9–0.13 API)
# ---------------------------------------------------------------------------

def _prim_to_shapely(prim):
    """Convert a gerbonara 0.13 GraphicPrimitive to a Shapely geometry."""
    if not getattr(prim, 'polarity_dark', True):
        return None  # clearing primitive — skip (simplified model)

    try:
        if isinstance(prim, Circle):
            if prim.r <= 0:
                return None
            return Point(prim.x, prim.y).buffer(prim.r, resolution=16)

        elif isinstance(prim, Line):
            if prim.width <= 0:
                ls = LineString([(prim.x1, prim.y1), (prim.x2, prim.y2)])
                return ls.buffer(0.05, resolution=8)
            ls = LineString([(prim.x1, prim.y1), (prim.x2, prim.y2)])
            return ls.buffer(prim.width / 2, resolution=8, cap_style=2)

        elif isinstance(prim, Rectangle):
            b = shapely_box(
                prim.x - prim.w / 2, prim.y - prim.h / 2,
                prim.x + prim.w / 2, prim.y + prim.h / 2,
            )
            if getattr(prim, 'rotation', 0):
                b = shapely_rotate(b, prim.rotation, origin=(prim.x, prim.y), use_radians=False)
            return b

        elif isinstance(prim, ArcPoly):
            pts = [(float(p[0]), float(p[1])) for p in prim.outline]
            if len(pts) >= 3:
                poly = Polygon(pts)
                if not poly.is_valid:
                    poly = poly.buffer(0)
                return poly if not poly.is_empty else None

    except Exception:
        pass
    return None


def _parse_gerber(filepath: Path) -> Tuple[Any, Optional[str]]:
    if not GERBONARA_OK:
        return None, "gerbonara not installed"
    try:
        gf = GerberFile.open(str(filepath))
        shapes = []
        for obj in gf.objects:
            try:
                for prim in obj.to_primitives(unit=MM):
                    s = _prim_to_shapely(prim)
                    if s is not None and not s.is_empty:
                        shapes.append(s)
            except Exception:
                pass

        if not shapes:
            return None, f"No geometry found in {filepath.name}"

        geom = unary_union(shapes)
        geom = geom.simplify(0.005, preserve_topology=True)
        return geom, None

    except Exception as e:
        return None, f"Error parsing {filepath.name}: {e}"


def _parse_excellon(filepath: Path) -> Tuple[List[Dict], Optional[str]]:
    if not GERBONARA_OK:
        return [], "gerbonara not installed"

    # Try auto-detect first, then fall back to explicit number formats
    # for files without decimal points (e.g. X5000Y5000 → 0.5000 in 2.4 format)
    formats_to_try: list = [None, (2, 4), (2, 3), (3, 3), (3, 4)]
    last_error: Optional[Exception] = None

    for fmt in formats_to_try:
        try:
            if fmt is None:
                ef = ExcellonFile.open(str(filepath))
            else:
                try:
                    from gerbonara.cam import FileSettings
                    settings = FileSettings(unit=MM, number_format=fmt)
                    ef = ExcellonFile.open(str(filepath), settings=settings)
                except (ImportError, TypeError):
                    continue

            hits = []
            for drill in ef.drills():
                try:
                    d_mm = drill.converted(MM)
                    x = float(d_mm.x)
                    y = float(d_mm.y)
                    diam = float(d_mm.aperture.diameter)
                    if diam > 0:
                        hits.append({'x': x, 'y': y, 'diameter': diam})
                except Exception:
                    continue

            if hits:
                return hits, None
        except Exception as e:
            last_error = e
            continue

    return [], f"Error parsing drill {filepath.name}: {last_error}"


# ---------------------------------------------------------------------------
# Shapely → JSON helpers
# ---------------------------------------------------------------------------

def _geometry_to_json(geom) -> List[Dict]:
    result = []
    if geom is None or geom.is_empty:
        return result
    if geom.geom_type == 'Polygon':
        result.append(_polygon_to_dict(geom))
    elif geom.geom_type in ('MultiPolygon', 'GeometryCollection'):
        for g in geom.geoms:
            if g.geom_type == 'Polygon':
                result.append(_polygon_to_dict(g))
            elif g.geom_type in ('MultiPolygon', 'GeometryCollection'):
                result.extend(_geometry_to_json(g))
    return result


def _polygon_to_dict(poly: Polygon) -> Dict:
    return {
        'exterior': [[round(x, 4), round(y, 4)] for x, y in poly.exterior.coords],
        'interiors': [
            [[round(x, 4), round(y, 4)] for x, y in ring.coords]
            for ring in poly.interiors
        ],
    }


def get_session(session_id: str) -> Optional[Dict]:
    return sessions.get(session_id)
