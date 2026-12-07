"""Method of Moving Asymptotes (Svanberg 1987; asymptote rules from Svanberg 2007).

Written for ThermalSim from the published method. Problem:

    min f0(x)  s.t.  fi(x) <= 0 (i = 1..m),  xmin <= x <= xmax

Each iteration builds the convex separable MMA approximation and solves it through its dual
(m is small: an objective and a few limits). With artificial variables y_i at cost c*y + y^2/2,
an infeasible start is still solvable. The dual is a smooth concave function of lambda >= 0,
maximised with L-BFGS-B.
"""
import numpy as np
from scipy.optimize import minimize


class MMA:
    def __init__(self, n, m, xmin=0.0, xmax=1.0, move=0.2, asyinit=0.5, asyincr=1.2, asydecr=0.7,
                 albefa=0.1, c=1000.0, d=1.0, raa0=1e-5):
        self.n, self.m = n, m
        self.xmin = np.broadcast_to(np.asarray(xmin, float), (n,)).copy()
        self.xmax = np.broadcast_to(np.asarray(xmax, float), (n,)).copy()
        self.move, self.asyinit, self.asyincr, self.asydecr = move, asyinit, asyincr, asydecr
        self.albefa, self.raa0 = albefa, raa0
        self.c = np.full(m, c); self.d = np.full(m, d)
        self.k = 0
        self.xold1 = self.xold2 = None
        self.low = self.upp = None

    def reset(self):
        """Forget the history, e.g. after the problem changed (continuation step)."""
        self.k = 0
        self.xold1 = self.xold2 = None

    def state(self):
        return {"k": self.k, "xold1": self.xold1, "xold2": self.xold2, "low": self.low, "upp": self.upp, "move": self.move}

    def load(self, s):
        self.k = int(s["k"]); self.move = float(s["move"])
        for name in ("xold1", "xold2", "low", "upp"):
            v = s.get(name)
            setattr(self, name, None if v is None or np.size(v) == 0 else np.asarray(v, float))

    def update(self, x, f0, df0, f, df):
        """One MMA step. f: constraint values (m,), df: gradients (m, n). Returns the new x."""
        x = np.asarray(x, float)
        f = np.atleast_1d(np.asarray(f, float)); df = np.atleast_2d(np.asarray(df, float))
        span = self.xmax - self.xmin
        self.k += 1
        if self.k <= 2 or self.xold1 is None or self.xold2 is None:
            low = x - self.asyinit * span
            upp = x + self.asyinit * span
        else:
            sign = (x - self.xold1) * (self.xold1 - self.xold2)
            gamma = np.where(sign > 0, self.asyincr, np.where(sign < 0, self.asydecr, 1.0))
            low = x - gamma * (self.xold1 - self.low)
            upp = x + gamma * (self.upp - self.xold1)
            low = np.clip(low, x - 10 * span, x - 0.01 * span)
            upp = np.clip(upp, x + 0.01 * span, x + 10 * span)
        alpha = np.maximum.reduce([low + self.albefa * (x - low), x - self.move * span, self.xmin])
        beta = np.minimum.reduce([upp - self.albefa * (upp - x), x + self.move * span, self.xmax])

        ux, xl = upp - x, x - low
        def pq(g):
            gp, gm = np.maximum(g, 0), np.maximum(-g, 0)
            reg = self.raa0 / np.maximum(span, 1e-12)
            return ux ** 2 * (1.001 * gp + 0.001 * gm + reg), xl ** 2 * (0.001 * gp + 1.001 * gm + reg)
        p0, q0 = pq(np.asarray(df0, float))
        P = np.empty((self.m, self.n)); Q = np.empty((self.m, self.n))
        for i in range(self.m):
            P[i], Q[i] = pq(df[i])
        b = (P / ux + Q / xl).sum(axis=1) - f

        def primal(lam):
            Pl = p0 + lam @ P
            Ql = q0 + lam @ Q
            sp_, sq = np.sqrt(Pl), np.sqrt(Ql)
            xs = (low * sp_ + upp * sq) / (sp_ + sq)
            xs = np.clip(xs, alpha, beta)
            y = np.maximum(0.0, (lam - self.c) / self.d)
            return xs, y, Pl, Ql

        def negdual(lam):
            xs, y, Pl, Ql = primal(lam)
            w = (Pl / (upp - xs) + Ql / (xs - low)).sum() + (self.c * y + 0.5 * self.d * y * y).sum() - lam @ (b + y)
            g = (P / (upp - xs) + Q / (xs - low)).sum(axis=1) - b - y
            return -w, -g

        res = minimize(negdual, np.ones(self.m), jac=True, method="L-BFGS-B",
                       bounds=[(0, None)] * self.m, options={"maxiter": 500, "ftol": 1e-15, "gtol": 1e-12})
        xnew, _, _, _ = primal(res.x)
        self.xold2, self.xold1 = self.xold1, x.copy()
        self.low, self.upp = low, upp
        self.lam = res.x
        return xnew
