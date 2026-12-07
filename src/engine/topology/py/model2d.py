"""Reduced two-layer cold-plate model with a discrete adjoint (docs/topology-optimisation.md §4).

Plan-view grid of square cells. Design layer (coolant or ribs, height H) over a base plate
(thickness Hb). The physical density rho in [0, 1] per cell is 1 for milled coolant and 0 for
stock. Phase 0: forward solve and gradients of the goal functions with respect to rho; the
filter, projection and optimiser come in phase 1.

Discretisation: finite volumes on a staggered (MAC) grid: u on x-faces, v on y-faces, p, Td, Tb
at cell centres. Residual Jacobians come from complex-step differentiation with a 3x3 colouring
of the grid. Every residual depends only on unknowns within one cell index of its own position,
so nine colours per unknown type recover the exact sparse Jacobian. The residual code must
therefore stay complex-analytic: no abs, maximum or data-dependent branches on states.

Units: SI throughout. Temperatures in °C.
"""
from dataclasses import dataclass, field
import time

import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import splu

from linsolve import BlockFlow, Direct, SymmetricThermal

NU_ONE_SIDE = 5.385  # laminar, fully developed, parallel plates, one wall at uniform flux, other adiabatic
STEP = 1e-30         # complex step


@dataclass
class Fluid:
    density: float = 997.0
    viscosity: float = 8.9e-4
    cp: float = 4180.0
    conductivity: float = 0.6


@dataclass
class Problem:
    nx: int
    ny: int
    h: float                    # cell size, m
    H: float                    # design-layer (channel) height, m
    Hb: float                   # base thickness, m
    k_rib: float                # conductivity of the stock in the design layer, W/(m K)
    k_base: float               # base conductivity, W/(m K)
    cavity: np.ndarray          # bool [ny, nx]: the design layer may hold coolant here
    inlet: np.ndarray           # bool [ny, nx]: inlet port disc (must be cavity)
    outlet: np.ndarray          # bool [ny, nx]: outlet port disc (must be cavity)
    flow: float                 # volumetric flow, m^3/s
    t_in: float                 # inlet temperature, °C
    q_heat: np.ndarray          # float [ny, nx]: heat flux into the base bottom, W/m^2
    fluid: Fluid = field(default_factory=Fluid)
    alpha_ratio: float = 1000.0  # Brinkman resistance of stock / depth friction of an open channel
    q_alpha: float = 10.0       # RAMP parameter of the Brinkman interpolation (larger: grey acts as coolant)
    q_k: float = 10.0           # RAMP parameter of the layer conductivity (larger: grey conducts like coolant)
    q_h: float = 10.0           # RAMP parameter of the base-layer coupling (larger: grey couples like coolant)
    c_f: float = 1.0            # calibration: depth friction multiplier
    c_h: float = 1.0            # calibration: floor heat transfer multiplier
    eps_velocity: float = 1e-4  # smooth upwind switch width, m/s
    inertia: float = 1.0        # 0: Stokes-Brinkman (linear flow), 1: full advection
    eddy_viscosity: float = 0.0  # added kinematic viscosity, m^2/s (regularising closure)
    linear_solver: str = "block"  # "block": block-preconditioned GMRES + symmetric LU (linsolve.py); "direct": SuperLU

    def __post_init__(self):
        for name in ("cavity", "inlet", "outlet"):
            a = np.asarray(getattr(self, name), dtype=bool)
            if a.shape != (self.ny, self.nx):
                raise ValueError(f"{name} must have shape (ny, nx)")
            setattr(self, name, a)
        self.q_heat = np.asarray(self.q_heat, dtype=float)
        if self.q_heat.shape != (self.ny, self.nx):
            raise ValueError("q_heat must have shape (ny, nx)")
        if not (self.inlet <= self.cavity).all() or not (self.outlet <= self.cavity).all():
            raise ValueError("ports must lie in the cavity")
        if not self.inlet.any() or not self.outlet.any() or (self.inlet & self.outlet).any():
            raise ValueError("one inlet and one outlet disc, not overlapping")
        if self.flow <= 0 or self.h <= 0 or self.H <= 0 or self.Hb <= 0:
            raise ValueError("flow and sizes must be positive")


def _up(F, a, b, eps):
    """Smooth upwind value of a face between a (upstream for F > 0) and b."""
    return 0.5 * (a + b) + 0.5 * F / np.sqrt(F * F + eps * eps) * (a - b)


def _harmonic(a, b):
    return 2 * a * b / (a + b)


class Model:
    def __init__(self, problem: Problem):
        self.pb = pb = problem
        ny, nx = pb.ny, pb.nx
        cav = pb.cavity
        # Unknown u faces (between two cavity cells) and v faces.
        self.mu = np.zeros((ny, nx + 1), bool)
        self.mu[:, 1:nx] = cav[:, :-1] & cav[:, 1:]
        self.mv = np.zeros((ny + 1, nx), bool)
        self.mv[1:ny, :] = cav[:-1, :] & cav[1:, :]
        self.mp = cav.copy()
        self.mc = np.ones((ny, nx), bool)  # all cells carry Td, Tb (the base covers the grid)
        self.flow_types = [("u", self.mu), ("v", self.mv), ("p", self.mp)]
        self.thermal_types = [("Td", self.mc), ("Tb", self.mc)]
        self.flow_layout = self._layout(self.flow_types)
        self.thermal_layout = self._layout(self.thermal_types)
        f = pb.fluid
        area = pb.h * pb.h
        self.s_in = np.where(pb.inlet, pb.flow / (pb.inlet.sum() * area * pb.H), 0.0)
        self.s_out = np.where(pb.outlet, pb.flow / (pb.outlet.sum() * area * pb.H), 0.0)
        # Pressure reference: the first outlet cell's continuity row is replaced by p = 0.
        jr, ir = np.argwhere(pb.outlet)[0]
        self.p_ref = int(self.flow_layout["index"]["p"][jr, ir])
        self.friction = pb.c_f * 12 * f.viscosity / pb.H ** 2
        self.alpha_max = pb.alpha_ratio * 12 * f.viscosity / pb.H ** 2
        self.h_s = 1 / (pb.Hb / (2 * pb.k_base) + pb.H / (2 * pb.k_rib))
        self.h_f = 1 / (pb.Hb / (2 * pb.k_base) + 1 / (pb.c_h * NU_ONE_SIDE * f.conductivity / (2 * pb.H)))
        self.heated = pb.q_heat > 0
        self.timing = {}

    # ------------------------------------------------------------------ layout and colouring

    @staticmethod
    def _layout(types):
        index, offset = {}, 0
        for name, mask in types:
            idx = np.full(mask.shape, -1, dtype=np.int64)
            n = int(mask.sum())
            idx[mask] = np.arange(offset, offset + n)
            index[name] = idx
            offset += n
        return {"index": index, "size": offset, "types": types}

    def _unpack(self, x, layout):
        out = {}
        for name, mask in layout["types"]:
            a = np.zeros(mask.shape, dtype=x.dtype)
            a[mask] = x[layout["index"][name][mask]]
            out[name] = a
        return out

    def _pack(self, fields, layout, dtype=float):
        x = np.zeros(layout["size"], dtype=dtype)
        for name, mask in layout["types"]:
            x[layout["index"][name][mask]] = fields[name][mask]
        return x

    @staticmethod
    def _rows(layout):
        """(row index, i, j) of every unknown, in grid-index coordinates of its own type."""
        rows = []
        for name, mask in layout["types"]:
            j, i = np.nonzero(mask)
            rows.append((layout["index"][name][j, i], i, j))
        return (np.concatenate([r[0] for r in rows]), np.concatenate([r[1] for r in rows]),
                np.concatenate([r[2] for r in rows]))

    def _colored_jacobian(self, residual, base_x, col_types, row_layout, col_layout, perturb):
        """Sparse d(residual)/d(columns) by complex step, nine colours per column type.

        residual(z) evaluates the residual (complex) at the state built by perturb(z): z is the
        complex column vector. Columns of one colour are three cells apart in both directions, so
        each row sees at most one of them.
        """
        rr, ri, rj = self._rows(row_layout)
        rows, cols, vals = [], [], []
        ncol = col_layout["size"]
        for name, mask in col_types:
            idx = col_layout["index"][name]
            cj, ci = np.nonzero(mask)
            for a in range(3):
                for b in range(3):
                    group = (ci % 3 == a) & (cj % 3 == b)
                    if not group.any():
                        continue
                    dz = np.zeros(ncol, dtype=complex)
                    dz[idx[cj[group], ci[group]]] = 1j * STEP
                    g = residual(perturb(base_x + dz)).imag / STEP
                    # The column of this colour within each row's 3x3 box.
                    di = ((a - ri + 1) % 3) - 1
                    dj = ((b - rj + 1) % 3) - 1
                    ti, tj = ri + di, rj + dj
                    ok = (ti >= 0) & (tj >= 0) & (ti < idx.shape[1]) & (tj < idx.shape[0])
                    col = np.full(rr.shape, -1, dtype=np.int64)
                    col[ok] = idx[tj[ok], ti[ok]]
                    keep = (col >= 0) & (g[rr] != 0)
                    rows.append(rr[keep]); cols.append(col[keep]); vals.append(g[rr][keep])
        n = row_layout["size"]
        return sp.csc_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(n, ncol))

    # ------------------------------------------------------------------ material interpolation

    def _alpha(self, rho):
        pb = self.pb
        # Read q_alpha live: the optimiser continues it with beta.
        a = self.alpha_max * (1 - rho) / (1 + pb.q_alpha * rho)
        return np.where(pb.cavity, a, self.alpha_max)

    def _k_layer(self, rho):
        pb = self.pb
        w = rho * (1 + pb.q_k) / (1 + pb.q_k * rho)
        k = pb.k_rib + (self.pb.fluid.conductivity - pb.k_rib) * w
        return np.where(pb.cavity, k, pb.k_rib)

    def _h_int(self, rho):
        q = self.pb.q_h
        w = rho * (1 + q) / (1 + q * rho)
        r = (1 - w) / self.h_s + w / self.h_f
        return np.where(self.pb.cavity, 1 / r, self.h_s)

    # ------------------------------------------------------------------ residuals

    def flow_residual(self, U, V, P, rho, theta=1.0):
        """Momentum (per volume, Pa/m) on unknown faces, continuity (1/s) on cavity cells."""
        pb, f = self.pb, self.pb.fluid
        h, eps = pb.h, pb.eps_velocity
        mu = f.viscosity + f.density * pb.eddy_viscosity
        conv = theta * pb.inertia * f.density * 6 / 5
        alpha = self._alpha(rho)
        ny, nx = pb.ny, pb.nx

        # ---- u faces: pad so neighbours outside the grid read as walls.
        Up = np.pad(U, ((1, 1), (1, 1)))
        Mup = np.pad(self.mu, ((1, 1), (1, 1)))
        Vp = np.pad(V, ((0, 0), (1, 1)))      # V[j, i] -> Vp[j, i+1]
        u = U
        uE, uW = Up[1:-1, 2:], Up[1:-1, :-2]
        uN = np.where(Mup[2:, 1:-1], Up[2:, 1:-1], -u)   # no-slip ghost across a wall
        uS = np.where(Mup[:-2, 1:-1], Up[:-2, 1:-1], -u)
        uNc = np.where(Mup[2:, 1:-1], Up[2:, 1:-1], 0)   # convected value at a wall
        uSc = np.where(Mup[:-2, 1:-1], Up[:-2, 1:-1], 0)
        lap = (uE + uW + uN + uS - 4 * u) / h ** 2
        Fe = 0.5 * (u + uE); Fw = 0.5 * (uW + u)
        # v at the corners of the u control volume: faces (j+1, i-1), (j+1, i) and (j, i-1), (j, i)
        Fn = 0.5 * (Vp[1:, 0:nx + 1] + Vp[1:, 1:nx + 2])
        Fs = 0.5 * (Vp[:-1, 0:nx + 1] + Vp[:-1, 1:nx + 2])
        C = (Fe * _up(Fe, u, uE, eps) - Fw * _up(Fw, uW, u, eps)
             + Fn * _up(Fn, u, uNc, eps) - Fs * _up(Fs, uSc, u, eps)) / h
        Pp = np.pad(P, ((0, 0), (1, 1)))
        dpdx = (Pp[:, 1:] - Pp[:, :-1]) / h
        alpha_p = np.pad(alpha, ((0, 0), (1, 1)), constant_values=self.alpha_max)
        a_u = 0.5 * (alpha_p[:, 1:] + alpha_p[:, :-1])
        Ru = conv * C + dpdx - mu * lap + (self.friction + a_u) * u

        # ---- v faces
        Vq = np.pad(V, ((1, 1), (1, 1)))
        Mvq = np.pad(self.mv, ((1, 1), (1, 1)))
        Uq = np.pad(U, ((1, 1), (0, 0)))      # U[j, i] -> Uq[j+1, i]
        v = V
        vN, vS = Vq[2:, 1:-1], Vq[:-2, 1:-1]
        vE = np.where(Mvq[1:-1, 2:], Vq[1:-1, 2:], -v)
        vW = np.where(Mvq[1:-1, :-2], Vq[1:-1, :-2], -v)
        vEc = np.where(Mvq[1:-1, 2:], Vq[1:-1, 2:], 0)
        vWc = np.where(Mvq[1:-1, :-2], Vq[1:-1, :-2], 0)
        lapv = (vN + vS + vE + vW - 4 * v) / h ** 2
        Gn = 0.5 * (v + vN); Gs = 0.5 * (vS + v)
        # u at the corners of the v control volume: faces (j, i+1), (j-1, i+1) and (j, i), (j-1, i)
        Ge = 0.5 * (Uq[1:, 1:] + Uq[:-1, 1:])
        Gw = 0.5 * (Uq[1:, :-1] + Uq[:-1, :-1])
        Cv = (Gn * _up(Gn, v, vN, eps) - Gs * _up(Gs, vS, v, eps)
              + Ge * _up(Ge, v, vEc, eps) - Gw * _up(Gw, vWc, v, eps)) / h
        Pq = np.pad(P, ((1, 1), (0, 0)))
        dpdy = (Pq[1:, :] - Pq[:-1, :]) / h
        alpha_q = np.pad(alpha, ((1, 1), (0, 0)), constant_values=self.alpha_max)
        a_v = 0.5 * (alpha_q[1:, :] + alpha_q[:-1, :])
        Rv = conv * Cv + dpdy - mu * lapv + (self.friction + a_v) * v

        # ---- continuity
        Rp = (U[:, 1:] - U[:, :-1] + V[1:, :] - V[:-1, :]) / h - (self.s_in - self.s_out)
        return Ru, Rv, Rp

    def _flow_vector(self, x, rho, theta):
        F = self._unpack(x, self.flow_layout)
        Ru, Rv, Rp = self.flow_residual(F["u"], F["v"], F["p"], rho, theta)
        r = self._pack({"u": Ru, "v": Rv, "p": Rp}, self.flow_layout, dtype=Ru.dtype)
        r[self.p_ref] = x[self.p_ref]
        return r

    def thermal_residual(self, Td, Tb, U, V, rho):
        """Per unit plan area, W/m^2: design layer (Td) and base (Tb)."""
        pb, f = self.pb, self.pb.fluid
        h, eps = pb.h, pb.eps_velocity
        rc = f.density * f.cp * pb.H
        k = self._k_layer(rho)
        hint = self._h_int(rho)
        Tdp = np.pad(Td, 1, mode="edge")      # adiabatic outer edges: zero gradient
        kp = np.pad(k, 1, mode="edge")
        cond = np.zeros_like(Td)
        for (sj, si) in ((0, 1), (2, 1), (1, 0), (1, 2)):
            nb = Tdp[sj:sj + pb.ny, si:si + pb.nx]
            kn = kp[sj:sj + pb.ny, si:si + pb.nx]
            cond = cond + pb.H * _harmonic(k, kn) * (nb - Td) / h ** 2
        # Advection, conservative: outflow through each face minus inflow.
        Tx = np.pad(Td, ((0, 0), (1, 1)), mode="edge")
        Tf_x = _up(U, Tx[:, :-1], Tx[:, 1:], eps)          # face (j, i): between cells i-1 and i
        Ty = np.pad(Td, ((1, 1), (0, 0)), mode="edge")
        Tf_y = _up(V, Ty[:-1, :], Ty[1:, :], eps)
        adv = rc * ((U[:, 1:] * Tf_x[:, 1:] - U[:, :-1] * Tf_x[:, :-1])
                    + (V[1:, :] * Tf_y[1:, :] - V[:-1, :] * Tf_y[:-1, :])) / h
        ports = rc * (self.s_out * Td - self.s_in * pb.t_in)
        Rd = adv + ports - cond - hint * (Tb - Td)
        Tbp = np.pad(Tb, 1, mode="edge")
        condb = np.zeros_like(Tb)
        for (sj, si) in ((0, 1), (2, 1), (1, 0), (1, 2)):
            condb = condb + pb.Hb * pb.k_base * (Tbp[sj:sj + pb.ny, si:si + pb.nx] - Tb) / h ** 2
        Rb = -condb + hint * (Tb - Td) - pb.q_heat
        return Rd, Rb

    def _thermal_vector(self, y, U, V, rho):
        T = self._unpack(y, self.thermal_layout)
        Rd, Rb = self.thermal_residual(T["Td"], T["Tb"], U, V, rho)
        return self._pack({"Td": Rd, "Tb": Rb}, self.thermal_layout, dtype=Rd.dtype)

    # ------------------------------------------------------------------ Jacobians

    def flow_jacobian(self, x, rho, theta=1.0):
        res = lambda z: self._flow_vector(z, rho, theta)
        return self._colored_jacobian(res, x.astype(complex), self.flow_types, self.flow_layout,
                                      self.flow_layout, lambda z: z)

    def _rho_layout(self):
        return self._layout([("rho", self.mc)])

    def flow_rho_jacobian(self, x, rho):
        lay = self._rho_layout()
        r0 = self._pack({"rho": rho}, lay, dtype=complex)
        res = lambda z: self._flow_vector(x.astype(complex), self._unpack(z, lay)["rho"], 1.0)
        return self._colored_jacobian(res, r0, lay["types"], self.flow_layout, lay, lambda z: z)

    def thermal_jacobian(self, U, V, rho):
        res = lambda z: self._thermal_vector(z, U, V, rho)
        y0 = np.zeros(self.thermal_layout["size"], dtype=complex)
        return self._colored_jacobian(res, y0, self.thermal_types, self.thermal_layout,
                                      self.thermal_layout, lambda z: z)

    def thermal_flow_jacobian(self, y, x, rho):
        """d(thermal residual)/d(u, v unknowns): advection depends on the face velocities."""
        lay = self._layout(self.flow_types[:2])
        def res(z):
            F = self._unpack(z, lay)
            return self._thermal_vector(y.astype(complex), F["u"], F["v"], rho)
        F0 = self._unpack(x, self.flow_layout)
        z0 = self._pack({"u": F0["u"], "v": F0["v"]}, lay, dtype=complex)
        J = self._colored_jacobian(res, z0, lay["types"], self.thermal_layout, lay, lambda z: z)
        # Columns in the (u, v) layout coincide with the first columns of the flow layout.
        return sp.hstack([J, sp.csc_matrix((J.shape[0], self.flow_layout["size"] - lay["size"]))]).tocsc()

    def thermal_rho_jacobian(self, y, U, V, rho):
        lay = self._rho_layout()
        res = lambda z: self._thermal_vector(y.astype(complex), U, V, self._unpack(z, lay)["rho"])
        r0 = self._pack({"rho": rho}, lay, dtype=complex)
        return self._colored_jacobian(res, r0, lay["types"], self.thermal_layout, lay, lambda z: z)

    # ------------------------------------------------------------------ solves

    def _flow_solver(self, J):
        if self.pb.linear_solver == "block":
            return BlockFlow(J, int(self.mu.sum() + self.mv.sum()))
        return Direct(J)

    def _converged(self, step, x, tol, norm=None, scale=None):
        """Small relative step, or a residual at round-off (1e-12 of its start) with steps below 1e-7."""
        rel = np.max(np.abs(step)) / max(np.max(np.abs(x)), 1e-30)
        if rel <= tol:
            return True
        return norm is not None and scale and norm <= 1e-12 * scale and rel <= 1e-7

    def _newton(self, x, rho, tol, max_iter, scale=None):
        """Damped Newton; gives up (returns None) when the line search stalls above round-off."""
        for it in range(max_iter):
            r = self._flow_vector(x, rho, 1.0)
            norm = np.linalg.norm(r)
            scale = max(scale or 0.0, norm)
            dx = -self._flow_solver(self.flow_jacobian(x, rho)).solve(r)
            self._factorisations += 1
            if self._converged(dx, x, tol, norm, scale):
                return x + dx, it + 1
            step = 1.0
            while step >= 1 / 64:
                xn = x + step * dx
                if norm == 0 or np.linalg.norm(self._flow_vector(xn, rho, 1.0)) < (1 - 1e-4 * step) * norm:
                    break
                step *= 0.5
            else:
                return None, it + 1
            x = xn
            if self._converged(step * dx, x, tol):
                return x, it + 1
        return None, max_iter

    def _pseudo_transient(self, x, rho, tol, max_iter):
        """Pseudo-transient continuation with switched evolution relaxation: (M/dt + J) dx = -R.

        Robust for inertia-dominated starts (strong port jets); as the residual falls, dt grows
        without bound and the steps become Newton steps.
        """
        lay = self.flow_layout
        mass = np.zeros(lay["size"])
        for name in ("u", "v"):
            mass[lay["index"][name][lay["types"][0 if name == "u" else 1][1]]] = self.pb.fluid.density
        F = self._unpack(x, lay)
        u_ref = max(np.abs(F["u"]).max(), np.abs(F["v"]).max(), 1e-6)
        dt = 0.5 * self.pb.h / u_ref
        norm_prev, scale = None, 0.0
        for it in range(max_iter):
            r = self._flow_vector(x, rho, 1.0)
            norm = np.linalg.norm(r)
            scale = max(scale, norm)
            if norm_prev is not None:
                dt = min(dt * norm_prev / max(norm, 1e-300), 1e15)
            norm_prev = norm
            J = self.flow_jacobian(x, rho) + sp.diags(mass / dt)
            dx = -self._flow_solver(J).solve(r)
            self._factorisations += 1
            x = x + dx
            if dt > 1e8 and self._converged(dx, x, tol, norm, scale):
                return x, it + 1
        return None, max_iter

    def solve_flow(self, rho, x0=None, tol=1e-10, max_newton=12, max_pseudo=200):
        """Steady Navier-Stokes: Newton from x0 (or the Stokes solution), else pseudo-transient."""
        t0 = time.perf_counter()
        self._factorisations = 0
        if self.pb.inertia == 0:
            # Stokes-Brinkman: linear, one factorisation, reused by the adjoint.
            z = np.zeros(self.flow_layout["size"])
            lu = self._flow_solver(self.flow_jacobian(z, rho))
            x = -lu.solve(self._flow_vector(z, rho, 1.0))
            self.timing["flow"] = time.perf_counter() - t0
            return {"x": x, "lu": lu, "newton": 1, "method": "linear (no inertia)", "factorisations": 1}
        stokes = None
        if x0 is None:
            z = np.zeros(self.flow_layout["size"])
            stokes = z - self._flow_solver(self.flow_jacobian(z, rho, theta=0.0)).solve(self._flow_vector(z, rho, 0.0))
            self._factorisations += 1
        start = x0.copy() if x0 is not None else stokes
        x, its = self._newton(start, rho, tol, max_newton)
        method = "newton"
        if x is None:
            x, more = self._pseudo_transient(start, rho, tol, max_pseudo)
            its += more
            method = "pseudo-transient"
        if x is None and x0 is not None:
            z = np.zeros(self.flow_layout["size"])
            stokes = z - self._flow_solver(self.flow_jacobian(z, rho, theta=0.0)).solve(self._flow_vector(z, rho, 0.0))
            x, more = self._pseudo_transient(stokes, rho, tol, max_pseudo)
            its += more
            method = "pseudo-transient from Stokes"
        if x is None:
            raise RuntimeError("The reduced flow model did not converge")
        # Factorisation at the converged state, reused by the adjoint.
        lu = self._flow_solver(self.flow_jacobian(x, rho))
        self._factorisations += 1
        self.timing["flow"] = time.perf_counter() - t0
        return {"x": x, "lu": lu, "newton": its, "method": method, "factorisations": self._factorisations}

    def solve_thermal(self, rho, flow):
        t0 = time.perf_counter()
        F = self._unpack(flow["x"], self.flow_layout)
        J = self.thermal_jacobian(F["u"], F["v"], rho)
        y0 = np.zeros(self.thermal_layout["size"])
        lu = SymmetricThermal(J) if self.pb.linear_solver == "block" else Direct(J)
        y = -lu.solve(self._thermal_vector(y0, F["u"], F["v"], rho).real)
        self.timing["thermal"] = time.perf_counter() - t0
        return {"y": y, "lu": lu}

    def evaluate(self, rho, x0=None):
        rho = np.asarray(rho, dtype=float)
        flow = self.solve_flow(rho, x0)
        thermal = self.solve_thermal(rho, flow)
        state = {"rho": rho, "flow": flow, "thermal": thermal}
        state["values"] = self.functions(state)
        return state

    # ------------------------------------------------------------------ goal functions

    def surface_temperature(self, Tb):
        """Base bottom face: mid-plane plus the conduction rise across half the base."""
        return Tb + self.pb.q_heat * self.pb.Hb / (2 * self.pb.k_base)

    def functions(self, state, p_norm=8):
        pb = self.pb
        F = self._unpack(state["flow"]["x"], self.flow_layout)
        T = self._unpack(state["thermal"]["y"], self.thermal_layout)
        out = {
            "pressureDropPa": float(F["p"][pb.inlet].mean() - F["p"][pb.outlet].mean()),
            "coolantOutC": float((self.s_out * T["Td"]).sum() / self.s_out.sum()),
            "heatW": float(pb.q_heat.sum() * pb.h ** 2),
        }
        if self.heated.any():
            Ts = self.surface_temperature(T["Tb"])[self.heated]
            rise = Ts - pb.t_in
            out.update({
                "avgSurfaceC": float(Ts.mean()),
                "maxSurfaceC": float(Ts.max()),
                "pnormSurfaceC": float(np.mean(rise ** p_norm) ** (1 / p_norm) + pb.t_in),
            })
        return out

    def _function_partials(self, name, state, p_norm=8):
        """(df/dx flow, df/dy thermal) as dense vectors."""
        pb = self.pb
        gx = np.zeros(self.flow_layout["size"]); gy = np.zeros(self.thermal_layout["size"])
        ip = self.flow_layout["index"]["p"]
        if name == "pressureDropPa":
            gx[ip[pb.inlet]] += 1 / pb.inlet.sum()
            gx[ip[pb.outlet]] -= 1 / pb.outlet.sum()
            return gx, gy
        T = self._unpack(state["thermal"]["y"], self.thermal_layout)
        ib = self.thermal_layout["index"]["Tb"][self.heated]
        n = self.heated.sum()
        if name == "avgSurfaceC":
            gy[ib] = 1 / n
        elif name == "pnormSurfaceC":
            rise = self.surface_temperature(T["Tb"])[self.heated] - pb.t_in
            m = np.mean(rise ** p_norm)
            gy[ib] = m ** (1 / p_norm - 1) * rise ** (p_norm - 1) / n
        else:
            raise ValueError(f"no gradient for {name}")
        return gx, gy

    def gradients(self, state, names, p_norm=8):
        """df/drho for each function by the discrete adjoint; arrays of shape (ny, nx)."""
        t0 = time.perf_counter()
        rho = state["rho"]
        x, y = state["flow"]["x"], state["thermal"]["y"]
        F = self._unpack(x, self.flow_layout)
        Jf_rho = self.flow_rho_jacobian(x, rho)
        Jt_rho = self.thermal_rho_jacobian(y, F["u"], F["v"], rho)
        Jt_x = self.thermal_flow_jacobian(y, x, rho)
        out = {}
        for name in names:
            gx, gy = self._function_partials(name, state, p_norm)
            lam_t = state["thermal"]["lu"].solve(-gy, trans="T") if gy.any() else np.zeros_like(gy)
            rhs = -gx - Jt_x.T @ lam_t
            lam_f = state["flow"]["lu"].solve(rhs, trans="T")
            g = Jf_rho.T @ lam_f + Jt_rho.T @ lam_t
            out[name] = g.reshape(self.pb.ny, self.pb.nx)
        self.timing["adjoint"] = time.perf_counter() - t0
        return out

    # ------------------------------------------------------------------ checks

    def energy_balance(self, state):
        """Heat in through the base bottom against enthalpy carried out of the ports (W)."""
        pb, f = self.pb, self.pb.fluid
        T = self._unpack(state["thermal"]["y"], self.thermal_layout)
        area = pb.h ** 2
        carried = f.density * f.cp * pb.H * area * float((self.s_out * T["Td"]).sum() - (self.s_in * pb.t_in).sum())
        heat = float(pb.q_heat.sum() * area)
        return heat, carried

    def leakage(self, state, threshold=0.5):
        """Share of the flow crossing faces of cells below the density threshold."""
        F = self._unpack(state["flow"]["x"], self.flow_layout)
        rho = state["rho"]
        solid = np.where(self.pb.cavity, rho < threshold, True)
        sx = np.pad(solid, ((0, 0), (1, 1)), constant_values=True)
        sy = np.pad(solid, ((1, 1), (0, 0)), constant_values=True)
        through = (np.abs(F["u"]) * (sx[:, 1:] | sx[:, :-1])).sum() + (np.abs(F["v"]) * (sy[1:, :] | sy[:-1, :])).sum()
        total = np.abs(F["u"]).sum() + np.abs(F["v"]).sum()
        return float(through / total) if total else 0.0
