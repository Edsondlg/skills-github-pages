"""Convierte un herramental de doblado rotativo en STEP (p. ej. exportado de AutoForm) al formato
JSON del simulador (tb-tooling/1): mallas por herramienta, en el marco de la máquina, en posición
cerrada, más las cotas que usa el planificador (CLR del dado, ranura, longitudes).

Clasifica cada sólido/cascarón por geometría (superficies analíticas reconocidas con OpenCascade):
  - dado de doblez: toro de ranura (r ≈ radio del tubo) + barreno del eje (cilindros coaxiales al toro)
  - limpiador: toro de ranura sin barreno, detrás de la tangencia, del lado del dado
  - inserto de mordaza / mordaza / dado de presión: ranura cilíndrica paralela al eje del tubo,
    según su lado (dado / exterior) y si está delante o detrás de la tangencia
Los roles se pueden forzar con --role índice=rol.

Uso:  python step_tooling.py herramental.stp salida.json [--od 82.55] [--deflection 0.25]
                             [--role 2=bendDie --role 5=wiperDie ...]
                             [--resize pressureDie=600 --resize clampDie=90 --resize clampInsert=90]
Requiere OCP (pip install cadquery-ocp).
"""
import sys, json, math, base64, argparse
from array import array
from OCP.STEPControl import STEPControl_Reader
from OCP.TopExp import TopExp_Explorer
from OCP.TopAbs import TopAbs_SHELL, TopAbs_FACE, TopAbs_REVERSED
from OCP.TopoDS import TopoDS
from OCP.TopLoc import TopLoc_Location
from OCP.BRep import BRep_Tool
from OCP.BRepMesh import BRepMesh_IncrementalMesh
from OCP.Bnd import Bnd_Box
from OCP.BRepBndLib import BRepBndLib
from OCP.GeomConvert import GeomConvert_SurfToAnaSurf
from OCP.GeomAdaptor import GeomAdaptor_Surface
from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Torus

ROLES = ('bendDie', 'clampInsert', 'clampDie', 'pressureDie', 'wiperDie', 'wiperHolder', 'other')


def vec(p): return [p.X(), p.Y(), p.Z()]
def sub(a, b): return [a[0]-b[0], a[1]-b[1], a[2]-b[2]]
def dot(a, b): return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
def cross(a, b): return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]]
def norm(a):
    l = math.sqrt(dot(a, a)); return [x / l for x in a]


def analytic(face, tol=0.05):
    s = BRep_Tool.Surface_s(face)
    conv = GeomConvert_SurfToAnaSurf(s); conv.SetConvType()
    a = conv.ConvertToAnalytical(tol)
    if a is None: return None
    ad = GeomAdaptor_Surface(a); t = ad.GetType()
    if t == GeomAbs_Cylinder:
        c = ad.Cylinder(); return ('cyl', c.Radius(), vec(c.Axis().Direction()), vec(c.Location()))
    if t == GeomAbs_Torus:
        c = ad.Torus(); return ('torus', c.MajorRadius(), c.MinorRadius(), vec(c.Axis().Direction()), vec(c.Location()))
    return None


def shells(path):
    r = STEPControl_Reader(); r.ReadFile(path); r.TransferRoots(); shape = r.OneShape()
    out = []; ex = TopExp_Explorer(shape, TopAbs_SHELL)
    while ex.More():
        out.append(TopoDS.Shell(ex.Current())); ex.Next()
    return out


def bbox(sh):
    b = Bnd_Box(); BRepBndLib.Add_s(sh, b); mn, mx = b.CornerMin(), b.CornerMax()
    return vec(mn), vec(mx)


def mesh(sh, deflection):
    BRepMesh_IncrementalMesh(sh, deflection, False, 0.35, True)
    pos, idx = [], []
    ex = TopExp_Explorer(sh, TopAbs_FACE)
    while ex.More():
        f = TopoDS.Face(ex.Current()); ex.Next()
        loc = TopLoc_Location(); tri = BRep_Tool.Triangulation_s(f, loc)
        if tri is None: continue
        tr = loc.Transformation(); base = len(pos)
        for i in range(1, tri.NbNodes() + 1):
            p = tri.Node(i).Transformed(tr); pos.append(vec(p))
        rev = f.Orientation() == TopAbs_REVERSED
        for i in range(1, tri.NbTriangles() + 1):
            a, b, c = tri.Triangle(i).Get()
            if rev: b, c = c, b
            idx += [base + a - 1, base + b - 1, base + c - 1]
    return pos, idx


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('step'); ap.add_argument('out')
    ap.add_argument('--od', type=float, default=None, help='diámetro exterior del tubo (mm); por omisión 2·radio de ranura')
    ap.add_argument('--deflection', type=float, default=0.25)
    ap.add_argument('--role', action='append', default=[], help='índice=rol para forzar la clasificación')
    ap.add_argument('--name', default=None)
    ap.add_argument('--resize', action='append', default=[],
                    help='rol=longitud (mm): ajusta la longitud a lo largo del tubo desplazando el extremo lejano '
                         'a través del mayor tramo sin vértices (no deforma barrenos ni ranuras)')
    a = ap.parse_args()

    parts = []
    for i, sh in enumerate(shells(a.step)):
        info = {'index': i, 'shape': sh, 'bbox': bbox(sh), 'tori': [], 'cyls': []}
        ex = TopExp_Explorer(sh, TopAbs_FACE)
        while ex.More():
            f = TopoDS.Face(ex.Current()); ex.Next()
            an = analytic(f)
            if an and an[0] == 'torus': info['tori'].append(an)
            if an and an[0] == 'cyl': info['cyls'].append(an)
        parts.append(info)

    # Groove torus: the one shared by the most parts (die + wiper), largest major radius.
    tori = [t for p in parts for t in p['tori']]
    if not tori: sys.exit('No se encontró ningún toro de ranura: no parece un herramental de doblado rotativo')
    R = max(t[1] for t in tori); groove = [t for t in tori if abs(t[1] - R) < 0.05]
    rg = min(t[2] for t in groove)
    axis = norm(groove[0][3]); C = groove[0][4]
    od = a.od or 2 * rg
    # Tube axis direction and tangent point: groove cylinders (r ≈ rg) parallel to each other and ⟂ axis.
    gcyl = [c for p in parts for c in p['cyls'] if abs(c[1] - rg) < 0.1 and abs(dot(norm(c[2]), axis)) < 1e-3]
    tdir = norm(gcyl[0][2])
    radial = norm(cross(tdir, axis))           # in the bend plane, ⟂ tube axis
    # Tube line closest to the die: groove cylinder whose distance from the die axis ≈ R.
    def dist_axis(p):  # distance of point p from the die axis line
        v = sub(p, C); w = sub(v, [axis[k] * dot(v, axis) for k in range(3)]); return math.sqrt(dot(w, w))
    near = [c for c in gcyl if abs(dist_axis(c[3]) - R) < 0.5]
    P0 = near[0][3]
    # Tangent point T: foot of the die centre on the tube line; die side = −radial or +radial.
    v = sub(P0, C); T = [P0[k] - tdir[k] * dot(v, tdir) for k in range(3)]
    side = norm(sub(C, T))                      # from the tangent toward the die centre (die side)
    # Rear (incoming) side: where the longest groove part lies (pressure die).
    def along(p): return dot(sub(p, T), tdir)
    long_part = max(parts, key=lambda p: max(abs(along(p['bbox'][0])), abs(along(p['bbox'][1]))) if any(abs(dot(norm(c[2]), axis)) < 1e-3 and abs(c[1] - rg) < 0.1 for c in p['cyls']) and not p['tori'] else 0)
    mid = [(long_part['bbox'][0][k] + long_part['bbox'][1][k]) / 2 for k in range(3)]
    feed = tdir if along(mid) < 0 else [-x for x in tdir]  # feed points from the rear toward the front
    # Machine frame: +X = feed, −Z = die side, +Y completes a right-handed frame.
    mX = feed; mZ = [-x for x in side]; mY = cross(mZ, mX)
    flipped = dot(mY, axis) < 0                  # STEP "up" maps to machine down (frame kept proper)

    def to_machine(p):
        d = sub(p, T); return [dot(d, mX), dot(d, mY), dot(d, mZ)]

    out_parts = []
    for p in parts:
        mn, mx = p['bbox']
        corners = [to_machine([x, y, z]) for x in (mn[0], mx[0]) for y in (mn[1], mx[1]) for z in (mn[2], mx[2])]
        lo = [min(c[k] for c in corners) for k in range(3)]; hi = [max(c[k] for c in corners) for k in range(3)]
        has_groove_torus = any(abs(t[1] - R) < 0.05 for t in p['tori'])
        # Open offset: groove cylinder of this part vs the tube axis (machine z of the groove axis).
        gz = [to_machine(c[3])[2] for c in p['cyls'] if abs(c[1] - rg) < 0.1 and abs(dot(norm(c[2]), axis)) < 1e-3]
        ahead, behind = lo[0] >= -1.0, hi[0] <= 1.0
        die_side, outside = hi[2] <= 0.5, lo[2] >= -0.5
        if has_groove_torus and lo[2] < -1.05 * R: role = 'bendDie'      # reaches past the die centre
        elif has_groove_torus: role = 'wiperDie'                          # nests in the die groove
        elif gz and ahead and die_side: role = 'clampInsert'
        elif gz and ahead and outside: role = 'clampDie'
        elif gz and behind and outside: role = 'pressureDie'
        else: role = 'other'
        p.update(role=role, lo=lo, hi=hi, open_offset=(gz[0] if gz and role in ('clampDie', 'pressureDie') else 0.0))
    # Several parts nest in the groove behind the tangent: the largest is the holder, the others wiper dies.
    wipers = sorted([p for p in parts if p['role'] == 'wiperDie'], key=lambda p: (p['hi'][0] - p['lo'][0]) * (p['hi'][2] - p['lo'][2]))
    for w in wipers[1:]: w['role'] = 'wiperHolder'
    for spec in a.role:
        i, r = spec.split('='); assert r in ROLES, f'rol desconocido {r}'; parts[int(i)]['role'] = r

    resize = {}
    for spec in a.resize:
        r, v = spec.split('='); assert r in ROLES, f'rol desconocido {r}'; resize[r] = float(v)

    def resize_x(pts, new_len):
        # Move the far end (away from the tangent) through the widest vertex-free span along X.
        xs = sorted(set(round(q[0], 4) for q in pts)); lo, hi = xs[0], xs[-1]
        delta = new_len - (hi - lo)
        behind = abs(hi) <= abs(lo)               # part lies behind the tangent (x ≤ 0)
        gaps = sorted(((xs[i + 1] - xs[i], xs[i], xs[i + 1]) for i in range(len(xs) - 1)), reverse=True)
        w, g0, g1 = gaps[0]
        if delta < 0 and w <= -delta + 0.5:
            sys.exit(f'No hay un tramo libre de {-delta:.1f} mm para acortar la pieza; ajuste el modelo en CAD')
        cut = (g0 + g1) / 2
        for q in pts:
            if behind and q[0] < cut: q[0] -= delta
            if not behind and q[0] > cut: q[0] += delta
        return round(hi - lo + delta, 3), round(cut, 1)

    for p in parts:
        pos, idx = mesh(p['shape'], a.deflection)
        off = p['open_offset']
        pts = []
        for q in pos:
            m = to_machine(q); m[2] -= off; pts.append(m)
        if p['role'] in resize:
            old = p['hi'][0] - p['lo'][0]
            new, cut = resize_x(pts, resize[p['role']])
            if p['hi'][0] <= 1.0: p['lo'][0] = p['hi'][0] - new
            else: p['hi'][0] = p['lo'][0] + new
            print(f"  {p['role']}: longitud {old:.1f} → {new:.1f} mm (corte en x = {cut} mm)", file=sys.stderr)
        mp = array('f')
        for m in pts: mp.extend(m)
        mi = array('I', idx)
        out_parts.append({
            'index': p['index'], 'role': p['role'], 'openOffset': round(off, 3),
            'bbox': [[round(v, 2) for v in p['lo']], [round(v, 2) for v in p['hi']]],
            'vertices': len(pos), 'triangles': len(idx) // 3,
            'positions': base64.b64encode(mp.tobytes()).decode(), 'indices': base64.b64encode(mi.tobytes()).decode(),
        })
        print(f"parte {p['index']}: {p['role']:12s} caja X[{p['lo'][0]:.1f},{p['hi'][0]:.1f}] Y[{p['lo'][1]:.1f},{p['hi'][1]:.1f}] Z[{p['lo'][2]:.1f},{p['hi'][2]:.1f}] abierta {off:.1f} mm, {len(idx)//3} triángulos", file=sys.stderr)

    def role_len(r):
        ps = [p for p in parts if p['role'] == r]
        return round(max(p['hi'][0] - p['lo'][0] for p in ps), 2) if ps else None
    def role_h(r):
        ps = [p for p in parts if p['role'] == r]
        return round(max(p['hi'][1] - p['lo'][1] for p in ps), 2) if ps else None
    def role_w(r):
        ps = [p for p in parts if p['role'] == r]
        return round(max(p['hi'][2] - p['lo'][2] for p in ps), 2) if ps else None
    res = {
        'format': 'tb-tooling/1', 'name': a.name or a.step.rsplit('/', 1)[-1].rsplit('.', 1)[0],
        'units': 'mm', 'OD': round(od, 3),
        'frame': 'máquina: tangencia en el origen, avance +X, dado en −Z, eje del dado vertical (+Y); posición cerrada',
        'flippedVertical': flipped,
        'dims': {
            'dieClr': round(R, 3), 'grooveR': round(rg, 3), 'dieHeight': role_h('bendDie'),
            'dieOuterR': round(R, 2),   # groove centred on the die rim (groove depth = tube radius)
            # Die bore: smallest cylinder of the die coaxial with the bend axis (the machine spindle fits it).
            'dieBoreR': round(min((c[1] for c in next(p for p in parts if p['role'] == 'bendDie')['cyls']
                                   if abs(abs(dot(norm(c[2]), axis)) - 1) < 1e-3 and dist_axis(c[3]) < 1), default=0.25 * R), 2),
            'clampLength': role_len('clampDie') or role_len('clampInsert'), 'clampWidth': role_w('clampDie'), 'clampHeight': role_h('clampDie'),
            'pressureDieLength': role_len('pressureDie'), 'pressureDieWidth': role_w('pressureDie'), 'pressureDieHeight': role_h('pressureDie'),
            'wiperLength': role_len('wiperDie'), 'wiperHolderLength': role_len('wiperHolder'),
            'clampOpen': round(next((p['open_offset'] for p in parts if p['role'] == 'clampDie'), 0), 2),
            'pressureDieOpen': round(next((p['open_offset'] for p in parts if p['role'] == 'pressureDie'), 0), 2),
        },
        'parts': out_parts,
    }
    with open(a.out, 'w') as fh: json.dump(res, fh)
    print(json.dumps({k: v for k, v in res.items() if k != 'parts'}, indent=1, ensure_ascii=False), file=sys.stderr)


if __name__ == '__main__':
    main()
