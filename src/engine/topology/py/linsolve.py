"""Linear solvers of the reduced model, each with solve(b, trans) like SuperLU (phase 2, §7.3).

- Flow (saddle point [[A, Bt], [Bc, C]] on velocity and pressure): GMRES preconditioned by the
  block upper-triangular P = [[A, Bt], [0, S]] with S = C - Bc diag(A)^-1 Bt. A (velocity only)
  and S (one unknown per cell) are factorised with a symmetric fill-reducing ordering. In the
  Stokes-Brinkman stage A is symmetric positive definite, so no pivoting is needed. On 0.25 mm
  grids this is ~5x faster than a direct LU of the whole system, because pivoting on the zero
  pressure diagonal ruins every symmetric ordering.
- Thermal: direct LU with a symmetric ordering and diagonal pivots (the matrix is structurally
  symmetric with a nonzero diagonal), ~3x faster than COLAMD; COLAMD with pivoting as fallback.

Every iterative solve falls back to a direct LU if GMRES does not converge.
"""
import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import LinearOperator, gmres, splu

SYMMETRIC = {"permc_spec": "MMD_AT_PLUS_A", "diag_pivot_thresh": 0.0, "options": {"SymmetricMode": True}}


def symmetric_lu(A):
    """LU with a symmetric ordering and diagonal pivots; COLAMD with pivoting if that fails."""
    try:
        lu = splu(A.tocsc(), **SYMMETRIC)
        if np.isfinite(lu.U.diagonal()).all() and (lu.U.diagonal() != 0).all():
            return lu
    except RuntimeError:
        pass
    return splu(A.tocsc())


class Direct:
    def __init__(self, J):
        self.lu = splu(J.tocsc())

    def solve(self, b, trans="N"):
        return self.lu.solve(b, trans=trans)


class BlockFlow:
    """GMRES with a block-triangular preconditioner for the flow Jacobian."""

    def __init__(self, J, n_velocity, rtol=1e-10):
        J = J.tocsr()
        self.J, self.nv, self.rtol = J, n_velocity, rtol
        v, p = slice(0, n_velocity), slice(n_velocity, J.shape[0])
        A = J[v, v].tocsc(); self.Bt = J[v, p].tocsc(); Bc = J[p, v].tocsc(); C = J[p, p].tocsc()
        self.luA = symmetric_lu(A)
        S = (C - Bc @ sp.diags(1.0 / A.diagonal()) @ self.Bt).tocsc()
        self.luS = symmetric_lu(S)
        self.iterations = []
        self._direct = None

    def _prec(self, r):
        yp = self.luS.solve(r[self.nv:])
        yu = self.luA.solve(r[:self.nv] - self.Bt @ yp)
        return np.concatenate([yu, yp])

    def _prec_t(self, r):
        # P^T = [[A^T, 0], [Bt^T, S^T]]
        yu = self.luA.solve(r[:self.nv], trans="T")
        yp = self.luS.solve(r[self.nv:] - self.Bt.T @ yu, trans="T")
        return np.concatenate([yu, yp])

    def solve(self, b, trans="N"):
        if not np.any(b):
            return np.zeros_like(b)
        op = self.J if trans == "N" else self.J.T.tocsr()
        M = LinearOperator(self.J.shape, matvec=self._prec if trans == "N" else self._prec_t)
        count = [0]
        # 1e-10 relative: tighter sits at the round-off floor, where GMRES stalls until maxiter.
        x, info = gmres(op, b, M=M, rtol=self.rtol, atol=0.0, restart=100, maxiter=3,
                        callback=lambda _: count.__setitem__(0, count[0] + 1), callback_type="pr_norm")
        self.iterations.append(count[0])
        ok = np.isfinite(x).all() and (info == 0 or np.linalg.norm(op @ x - b) <= 1e-9 * np.linalg.norm(b))
        if not ok:
            if self._direct is None:
                self._direct = Direct(self.J)
            return self._direct.solve(b, trans)
        return x


class SymmetricThermal:
    def __init__(self, J):
        self.lu = symmetric_lu(J)

    def solve(self, b, trans="N"):
        return self.lu.solve(b, trans=trans)
