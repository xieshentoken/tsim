"""Material law of the composite: k, CTE and rho*cp as functions of the filler fraction phi.

The law is built in TypeScript (src/engine/spreader/law.ts: Hasselman-Johnson with an interface
conductance fitted to RVE runs) and arrives as a dense table. Here it is interpolated piecewise
linearly, so the derivative used by the optimiser is exactly the derivative of what is evaluated.
"""
import numpy as np


class Law:
    def __init__(self, table):
        self.phi = np.asarray(table["phi"], float)
        if self.phi.ndim != 1 or self.phi.size < 2 or not (np.diff(self.phi) > 0).all():
            raise ValueError("law.phi must be increasing with at least two points")
        self.tables = {}
        for name in ("k", "cte", "rhoCp"):
            if name in table and table[name] is not None:
                v = np.asarray(table[name], float)
                if v.shape != self.phi.shape or not np.isfinite(v).all():
                    raise ValueError(f"law.{name} must have one finite value per phi")
                self.tables[name] = v
        if "k" not in self.tables or (self.tables["k"] <= 0).any():
            raise ValueError("law.k must be positive")
        self.slopes = {name: np.diff(v) / np.diff(self.phi) for name, v in self.tables.items()}

    @property
    def phi_min(self):
        return float(self.phi[0])

    @property
    def phi_max(self):
        return float(self.phi[-1])

    def has(self, name):
        return name in self.tables

    def value(self, name, phi):
        return np.interp(phi, self.phi, self.tables[name])

    def slope(self, name, phi):
        """d value / d phi; zero outside the table, where value() is clamped."""
        phi = np.asarray(phi, float)
        i = np.clip(np.searchsorted(self.phi, phi, side="right") - 1, 0, self.phi.size - 2)
        inside = (phi >= self.phi[0]) & (phi <= self.phi[-1])
        return np.where(inside, self.slopes[name][i], 0.0)

    def k(self, phi):
        return self.value("k", phi)

    def dk(self, phi):
        return self.slope("k", phi)

    def monotone_k(self):
        return bool((np.diff(self.tables["k"]) > 0).all())

    def phi_for_k(self, k):
        """Inverse of a monotone k(phi) (the constant-gradient heuristic needs it)."""
        if not self.monotone_k():
            raise ValueError("k(phi) is not increasing, so the inverse is not unique")
        return np.interp(k, self.tables["k"], self.phi)
