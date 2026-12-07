"""Offline checks of the reduced two-layer model (src/engine/topology/py/model2d.py).

Run with the pinned numeric runtime:
    THERMAL_NUMERIC_PYTHON_DIR=<home>/runtime/numeric/<dir>/python python3 -I scripts/test-topology-model.py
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
import scipy.sparse as sp  # noqa: E402
from model2d import Fluid, Model, Problem, NU_ONE_SIDE, STEP  # noqa: E402


def disc(nx, ny, h, cx, cy, r):
    x = (np.arange(nx) + 0.5) * h
    y = (np.arange(ny) + 0.5) * h
    X, Y = np.meshgrid(x, y)
    return (X - cx) ** 2 + (Y - cy) ** 2 <= r * r


def small_problem(nx=20, ny=12, h=0.5e-3, flow=6e-7, seed=1):
    cav = np.ones((ny, nx), bool)
    cav[0, :] = cav[-1, :] = False          # side walls of stock around the cavity
    cav[:, 0] = cav[:, -1] = False
    inlet = disc(nx, ny, h, 2.5 * h, ny * h / 2, 1.2 * h) & cav
    outlet = disc(nx, ny, h, (nx - 2.5) * h, ny * h / 2, 1.2 * h) & cav
    q = np.zeros((ny, nx))
    q[3:ny - 3, 6:nx - 6] = 2e4
    pb = Problem(nx=nx, ny=ny, h=h, H=1e-3, Hb=2e-3, k_rib=200.0, k_base=200.0, cavity=cav,
                 inlet=inlet, outlet=outlet, flow=flow, t_in=25.0, q_heat=q, alpha_ratio=20.0, q_alpha=1.0)
    rng = np.random.default_rng(seed)
    rho = np.clip(0.5 + 0.4 * rng.standard_normal((ny, nx)), 0.05, 0.95)
    rho = 0.5 * rho + 0.125 * (np.roll(rho, 1, 0) + np.roll(rho, -1, 0) + np.roll(rho, 1, 1) + np.roll(rho, -1, 1))
    rho[inlet | outlet] = 1.0
    rho[~cav] = 0.0
    return pb, rho, (inlet | outlet | ~cav)


def check(name, ok, detail):
    print(("ok  " if ok else "FAIL") + f" {name}: {detail}")
    if not ok:
        raise SystemExit(1)


def dense_complex_step(fun, z0):
    n = z0.size
    cols = []
    for k in range(n):
        dz = np.zeros(n, complex); dz[k] = 1j * STEP
        cols.append(fun(z0 + dz).imag / STEP)
    return np.array(cols).T


# 1. Coloured Jacobians equal brute-force complex-step Jacobians.
pb, rho, _ = small_problem(nx=8, ny=7, h=0.5e-3)
m = Model(pb)
rng = np.random.default_rng(3)
x = rng.standard_normal(m.flow_layout["size"]) * 0.05
x[m.flow_layout["index"]["p"][pb.cavity]] *= 1000
Jc = m.flow_jacobian(x, rho).toarray()
Jd = dense_complex_step(lambda z: m._flow_vector(z, rho, 1.0), x.astype(complex))
check("flow Jacobian colouring", np.abs(Jc - Jd).max() <= 1e-12 * np.abs(Jd).max(),
      f"max difference {np.abs(Jc - Jd).max():.2e} of {np.abs(Jd).max():.2e}")
lay = m._rho_layout()
Jr = m.flow_rho_jacobian(x, rho).toarray()
Jrd = dense_complex_step(lambda z: m._flow_vector(x.astype(complex), m._unpack(z, lay)["rho"], 1.0),
                         m._pack({"rho": rho}, lay, complex))
check("flow d/drho colouring", np.abs(Jr - Jrd).max() <= 1e-12 * max(np.abs(Jrd).max(), 1e-300), f"max difference {np.abs(Jr - Jrd).max():.2e}")
F = m._unpack(x, m.flow_layout)
y = rng.standard_normal(m.thermal_layout["size"]) + 30
Jt = m.thermal_jacobian(F["u"], F["v"], rho).toarray()
Jtd = dense_complex_step(lambda z: m._thermal_vector(z, F["u"], F["v"], rho), y.astype(complex))
check("thermal Jacobian colouring", np.abs(Jt - Jtd).max() <= 1e-12 * np.abs(Jtd).max(), f"max difference {np.abs(Jt - Jtd).max():.2e}")
Jtx = m.thermal_flow_jacobian(y, x, rho).toarray()
Jtxd = dense_complex_step(lambda z: m._thermal_vector(y.astype(complex), m._unpack(z, m.flow_layout)["u"], m._unpack(z, m.flow_layout)["v"], rho), x.astype(complex))
check("thermal d/d(u,v) colouring", np.abs(Jtx - Jtxd).max() <= 1e-12 * np.abs(Jtxd).max(), f"max difference {np.abs(Jtx - Jtxd).max():.2e}")
Jtr = m.thermal_rho_jacobian(y, F["u"], F["v"], rho).toarray()
Jtrd = dense_complex_step(lambda z: m._thermal_vector(y.astype(complex), F["u"], F["v"], m._unpack(z, lay)["rho"]), m._pack({"rho": rho}, lay, complex))
check("thermal d/drho colouring", np.abs(Jtr - Jtrd).max() <= 1e-12 * np.abs(Jtrd).max(), f"max difference {np.abs(Jtr - Jtrd).max():.2e}")


# 2. Straight channel: pressure gradient against the Brinkman-Hele-Shaw solution.
def channel_gradient(ny):
    W, L, H, ubar = 10e-3, 30e-3, 2e-3, 0.005
    h = W / ny
    nx = int(round(L / h))
    cav = np.ones((ny, nx), bool)
    inlet = disc(nx, ny, h, 3e-3, W / 2, 2e-3)
    outlet = disc(nx, ny, h, L - 3e-3, W / 2, 2e-3)
    Q = ubar * W * H
    pb = Problem(nx=nx, ny=ny, h=h, H=H, Hb=2e-3, k_rib=200, k_base=200, cavity=cav, inlet=inlet, outlet=outlet,
                 flow=Q, t_in=20, q_heat=np.zeros((ny, nx)))
    m = Model(pb)
    st = m.evaluate(np.ones((ny, nx)))
    P = m._unpack(st["flow"]["x"], m.flow_layout)["p"]
    i1, i2 = int(10e-3 / h), int(20e-3 / h)
    G = (P[:, i2].mean() - P[:, i1].mean()) / ((i2 - i1) * h)
    mu = pb.fluid.viscosity
    kappa = np.sqrt(12) / H
    exact = -12 * mu * Q / (H ** 3 * W * (1 - np.tanh(kappa * W / 2) / (kappa * W / 2)))
    return G, exact


G1, exact = channel_gradient(40)
G2, _ = channel_gradient(80)
e1, e2 = abs(G1 / exact - 1), abs(G2 / exact - 1)
check("channel pressure gradient (Brinkman-Hele-Shaw)", e2 < 0.01 and e2 < e1,
      f"exact {exact:.4g} Pa/m; 40 cells {G1:.4g} ({e1:.2%}); 80 cells {G2:.4g} ({e2:.2%})")


# 3. Uniform heating of a wide shallow channel fed across its full width (strip ports), so the
#    flow and temperature are uniform across it: Tb - Td = q''/h_f, dTd/dx = q''/(rho cp H ubar).
#    (Round ports in a wide plate leave hot stagnant corners whose heat the base conducts sideways.)
#    A thin, modest base keeps the conduction length sqrt(Hb kb / h_f) at ~4 mm, so the centre,
#    50 mm from either port, is thermally developed.
ny, nx, h = 40, 100, 1e-3
W, H, ubar, qf = ny * h, 0.5e-3, 0.05, 1e4
cav = np.ones((ny, nx), bool)
inlet = np.zeros((ny, nx), bool); inlet[:, :3] = True
outlet = np.zeros((ny, nx), bool); outlet[:, -3:] = True
pb = Problem(nx=nx, ny=ny, h=h, H=H, Hb=1e-3, k_rib=50, k_base=50, cavity=cav, inlet=inlet, outlet=outlet,
             flow=ubar * W * H, t_in=20, q_heat=np.full((ny, nx), qf))
m = Model(pb)
st = m.evaluate(np.ones((ny, nx)))
T = m._unpack(st["thermal"]["y"], m.thermal_layout)
j, i = ny // 2, nx // 2
d = T["Tb"][j, i] - T["Td"][j, i]
check("uniform heating: Tb - Td = q''/h_f at the centre", abs(d / (qf / m.h_f) - 1) < 0.01,
      f"{d:.4f} K against {qf / m.h_f:.4f} K (Nu {NU_ONE_SIDE}, D_h = 2H)")
f = pb.fluid
slope = (T["Td"][j, i + 10] - T["Td"][j, i - 10]) / (20 * h)
expected = qf / (f.density * f.cp * H * ubar)
check("uniform heating: coolant temperature slope", abs(slope / expected - 1) < 0.01,
      f"{slope:.3f} K/m against {expected:.3f} K/m")
heat, carried = m.energy_balance(st)
check("energy balance", abs(carried - heat) <= 1e-9 * heat, f"heat in {heat:.6f} W, carried out {carried:.6f} W")


# 4. Adjoint gradients against central finite differences, with inertia and grey material.
pb, rho, frozen = small_problem(nx=20, ny=12)
m = Model(pb)
base = m.evaluate(rho)
re = pb.fluid.density * (pb.flow / ((pb.ny - 2) * pb.h * pb.H)) * 2 * pb.H / pb.fluid.viscosity
names = ["pressureDropPa", "avgSurfaceC", "pnormSurfaceC"]
grads = m.gradients(base, names)
rng = np.random.default_rng(7)
for trial in range(2):
    dirn = rng.standard_normal(rho.shape)
    dirn[frozen] = 0
    eps = 1e-4
    plus = Model(pb).evaluate(rho + eps * dirn, x0=base["flow"]["x"])
    minus = Model(pb).evaluate(rho - eps * dirn, x0=base["flow"]["x"])
    for n in names:
        fd = (plus["values"][n] - minus["values"][n]) / (2 * eps)
        ad = float((grads[n] * dirn).sum())
        rel = abs(ad - fd) / max(abs(fd), 1e-30)
        check(f"adjoint gradient {n} (direction {trial + 1})", rel < 1e-5, f"adjoint {ad:.8g}, finite difference {fd:.8g}, relative {rel:.1e}")
# 5. The block-preconditioned and direct solvers agree on states and adjoint gradients.
pb_d, _, _ = small_problem(nx=20, ny=12)
pb_d.linear_solver = "direct"
md = Model(pb_d)
sd = md.evaluate(rho)
gd = md.gradients(sd, names)
dv = max(abs(sd["values"][n] - base["values"][n]) / max(abs(sd["values"][n]), 1e-30) for n in names)
dg = max(np.abs(gd[n] - grads[n]).max() / np.abs(gd[n]).max() for n in names)
check("block solver = direct solver", dv < 1e-9 and dg < 1e-7, f"values {dv:.1e}, gradients {dg:.1e} (relative)")
print(f"(gradient case: random grey design with soft stock (20 x channel friction), Re_Dh {re:.0f}, flow through rho<0.5 cells {m.leakage(base):.1%}, "
      f"newton {base['flow']['newton']} iterations)")
print("All reduced-model checks passed.")
