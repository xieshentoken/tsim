"""Offline checks of the topology CAD loop: CNC enforcement, grid builder, calibration (phase 2b).

    THERMAL_NUMERIC_PYTHON_DIR=<site-packages> python3 -I scripts/test-topology-cad.py
"""
import os
import sys
from pathlib import Path

site = os.environ.get("THERMAL_NUMERIC_PYTHON_DIR")
if not site:
    print("SKIP: set THERMAL_NUMERIC_PYTHON_DIR to the numeric runtime's site-packages")
    sys.exit(0)
sys.path.insert(0, site)
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/engine/topology/py"))

import numpy as np  # noqa: E402
from cnc import enforce, supersample, to_grid  # noqa: E402
from domain import build, inside, pin_array  # noqa: E402
from model2d import Model  # noqa: E402
from calibrate import calibrate, _evaluate  # noqa: E402
from cnc import opened  # noqa: E402
import candidate as C  # noqa: E402


def check(name, ok, detail):
    print(("ok  " if ok else "FAIL") + f" {name}: {detail}")
    if not ok:
        raise SystemExit(1)


# ---------------------------------------------------------------- 1. CNC enforcement
h = 0.05e-3                                   # 0.05 mm raster
ny, nx = 400, 600                             # 20 x 30 mm
cav = np.zeros((ny, nx), bool); cav[20:-20, 20:-20] = True
ports = np.zeros_like(cav)
ports[190:210, 40:60] = True; ports[190:210, -60:-40] = True

# a) A wide channel keeps its area except the four corners, rounded to the tool radius; a slot
#    narrower than the tool disappears.
F = np.zeros_like(cav)
F[160:240, 40:-40] = True                     # 4 mm wide channel joining the ports
F[60:80, 100:300] = True                      # 1 mm wide slot, not connected
F[60:120, 100:120] = False
r = enforce(F, cav, ports, None, h, tool_mm=2.0, rib_mm=0.5)
removed = (F[160:240, 40:-40] & ~r["coolant"][160:240, 40:-40]).sum() * h * h
radius = np.sqrt(removed / (4 * (1 - np.pi / 4)))      # corner radius implied by the removed area
check("tool rounds the channel's corners to at least its radius", 1.0e-3 <= radius <= 1.0e-3 + 3 * h and r["toolAccessible"],
      f"corner radius {radius * 1e3:.3f} mm for a 1 mm tool radius (raster {h * 1e3:g} mm)")
check("slot narrower than the tool is not milled", not r["coolant"][60:80, 120:300].any(), "1 mm slot with a 2 mm tool")
check("measured channel width", r["measuredChannelMm"] >= 2.0 - 2 * h * 1e3, f"largest sweeping tool {r['measuredChannelMm']:.2f} mm")

# b) A rib thinner than the minimum between two channels is milled away; a thick one stays.
F = np.zeros_like(cav)
F[100:300, 40:200] = True; F[100:300, 206:400] = True    # 0.3 mm rib at columns 200-205
F[100:300, 420:-40] = True                                # 1 mm rib at columns 400-419
F |= ports
r = enforce(F, cav, ports, None, h, tool_mm=2.0, rib_mm=0.5)
check("thin rib removed, thick rib kept", r["coolant"][150:250, 200:206].all() and not r["coolant"][150:250, 402:418].any() and r["ribsOk"],
      f"measured min rib after enforcement {r['measuredRibMm']:.2f} mm (exact check at 0.5 mm passed)")

# c) Pockets not connected to a port become stock; a layout whose ports cannot meet is flagged.
F = np.zeros_like(cav)
F[160:240, 40:-40] = True
F[40:100, 300:400] = True                     # isolated pocket
r = enforce(F, cav, ports, None, h, tool_mm=2.0, rib_mm=0.5)
check("isolated pocket becomes stock", not r["coolant"][40:100, 300:400].any() and r["connected"], f"coolant share {r['coolantShare']:.3f}")
F = np.zeros_like(cav); F[160:240, 40:280] = True; F[160:240, 320:-40] = True
r = enforce(F, cav, ports, None, h, tool_mm=2.0, rib_mm=0.5)
check("disconnected ports reported", not r["connected"] and any("connects" in p for p in r["problems"]), r["problems"][0] if r["problems"] else "")

# d) Frozen solids survive; the coarse grid conserves the coolant share.
frozen = np.zeros_like(cav); frozen[180:220, 280:320] = True   # a 2 mm screw boss inside a 6 mm channel
F = np.zeros_like(cav); F[140:260, 40:-40] = True
r = enforce(F, cav, ports, frozen, h, tool_mm=1.0, rib_mm=0.5)
check("frozen solid kept", not r["coolant"][frozen].any() and r["connected"], "boss inside the channel stays stock, flow goes round it")
coarse, share = to_grid(r["coolant"], 10)
check("coarse grid", coarse.shape == (40, 60) and abs(share.mean() - r["coolant"].mean()) < 1e-12, f"share {share.mean():.4f}")
up = supersample(np.array([[0.0, 1.0], [0.0, 1.0]]), 4)
check("supersampling", up.shape == (8, 8) and abs(up.mean() - 0.5) < 1e-12 and up[0, 0] == 0 and up[0, -1] == 1, "bilinear, cell-centred")

# e) Property: random smoothed layouts come out with both exact checks passing. Tool and rib limits
#    can fight in narrow necks; enforcement widens the slot to the tool there instead of leaving a
#    thin rib (the real 1192-pin plate hit this).
from scipy import ndimage as _nd  # noqa: E402
results = []
for seed in range(6):
    rng = np.random.default_rng(seed)
    field = _nd.gaussian_filter(rng.standard_normal((ny, nx)), 12)
    F = field > np.quantile(field[cav], 0.45)
    yy, xx = np.mgrid[0:ny, 0:nx]
    for cy, cx in ((200, 50), (200, nx - 50)):                 # coolant round the ports, so the tool reaches them
        F |= (yy - cy) ** 2 + (xx - cx) ** 2 <= 50 ** 2
    r = enforce(F | ports, cav, ports, None, h, tool_mm=2.0, rib_mm=1.0)
    results.append((r["toolAccessible"], r["ribsOk"], r["widened"]))
check("random layouts: tool access and rib width both hold", all(t and rb for t, rb, _ in results),
      f"{results} (tool access, ribs ok, widening rounds) per seed")

# ---------------------------------------------------------------- 2. Grid builder

def plate_domain(**over):
    cavity = {"xMin": 2.0, "xMax": 38.0, "yMin": 2.0, "yMax": 28.0}
    d = {"floorZ": 3.0, "coverZ": 6.0, "baseBottomZ": 0.0,
         "base": {"xMin": 0.0, "xMax": 40.0, "yMin": 0.0, "yMax": 30.0}, "cavity": cavity,
         "pins": pin_array(cavity, pitch=4.0, diameter=2.0, margin=1.0),
         "ports": [{"id": "in", "center": [5.0, 15.0], "diameter": 4.0, "role": "inlet"},
                   {"id": "out", "center": [35.0, 15.0], "diameter": 4.0, "role": "outlet"}],
         "heat": [{"kind": "rectangle", "xMin": 15.0, "xMax": 25.0, "yMin": 10.0, "yMax": 20.0, "powerW": 100.0}],
         "frozenSolid": [], "frozenFluid": [], "kBase": 200.0, "kRib": 200.0, "flowLpm": 0.5, "inletC": 25.0}
    d.update(over)
    return d


dom = plate_domain()
g = build(dom, 0.25)
rep = g["report"]
pb = g["problem"]
check("heat conserved on the grid", abs(rep["heatW"] - 100.0) < 1e-9 and pb.q_heat.max() > 0, f"{rep['heatW']:.12f} W")
Xc, Yc = np.meshgrid(np.linspace(2, 38, 1441), np.linspace(2, 28, 1041))   # fine reference raster
ref_stock = np.zeros(Xc.shape, bool)
for pin in dom["pins"]:
    ref_stock |= inside(pin, Xc, Yc)
for port in dom["ports"]:
    ref_stock &= ~inside({"kind": "circle", "center": port["center"], "diameter": port["diameter"]}, Xc, Yc)
fine_share = build(dom, 0.125)["report"]["baselineStockShare"]
e1, e2 = abs(rep["baselineStockShare"] / ref_stock.mean() - 1), abs(fine_share / ref_stock.mean() - 1)
# A 2 mm pin is 8 (16) cells across: square cells draw it a few percent too large or small
# (lattice error, absorbed by the 3D calibration); bounded, not exact.
check("pin stock share within the lattice error", e1 < 0.05 and e2 < 0.05 and not rep["problems"],
      f"reference {ref_stock.mean():.4f}; 0.25 mm cells {rep['baselineStockShare']:.4f} ({e1:.1%}), 0.125 mm {fine_share:.4f} ({e2:.1%})")
sq = {"kind": "polygon", "points": [[15, 10], [25, 10], [25, 20], [15, 20]]}
g2 = build(plate_domain(heat=[{**sq, "powerW": 100.0}]), 0.25)
check("polygon = rectangle", (g2["problem"].q_heat > 0).sum() == (pb.q_heat > 0).sum(), "same heated cells")
check("ports frozen as coolant", (g["baseline"][pb.inlet | pb.outlet] == 1).all() and not (g["free"] & (pb.inlet | pb.outlet)).any(), "")
# The frozen port cells contain the whole port opening (cell-centre cells fall up to half a cell short,
# which let stock sit inside the real opening).
hmm = g["report"]["cellMm"]
for port in dom["ports"]:
    th = np.linspace(0, 2 * np.pi, 720, endpoint=False)
    rr = np.linspace(0, port["diameter"] / 2, 40)
    PX = (port["center"][0] + np.outer(rr, np.cos(th))).ravel(); PY = (port["center"][1] + np.outer(rr, np.sin(th))).ravel()
    ii = np.clip(((PX - dom["base"]["xMin"]) / hmm).astype(int), 0, pb.nx - 1); jj = np.clip(((PY - dom["base"]["yMin"]) / hmm).astype(int), 0, pb.ny - 1)
    mask = pb.inlet if port["role"] == "inlet" else pb.outlet
    check(f"port {port['id']} opening inside its frozen cells", mask[jj, ii].all(), f"{int(mask.sum())} cells for a {port['diameter']} mm opening")
pb.inertia = 0.0
st = Model(pb).evaluate(g["baseline"])
heat, carried = Model(pb).energy_balance(st)
check("baseline plate solves", st["values"]["maxSurfaceC"] > 25 and abs(carried - heat) < 1e-9 * heat,
      f"max {st['values']['maxSurfaceC']:.2f} °C, Δp {st['values']['pressureDropPa']:.2f} Pa, energy {carried:.6f}/{heat:.6f} W")
clipped = build(plate_domain(ports=[{**dom["ports"][0], "center": [2.5, 15.0]}, dom["ports"][1]]), 0.25)["report"]["problems"]
check("a port reaching past the outline is a problem, not clipped silently", any("not inside the cavity" in q for q in clipped), "; ".join(clipped))
try:
    build(plate_domain(ports=dom["ports"][:1]), 0.25); bad = None
except ValueError as e:
    bad = str(e)
check("one inlet and one outlet required", bad is not None and "inlet" in bad, bad or "no error")

# ---------------------------------------------------------------- 3. Calibration
# Synthetic "3D" truth from the reduced model itself with known factors: the fit must recover
# them, and then predict the quantity it did not fit exactly.
g = build(plate_domain(), 1.0)
pb, rho = g["problem"], g["baseline"]
truth = _evaluate(pb, rho, c_h=1.3, inertia=0.0)
targets = {"pressureDropPa": 2.5 * truth["pressureDropPa"], "avgSurfaceC": truth["avgSurfaceC"], "maxSurfaceC": truth["maxSurfaceC"]}
cal = calibrate(pb, rho, targets, stage="stokes", fit="avgSurfaceC")
check("Stokes calibration recovers the factors", abs(cal["c_h"] - 1.3) < 1e-6 and abs(cal["dpRatio"] - 2.5) < 1e-9 and not cal["warnings"],
      f"c_h {cal['c_h']:.8f}, Δp ratio {cal['dpRatio']:.8f}")
check("unfitted quantity predicted", abs(cal["compare"]["maxSurfaceC"]["relativeError"]) < 1e-6 and not cal["compare"]["maxSurfaceC"]["fitted"],
      f"maxSurfaceC 3D {targets['maxSurfaceC']:.4f}, reduced {cal['compare']['maxSurfaceC']['reduced']:.4f}")
nu = pb.fluid.viscosity / pb.fluid.density
truth_i = _evaluate(pb, rho, c_h=0.8, eddy=20 * nu, inertia=1.0)
cal_i = calibrate(pb, rho, {"pressureDropPa": truth_i["pressureDropPa"], "maxSurfaceC": truth_i["maxSurfaceC"],
                            "avgSurfaceC": truth_i["avgSurfaceC"]}, stage="inertial", fit="maxSurfaceC")
check("inertial calibration recovers the eddy viscosity", abs(cal_i["eddyViscosityRatio"] / 20 - 1) < 1e-4 and abs(cal_i["c_h"] - 0.8) < 1e-4,
      f"eddy viscosity {cal_i['eddyViscosityRatio']:.4f} x molecular, c_h {cal_i['c_h']:.6f}; warnings {cal_i['warnings']}")
cal_bad = calibrate(pb, rho, {**targets, "avgSurfaceC": pb.t_in + 5 * (targets["avgSurfaceC"] - pb.t_in)}, stage="stokes")
check("poor fit flagged", any("outside 0.5-2" in w or "no floor" in w for w in cal_bad["warnings"]), cal_bad["warnings"][0] if cal_bad["warnings"] else "")

# ---------------------------------------------------------------- 4. One candidate, one geometry
# The polygons written to the STEP are what is checked, scored and selected (candidate.py).
tool, rib = 2.0, 1.0


def field_on(g, *boxes):
    """Coolant (1) in the given (x0, x1, y0, y1) boxes on the free cells, stock (0) elsewhere."""
    pb = g["problem"]
    X, Y = np.meshgrid(dom["base"]["xMin"] + (np.arange(pb.nx) + 0.5) * g["report"]["cellMm"],
                       dom["base"]["yMin"] + (np.arange(pb.ny) + 0.5) * g["report"]["cellMm"])
    f = np.zeros((pb.ny, pb.nx))
    for x0, x1, y0, y1 in boxes:
        f[(X >= x0) & (X <= x1) & (Y >= y0) & (Y <= y1)] = 1.0
    return np.where(g["free"], f, np.where(pb.cavity, 1.0, 0.0))


main = (4.0, 36.0, 13.0, 17.0)                         # 4 mm channel joining the ports through the heater

# CE-1: a band along the wall narrower than the tool. The old raster flag exempted frozen coolant
# and passed it; the candidate's own wall gap says no.
g1 = build(dom, 0.5, edge_clearance_mm=1.0)
f1 = field_on(g1, main)
k = 4
fine = lambda m: np.kron(np.asarray(m, bool), np.ones((k, k), bool))
keep = fine(g1["problem"].cavity & ~g1["free"] & ~g1["frozenSolid"])
from cnc import enforce as _enforce, supersample as _ss  # noqa: E402
r1 = _enforce(_ss(f1, k) > 0.5, fine(g1["problem"].cavity), keep, fine(g1["frozenSolid"]), 0.125e-3, tool, rib)
old_flag = bool(((((opened(r1["coolant"], tool / 0.125) & fine(g1["problem"].cavity)) | keep) == r1["coolant"]).all()))
# (a) detection: a candidate whose island sits 1 mm from the wall (the layout the old flag passed).
bad = C._finish({"islands": [[[3.0, 3.0], [20.0, 3.0], [20.0, 11.0], [3.0, 11.0]]], "cavity": dict(dom["cavity"]),
                 "floorZ": dom["floorZ"], "coverZ": dom["coverZ"]})
k1 = C.check(bad, dom, tool, rib)
check("CE-1a: a wall gap narrower than the tool is not manufacturable", old_flag and not r1["toolAccessible"] and not k1["manufacturable"]
      and abs(k1["measures"]["wallGapMm"] - 1.0) < 1e-9,
      f"old exempting flag {old_flag}; raster flag now {r1['toolAccessible']}; candidate check: {k1['problems'][0]}")
# (b) repair: from a narrow-band domain the candidate's frozen coolant is grown until the tool cuts it.
c1 = C.from_field(f1, g1, dom, tool, rib)
k1b = C.check(c1, dom, tool, rib)
check("CE-1b: the candidate made from it keeps the tool clearance", k1b["manufacturable"] and k1b["measures"]["wallGapMm"] >= tool,
      f"wall gap {k1b['measures']['wallGapMm']:.3f} mm")

# CE-2: the finalist with the best design objective is not the best manufacturable part.
clear = tool + 0.5
g2 = build(dom, 0.5, edge_clearance_mm=clear)
fine_slots = [(x, x + 1.0, 4.0, 26.0) for x in np.arange(14.0, 26.0, 2.0)]        # 1 mm slots: below the tool
wide_slots = [(15.0, 17.6, 4.0, 26.0), (20.5, 23.1, 4.0, 26.0)]                     # 2.6 mm slots: millable
fA, fB = field_on(g2, main, *fine_slots), field_on(g2, main, *wide_slots)
pb2 = g2["problem"]; pb2.inertia = 0.0
gA, gB = (Model(pb2).evaluate(f)["values"]["maxSurfaceC"] for f in (fA, fB))
sel = C.select(dom, [{"iteration": 1, "objective": gA, "rf": fA}, {"iteration": 2, "objective": gB, "rf": fB}],
               cell_mm=0.5, edge_clearance_mm=clear, tool_mm=tool, rib_mm=rib, objective="maxSurfaceC",
               limits=[{"quantity": "pressureDropPa", "max": 1e6}], model_settings={"inertia": 0.0}, grid=g2)
rA, rB = sel["rows"]
if os.environ.get("TOPOLOGY_DEBUG"):
    for r_ in sel["rows"]:
        print("  row", r_["iteration"], r_["check"]["manufacturable"], r_["check"]["problems"], {k_: (round(v_, 3) if isinstance(v_, float) else v_) for k_, v_ in r_["check"]["measures"].items()},
              "margin", r_["candidate"]["marginMm"], "islands", len(r_["candidate"]["islands"]), [l_["ok"] for l_ in r_["limits"]])
check("CE-2: selection by the manufacturable candidates", gA < gB and sel["selected"] is rB and rB["values"]["maxSurfaceC"] < rA["values"]["maxSurfaceC"]
      and rA["check"]["manufacturable"] and rB["check"]["manufacturable"],
      f"design objective A {gA:.2f} < B {gB:.2f} °C, but milled A {rA['values']['maxSurfaceC']:.2f} > milled B {rB['values']['maxSurfaceC']:.2f} °C; "
      f"selected iteration {sel['selected']['iteration']}, id {sel['selectedId'][:12]}")
again = C.from_field(fB, g2, dom, tool, rib, margin_cells=rB["candidate"]["marginMm"] / (2 * 0.125))
check("candidate id is deterministic", again["id"] == sel["selectedId"], again["id"][:12])
ev = C.evaluate(dom, sel["selected"]["candidate"], 0.5, clear, {"inertia": 0.0})
check("selected values are the candidate's own", ev["layoutSha256"] == sel["selected"]["layoutSha256"]
      and abs(ev["values"]["maxSurfaceC"] - sel["selected"]["values"]["maxSurfaceC"]) < 1e-12, f"layout {ev['layoutSha256'][:12]}")

print("All CAD-loop checks passed.")
