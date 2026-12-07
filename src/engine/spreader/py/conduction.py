"""Steady 3D conduction in a graded heat spreader, with a discrete adjoint (docs/graded-spreader.md §4).

Cell-centred finite volumes on a tensor-product grid (cell edges xe, ye, ze; z = 0 is the cooled
bottom, z = t the top that carries the heat sources). Each cell has its own isotropic
conductivity k. Between two cells the conductance is the series of the two half cells,

    G = A / (d_a / k_a + d_b / k_b),     d = half the cell width along the face normal,

and a boundary face with film coefficient h and ambient T_inf has G_b = A / (d / k + 1 / h);
h = inf is a fixed temperature on that face. The system K(k) T = q + sum G_b T_inf is symmetric
positive definite as soon as one face exchanges heat, so one factorisation serves the forward
solve and every adjoint solve of a design iteration.

For any goal J(T) the adjoint K lam = dJ/dT gives

    dJ/dk_c = - sum over faces of c: dG/dk_c * (lam_a - lam_b) (T_a - T_b)   (internal)
              - dG_b/dk_c * lam_c (T_c - T_inf)                               (boundary)

with dG/dk_c = G^2 d_c / (A k_c^2). Units: SI, temperatures in °C.
"""
from dataclasses import dataclass

import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import LinearOperator, cg, splu

SYMMETRIC = {"permc_spec": "MMD_AT_PLUS_A", "diag_pivot_thresh": 0.0, "options": {"SymmetricMode": True}}


def factorise(K):
    """LU with a symmetric ordering and diagonal pivots (K is SPD); COLAMD with pivoting as fallback."""
    try:
        lu = splu(K.tocsc(), **SYMMETRIC)
        d = lu.U.diagonal()
        if np.isfinite(d).all() and (d != 0).all():
            return lu
    except RuntimeError:
        pass
    return splu(K.tocsc())


class ColumnPreconditioner:
    """Two-level preconditioner for thin plates (symmetric, for CG).

    Smoother: block Jacobi with an exact (Thomas) solve along every z column. Coarse space: one
    unknown per column (aggregation P), coarse matrix P^T K P, a 2D problem factorised directly.
    Applied multiplicatively and symmetrically: smooth, coarse correction, smooth.
    """

    def __init__(self, K, grid):
        nz, ny, nx = grid.shape
        self.nz, self.m = nz, nx * ny
        K = K.tocsr()
        d = K.diagonal().reshape(nz, self.m)
        if nz > 1:
            off = np.asarray(K[np.arange(self.m, nz * self.m), np.arange(0, (nz - 1) * self.m)]).ravel().reshape(nz - 1, self.m)
        else:
            off = np.zeros((0, self.m))
        # Thomas factorisation of each column: c' and the pivots.
        self.d, self.off = d, off
        piv = np.empty_like(d)
        piv[0] = d[0]
        for k in range(1, nz):
            piv[k] = d[k] - off[k - 1] ** 2 / piv[k - 1]
        self.piv = piv
        cols = np.tile(np.arange(self.m), nz)
        self.P = sp.csr_matrix((np.ones(nz * self.m), (np.arange(nz * self.m), cols)), shape=(nz * self.m, self.m))
        self.K = K
        self.coarse = factorise((self.P.T @ K @ self.P).tocsc())

    def lines(self, r):
        r = r.reshape(self.nz, self.m)
        y = np.empty_like(r)
        y[0] = r[0]
        for k in range(1, self.nz):
            y[k] = r[k] - self.off[k - 1] / self.piv[k - 1] * y[k - 1]
        x = np.empty_like(r)
        x[-1] = y[-1] / self.piv[-1]
        for k in range(self.nz - 2, -1, -1):
            x[k] = (y[k] - self.off[k] * x[k + 1]) / self.piv[k]
        return x.ravel()

    def __call__(self, r):
        x = self.lines(r)
        res = r - self.K @ x
        x = x + self.P @ self.coarse.solve(self.P.T @ res)
        res = r - self.K @ x
        return x + self.lines(res)


class Grid:
    """Tensor-product grid. Cell (k, j, i) along (z, y, x) has flat index (k * ny + j) * nx + i."""

    def __init__(self, xe, ye, ze):
        self.xe, self.ye, self.ze = (np.asarray(a, float) for a in (xe, ye, ze))
        for name, e in (("x", self.xe), ("y", self.ye), ("z", self.ze)):
            if e.ndim != 1 or e.size < 2 or not (np.diff(e) > 0).all():
                raise ValueError(f"{name} edges must be increasing")
        self.dx, self.dy, self.dz = np.diff(self.xe), np.diff(self.ye), np.diff(self.ze)
        self.xc = 0.5 * (self.xe[1:] + self.xe[:-1])
        self.yc = 0.5 * (self.ye[1:] + self.ye[:-1])
        self.zc = 0.5 * (self.ze[1:] + self.ze[:-1])
        self.nx, self.ny, self.nz = self.dx.size, self.dy.size, self.dz.size
        self.shape = (self.nz, self.ny, self.nx)
        self.n = self.nx * self.ny * self.nz
        self.vol = (self.dz[:, None, None] * self.dy[None, :, None] * self.dx[None, None, :]).ravel()
        self.idx = np.arange(self.n).reshape(self.shape)
        self.area_xy = (self.dy[:, None] * self.dx[None, :])  # plan area of a column, (ny, nx)

    def internal_faces(self):
        """(a, b, area, da, db) of all internal faces, a < b, as flat arrays."""
        out = []
        dz, dy, dx = self.dz[:, None, None], self.dy[None, :, None], self.dx[None, None, :]
        full = np.ones(self.shape)
        # x faces
        A = (dz * dy * full)[:, :, :-1]
        out.append((self.idx[:, :, :-1], self.idx[:, :, 1:], A, (0.5 * dx * full)[:, :, :-1], (0.5 * dx * full)[:, :, 1:]))
        A = (dz * dx * full)[:, :-1, :]
        out.append((self.idx[:, :-1, :], self.idx[:, 1:, :], A, (0.5 * dy * full)[:, :-1, :], (0.5 * dy * full)[:, 1:, :]))
        A = (dy * dx * full)[:-1, :, :]
        out.append((self.idx[:-1, :, :], self.idx[1:, :, :], A, (0.5 * dz * full)[:-1, :, :], (0.5 * dz * full)[1:, :, :]))
        return tuple(np.concatenate([o[i].ravel() for o in out]) for i in range(5))

    def face_cells(self, side):
        """Cells on one outer face and their face areas and half widths. side: xMin xMax yMin yMax bottom top."""
        nz, ny, nx = self.shape
        if side in ("bottom", "top"):
            k = 0 if side == "bottom" else nz - 1
            cells = self.idx[k].ravel()
            return cells, self.area_xy.ravel().copy(), np.full(cells.size, 0.5 * self.dz[k])
        if side in ("xMin", "xMax"):
            i = 0 if side == "xMin" else nx - 1
            cells = self.idx[:, :, i].ravel()
            return cells, (self.dz[:, None] * self.dy[None, :]).ravel(), np.full(cells.size, 0.5 * self.dx[i])
        if side in ("yMin", "yMax"):
            j = 0 if side == "yMin" else ny - 1
            cells = self.idx[:, j, :].ravel()
            return cells, (self.dz[:, None] * self.dx[None, :]).ravel(), np.full(cells.size, 0.5 * self.dy[j])
        raise ValueError(f"unknown side {side}")


def rect_overlap(edges, lo, hi):
    """Length of each cell [edges[i], edges[i+1]] inside [lo, hi]."""
    return np.clip(np.minimum(edges[1:], hi) - np.maximum(edges[:-1], lo), 0.0, None)


@dataclass
class Exchange:
    """Boundary faces with a film coefficient (h = inf: fixed temperature)."""
    cells: np.ndarray
    area: np.ndarray
    half: np.ndarray
    h: np.ndarray
    t_inf: np.ndarray


class Conduction:
    DIRECT_MAX = 20_000  # cells; above: CG with the two-level column preconditioner

    def __init__(self, grid: Grid, exchange: Exchange, q: np.ndarray, solver="auto", rtol=1e-10):
        """q: heat into each cell, W (flat, length grid.n). exchange: all heat-exchanging faces."""
        self.solver = ("direct" if grid.n <= self.DIRECT_MAX else "cg") if solver == "auto" else solver
        if self.solver not in ("direct", "cg"):
            raise ValueError("solver must be auto, direct or cg")
        self.rtol = rtol
        self.iterations = []
        self.grid = grid
        self.a, self.b, self.A, self.da, self.db = grid.internal_faces()
        self.ex = exchange
        if not np.any(exchange.h > 0):
            raise ValueError("at least one face must exchange heat (a cooled face), else the temperature is undetermined")
        self.q = np.asarray(q, float).ravel()
        if self.q.size != grid.n:
            raise ValueError("q must have one value per cell")
        with np.errstate(divide="ignore"):
            self.inv_h = np.where(np.isinf(exchange.h), 0.0, 1.0 / exchange.h)
        self.lu = None
        self.k = None

    def conductances(self, k):
        G = self.A / (self.da / k[self.a] + self.db / k[self.b])
        Gb = self.ex.area / (self.ex.half / k[self.ex.cells] + self.inv_h)
        Gb = np.where(self.ex.h > 0, Gb, 0.0)
        return G, Gb

    def assemble(self, k):
        n = self.grid.n
        G, Gb = self.conductances(k)
        diag = np.zeros(n)
        np.add.at(diag, self.a, G)
        np.add.at(diag, self.b, G)
        np.add.at(diag, self.ex.cells, Gb)
        K = sp.coo_matrix((np.concatenate([-G, -G, diag]), (np.concatenate([self.a, self.b, np.arange(n)]), np.concatenate([self.b, self.a, np.arange(n)]))), shape=(n, n)).tocsc()
        rhs = self.q.copy()
        np.add.at(rhs, self.ex.cells, Gb * self.ex.t_inf)
        return K, rhs

    def solve(self, k):
        k = np.asarray(k, float).ravel()
        if (k <= 0).any() or not np.isfinite(k).all():
            raise ValueError("conductivities must be positive and finite")
        K, rhs = self.assemble(k)
        self.k = k
        if self.solver == "direct":
            self.lu = factorise(K)
        else:
            self.K, self.prec = K, ColumnPreconditioner(K, self.grid)
        return self._solve(rhs)

    def _solve(self, b):
        if self.solver == "direct":
            return self.lu.solve(b)
        if not np.any(b):
            return np.zeros_like(b)
        count = [0]
        x, info = cg(self.K, b, M=LinearOperator(self.K.shape, matvec=self.prec), rtol=self.rtol, atol=0.0, maxiter=2000,
                     callback=lambda _: count.__setitem__(0, count[0] + 1))
        self.iterations.append(count[0])
        if info != 0 or not np.isfinite(x).all():
            # Rare: fall back to a direct solve rather than return an unconverged field.
            self.lu = factorise(self.K)
            return self.lu.solve(b)
        return x

    def adjoint(self, dJdT):
        """lam with K lam = dJ/dT (K is symmetric), with the matrix of the last solve."""
        return self._solve(np.asarray(dJdT, float))

    def gradient(self, T, lam):
        """dJ/dk for each cell, from the state T and the adjoint lam of the last solve."""
        k = self.k
        G, Gb = self.conductances(k)
        dT = T[self.a] - T[self.b]
        dl = lam[self.a] - lam[self.b]
        g = np.zeros(self.grid.n)
        np.add.at(g, self.a, -(G ** 2) * self.da / (self.A * k[self.a] ** 2) * dl * dT)
        np.add.at(g, self.b, -(G ** 2) * self.db / (self.A * k[self.b] ** 2) * dl * dT)
        c = self.ex.cells
        active = self.ex.h > 0
        dGb = np.where(active, Gb ** 2 * self.ex.half / (self.ex.area * k[c] ** 2), 0.0)
        np.add.at(g, c, -dGb * lam[c] * (T[c] - self.ex.t_inf))
        return g

    def heat_out(self, T):
        """Heat leaving through the exchange faces, W (energy balance check)."""
        _, Gb = self.conductances(self.k)
        return float(np.sum(Gb * (T[self.ex.cells] - self.ex.t_inf)))
