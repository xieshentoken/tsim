"""Design filter and projection (docs/topology-optimisation.md §5.1).

Helmholtz PDE filter -r^2 lap(rf) + rf = r on the grid (zero-flux edges), r = R / (2 sqrt 3) for
a filter radius R (Lazarov & Sigmund 2011), then a smoothed Heaviside projection with threshold
eta and sharpness beta. Frozen cells (ports, walls, user keep-outs) keep their value before and
after filtering. Design variables live on the free cells only.
"""
import numpy as np
import scipy.sparse as sp
from scipy.sparse.linalg import splu


class Design:
    def __init__(self, shape, h, radius, free, frozen_value):
        """free: bool mask of design cells; frozen_value: float array, used where not free."""
        ny, nx = shape
        self.shape, self.free = shape, np.asarray(free, bool)
        self.frozen_value = np.asarray(frozen_value, float)
        self.n = int(self.free.sum())
        r = radius / (2 * np.sqrt(3))
        idx = np.arange(nx * ny).reshape(ny, nx)
        rows, cols, vals = [], [], []
        diag = np.ones(nx * ny)
        c = (r / h) ** 2
        for a, b in ((idx[:, :-1], idx[:, 1:]), (idx[:-1, :], idx[1:, :])):
            a, b = a.ravel(), b.ravel()
            rows += [a, b]; cols += [b, a]; vals += [np.full(a.size, -c)] * 2
            np.add.at(diag, a, c); np.add.at(diag, b, c)
        K = sp.csc_matrix((np.concatenate(vals + [diag]), (np.concatenate(rows + [idx.ravel()]), np.concatenate(cols + [idx.ravel()]))),
                          shape=(nx * ny, nx * ny))
        self._lu = splu(K)

    def full(self, x):
        rho = self.frozen_value.copy()
        rho[self.free] = x
        return rho

    def filtered(self, x):
        rf = self._lu.solve(self.full(x).ravel()).reshape(self.shape)
        return np.where(self.free, rf, self.frozen_value)

    @staticmethod
    def project(rf, beta, eta=0.5):
        t = np.tanh(beta * eta)
        return (t + np.tanh(beta * (rf - eta))) / (t + np.tanh(beta * (1 - eta)))

    @staticmethod
    def project_slope(rf, beta, eta=0.5):
        t = np.tanh(beta * eta)
        return beta * (1 - np.tanh(beta * (rf - eta)) ** 2) / (t + np.tanh(beta * (1 - eta)))

    def physical(self, x, beta, eta=0.5):
        rf = self.filtered(x)
        return np.where(self.free, self.project(rf, beta, eta), self.frozen_value), rf

    def chain(self, g_rho, rf, beta, eta=0.5):
        """d f / d x (free cells) from d f / d rho (all cells), through projection and filter."""
        g = np.where(self.free, g_rho * self.project_slope(rf, beta, eta), 0.0)
        # The filter is symmetric; frozen cells' filtered values are reset, so only free rows count.
        return self._lu.solve(g.ravel()).reshape(self.shape)[self.free]
