"""Design parametrisations: what the process can make (docs/graded-spreader.md §5).

Every design maps normalised variables x in [0, 1]^n to two cell fields:
  phi   filler (diamond) volume fraction of each cell,
  seam  volume fraction of each cell taken by a laser-weld seam (conductivity k_seam),
and returns the gradient with respect to x from the gradients with respect to phi and seam
(vjp). Linear process limits come as rows A x <= b.

- Free:    phi per cell (3D Helmholtz filter), the performance bound of ideal grading.
- Layers:  powder layering: one phi per layer through the thickness, uniform in plan; adjacent
           layers may differ by at most maxStep.
- Inserts: a rounded-rectangle insert per die (or group of dies) in a base plate, joined by a
           laser-weld seam along its outline. Variables: the insert's four edges (it must cover
           its dies plus a margin, keep an edge margin and a gap to its neighbours), optionally its
           depth from the top, and its phi: one value, or one per insert layer (a powder-layered
           insert).
"""
import numpy as np
import scipy.sparse as sp

from conduction import factorise

MM = 1e-3


def smoothstep(t):
    """0 for t <= -1, 1 for t >= 1, C1 in between."""
    t = np.clip(t, -1.0, 1.0)
    return 0.5 + t * (0.75 - 0.25 * t * t)


class Free:
    kind = "free"

    def __init__(self, grid, phi_min, phi_max, radius_xy, radius_z, start):
        self.grid, self.phi_min, self.phi_max = grid, float(phi_min), float(phi_max)
        self.n = grid.n
        self.x0 = np.full(self.n, np.clip((start - phi_min) / (phi_max - phi_min), 0.0, 1.0))
        rx, rz = radius_xy / (2 * np.sqrt(3)), radius_z / (2 * np.sqrt(3))
        a, b, A, da, db = grid.internal_faces()
        # Helmholtz filter as finite volumes: (V + L) rf = V r, L like a conduction matrix with
        # "conductivity" r^2 (different in plan and through the thickness).
        nxy = (grid.nz * grid.ny * (grid.nx - 1)) + (grid.nz * (grid.ny - 1) * grid.nx)
        r2 = np.concatenate([np.full(nxy, rx * rx), np.full(a.size - nxy, rz * rz)])
        G = A * r2 / (da + db)
        diag = grid.vol.copy()
        np.add.at(diag, a, G); np.add.at(diag, b, G)
        M = sp.coo_matrix((np.concatenate([-G, -G, diag]), (np.concatenate([a, b, np.arange(self.n)]), np.concatenate([b, a, np.arange(self.n)]))), shape=(self.n, self.n)).tocsc()
        self.lu = factorise(M)
        self.A = np.zeros((0, self.n)); self.b = np.zeros(0)

    def fields(self, x):
        rf = self.lu.solve(self.grid.vol * x)
        return self.phi_min + (self.phi_max - self.phi_min) * np.clip(rf, 0.0, 1.0), np.zeros(self.n)

    def vjp(self, x, g_phi, g_seam):
        rf = self.lu.solve(self.grid.vol * x)
        g = g_phi * (self.phi_max - self.phi_min) * ((rf >= 0) & (rf <= 1))
        return self.grid.vol * self.lu.solve(g)

    def grade_vars(self):
        return []

    def describe(self, x):
        phi, _ = self.fields(x)
        return {"kind": "free", "phiMin": float(phi.min()), "phiMax": float(phi.max())}


class Layers:
    kind = "layers"

    def __init__(self, grid, thicknesses, phi_min, phi_max, max_step, start):
        self.grid, self.phi_min, self.phi_max = grid, float(phi_min), float(phi_max)
        t = np.asarray(thicknesses, float)
        planes = np.concatenate([[0.0], np.cumsum(t[::-1])])  # bottom-up z of the layer boundaries
        if abs(planes[-1] - grid.ze[-1]) > 1e-9:
            raise ValueError("layer thicknesses must add up to the plate thickness")
        # Layer 0 is the top layer (next to the dies), as the user lists them.
        nl = t.size
        zl = np.searchsorted(planes, grid.zc) - 1  # bottom-up index
        self.layer_of_z = nl - 1 - zl
        self.thicknesses = t
        self.n = nl
        self.x0 = np.full(nl, np.clip((start - phi_min) / (phi_max - phi_min), 0.0, 1.0))
        self.cells_layer = np.repeat(self.layer_of_z, grid.nx * grid.ny)
        span = phi_max - phi_min
        rows, rhs = [], []
        if max_step is not None and nl > 1:
            for i in range(nl - 1):
                for s in (1, -1):
                    r = np.zeros(nl); r[i], r[i + 1] = s, -s
                    rows.append(r); rhs.append(max_step / span)
        self.A = np.asarray(rows).reshape(-1, nl); self.b = np.asarray(rhs)

    def layer_phi(self, x):
        return self.phi_min + (self.phi_max - self.phi_min) * np.asarray(x)

    def fields(self, x):
        return self.layer_phi(x)[self.cells_layer], np.zeros(self.grid.n)

    def vjp(self, x, g_phi, g_seam):
        return np.bincount(self.cells_layer, weights=g_phi, minlength=self.n) * (self.phi_max - self.phi_min)

    def grade_vars(self):
        return list(range(self.n))

    def describe(self, x):
        phi = self.layer_phi(x)
        return {"kind": "layers", "layers": [{"index": i, "thicknessMm": float(self.thicknesses[i] / MM), "phi": float(phi[i])} for i in range(self.n)]}


class Inserts:
    kind = "inserts"

    def __init__(self, grid, groups, opts, phi_base, phi_min, phi_max, start):
        """groups: [{"ids": [...], "box": [x0, y0, x1, y1] (m, union of the dies' footprints)}]."""
        self.grid = grid
        self.phi_base, self.phi_min, self.phi_max = float(phi_base), float(phi_min), float(phi_max)
        L, W, t = grid.xe[-1], grid.ye[-1], grid.ze[-1]
        self.t = t
        self.r = opts.get("cornerRadiusMm", 1.0) * MM
        margin = opts.get("dieMarginMm", 0.5) * MM
        edge = opts.get("edgeMarginMm", 1.0) * MM
        gap = opts.get("gapMm", 2.0) * MM
        self.seam_w = opts.get("seam", {}).get("widthMm", 0.0) * MM
        depth = opts.get("depth", "through")
        self.depth_fixed = t if depth == "through" else (None if depth == "optimize" else float(depth["mm"]) * MM)
        dmin = opts.get("minDepthMm", 0.3) * MM
        layers = opts.get("layersMm")  # powder-layered insert: thicknesses from the top
        if layers is not None and self.depth_fixed is None:
            raise ValueError("a layered insert needs a fixed depth ('through' or a value)")
        self.groups = groups
        ng = len(groups)
        # Variables per insert: x0, x1, y0, y1, [depth], phi_1..phi_m (m insert layers or 1).
        self.layer_planes = None
        if layers is not None:
            lt = np.asarray(layers, float) * MM
            if abs(lt.sum() - self.depth_fixed) > 1e-9:
                raise ValueError("insert layer thicknesses must add up to the insert depth")
            self.layer_planes = t - np.concatenate([[0.0], np.cumsum(lt)])  # top-down z planes
            self.layer_thickness = lt
        self.m_phi = 1 if layers is None else len(layers)
        self.per = 4 + (1 if self.depth_fixed is None else 0) + self.m_phi
        self.n = self.per * ng
        lo, hi = np.zeros(self.n), np.ones(self.n)
        for gi, g in enumerate(groups):
            x0, y0, x1, y1 = g["box"]
            o = gi * self.per
            lo[o + 0], hi[o + 0] = edge, x0 - margin
            lo[o + 1], hi[o + 1] = x1 + margin, L - edge
            lo[o + 2], hi[o + 2] = edge, y0 - margin
            lo[o + 3], hi[o + 3] = y1 + margin, W - edge
            if (hi[o:o + 4] - lo[o:o + 4] < -1e-12).any():
                raise ValueError(f"insert around {g['ids']}: the dies plus margin do not fit inside the edge margin")
            j = o + 4
            if self.depth_fixed is None:
                lo[j], hi[j] = min(dmin, t), t
                j += 1
            lo[j:j + self.m_phi], hi[j:j + self.m_phi] = phi_min, phi_max
        self.lo, self.span = lo, np.maximum(hi - lo, 1e-15)
        # Start: insert = dies + margin + half the free room, phi from `start`.
        x = np.zeros(self.n)
        for gi in range(ng):
            o = gi * self.per
            x[o + 0], x[o + 1], x[o + 2], x[o + 3] = 0.5, 0.5, 0.5, 0.5
            j = o + 4
            if self.depth_fixed is None:
                x[j] = 1.0
                j += 1
            x[j:j + self.m_phi] = np.clip((start - phi_min) / max(phi_max - phi_min, 1e-12), 0, 1)
        self.x0 = x
        # Neighbour gaps as linear rows: separate along the axis where the dies are further apart.
        rows, rhs = [], []
        for a in range(ng):
            for b in range(a + 1, ng):
                A_, B_ = groups[a]["box"], groups[b]["box"]
                gx = max(B_[0] - A_[2], A_[0] - B_[2]); gy = max(B_[1] - A_[3], A_[1] - B_[3])
                if max(gx, gy) <= 2 * margin + gap:
                    raise ValueError(f"dies {groups[a]['ids']} and {groups[b]['ids']} are too close for separate inserts (gap {gap / MM:.2f} mm, margin {margin / MM:.2f} mm); put them in one insert group")
                if gx >= gy:
                    left, right = (a, b) if A_[0] < B_[0] else (b, a)
                    i_hi, i_lo = left * self.per + 1, right * self.per + 0
                else:
                    left, right = (a, b) if A_[1] < B_[1] else (b, a)
                    i_hi, i_lo = left * self.per + 3, right * self.per + 2
                # lo_hi + span_hi * x_hi + gap <= lo_lo + span_lo * x_lo
                r = np.zeros(self.n); r[i_hi] = self.span[i_hi]; r[i_lo] = -self.span[i_lo]
                s = self.lo[i_lo] - self.lo[i_hi] - gap
                scale = max(abs(r).max(), 1e-12)
                rows.append(r / scale); rhs.append(s / scale)
        self.A = np.asarray(rows).reshape(-1, self.n); self.b = np.asarray(rhs)
        # Plan samples for the smooth indicators.
        s = 4
        u = (np.arange(s) + 0.5) / s
        self.X = (grid.xe[:-1][None, :, None, None] + grid.dx[None, :, None, None] * u[None, None, None, :]) * np.ones((grid.ny, 1, s, 1))
        self.Y = (grid.ye[:-1][:, None, None, None] + grid.dy[:, None, None, None] * u[None, None, :, None]) * np.ones((1, grid.nx, 1, s))
        self.eps = (0.6 * np.maximum(grid.dx[None, :], grid.dy[:, None]))[:, :, None, None]
        self.sharp = False
        # An insert whose composition ends at the base material is no insert: no pocket, no seam.
        self.active = [True] * ng

    def params(self, x):
        p = self.lo + self.span * np.asarray(x, float)
        out = []
        for gi in range(len(self.groups)):
            o = gi * self.per
            x0, x1, y0, y1 = p[o:o + 4]
            j = o + 4
            depth = self.depth_fixed
            if depth is None:
                depth = p[j]; j += 1
            out.append({"x0": x0, "x1": x1, "y0": y0, "y1": y1, "depth": depth, "phi": p[j:j + self.m_phi].copy()})
        return out

    def signed_distance(self, q):
        cx, cy = 0.5 * (q["x0"] + q["x1"]), 0.5 * (q["y0"] + q["y1"])
        hx, hy = 0.5 * (q["x1"] - q["x0"]), 0.5 * (q["y1"] - q["y0"])
        r = min(self.r, hx, hy)
        dx = np.abs(self.X - cx) - (hx - r)
        dy = np.abs(self.Y - cy) - (hy - r)
        outside = np.hypot(np.maximum(dx, 0), np.maximum(dy, 0))
        return outside + np.minimum(np.maximum(dx, dy), 0) - r

    def plan_maps(self, q):
        sd = self.signed_distance(q)
        eps = self.eps * (0.05 if self.sharp else 1.0)
        chi = smoothstep(-sd / eps).mean(axis=(2, 3))
        if self.seam_w > 0:
            seam = smoothstep((0.5 * self.seam_w - np.abs(sd)) / np.minimum(eps, 0.5 * self.seam_w)).mean(axis=(2, 3))
        else:
            seam = np.zeros_like(chi)
        return chi, seam

    def z_fraction(self, depth):
        """Fraction of each z cell inside [t - depth, t]."""
        ze = self.grid.ze
        return np.clip(np.minimum(ze[1:], self.t) - np.maximum(ze[:-1], self.t - depth), 0, None) / np.diff(ze)

    def phi_z(self, q):
        """The insert's phi in each z cell (one value, or the layer containing the cell)."""
        if self.layer_planes is None:
            return np.full(self.grid.nz, q["phi"][0])
        out = np.zeros(self.grid.nz)
        ze = self.grid.ze
        for i in range(self.m_phi):
            top, bot = self.layer_planes[i], self.layer_planes[i + 1]
            frac = np.clip(np.minimum(ze[1:], top) - np.maximum(ze[:-1], bot), 0, None) / np.diff(ze)
            out += frac * q["phi"][i]
        zf = self.z_fraction(q["depth"])
        return np.where(zf > 0, out / np.maximum(zf, 1e-15), q["phi"][0])

    def fields_of(self, qs):
        g = self.grid
        phi = np.full(g.shape, self.phi_base)
        seam = np.zeros(g.shape)
        for q, on in zip(qs, self.active):
            if not on:
                continue
            chi, sm = self.plan_maps(q)
            zf = self.z_fraction(q["depth"])
            pz = self.phi_z(q)
            phi += (zf * (pz - self.phi_base))[:, None, None] * chi[None]
            seam += zf[:, None, None] * sm[None]
        # Not clipped here: Goals clips phi to the law's range and seam to [0, 1], with matching gradients.
        return phi.ravel(), seam.ravel()

    def fields(self, x):
        return self.fields_of(self.params(x))

    def vjp(self, x, g_phi, g_seam):
        x = np.asarray(x, float)
        out = np.zeros(self.n)
        qs = self.params(x)
        g_phi3, g_seam3 = g_phi.reshape(self.grid.shape), g_seam.reshape(self.grid.shape)
        for gi, q in enumerate(qs):
            if not self.active[gi]:
                continue
            o = gi * self.per
            for j in range(self.per):
                i = o + j
                h = 1e-4 if j >= 4 else min(2e-4, 0.25 * float(self.eps.min()) / self.span[i])
                xp, xm = x.copy(), x.copy()
                xp[i] = min(1.0, x[i] + h); xm[i] = max(0.0, x[i] - h)
                if xp[i] == xm[i]:
                    continue
                fp = self._single(self.params(xp)[gi]); fm = self._single(self.params(xm)[gi])
                d = xp[i] - xm[i]
                out[i] = ((fp[0] - fm[0]) * g_phi3).sum() / d + ((fp[1] - fm[1]) * g_seam3).sum() / d
        return out

    def _single(self, q):
        """phi - phi_base and seam fields of one insert alone (the fields are sums over inserts)."""
        chi, sm = self.plan_maps(q)
        zf = self.z_fraction(q["depth"])
        pz = self.phi_z(q)
        return (zf * (pz - self.phi_base))[:, None, None] * chi[None], zf[:, None, None] * sm[None]

    def omit_base_inserts(self, x, tol=1e-6):
        """Deactivate inserts whose every layer is the base composition; returns their dies."""
        out = []
        for gi, q in enumerate(self.params(x)):
            if self.active[gi] and np.all(q["phi"] <= self.phi_base + tol):
                self.active[gi] = False
                out.append(self.groups[gi]["ids"])
        return out

    def grade_vars(self):
        out = []
        for gi in range(len(self.groups)):
            o = gi * self.per + 4 + (1 if self.depth_fixed is None else 0)
            out += list(range(o, o + self.m_phi))
        return out

    def describe(self, x):
        res = []
        for g, q, on in zip(self.groups, self.params(x), self.active):
            if not on:
                res.append({"dies": g["ids"], "omitted": True})
                continue
            w, h = q["x1"] - q["x0"], q["y1"] - q["y0"]
            r = min(self.r, 0.5 * w, 0.5 * h)
            area = w * h - (4 - np.pi) * r * r
            perim = 2 * (w + h) - 8 * r + 2 * np.pi * r
            item = {"dies": g["ids"], "x0Mm": q["x0"] / MM, "x1Mm": q["x1"] / MM, "y0Mm": q["y0"] / MM, "y1Mm": q["y1"] / MM,
                    "cornerRadiusMm": r / MM, "depthMm": q["depth"] / MM, "through": bool(abs(q["depth"] - self.t) < 1e-9),
                    "areaMm2": area / MM ** 2, "seamLengthMm": perim / MM, "phi": [float(v) for v in q["phi"]]}
            if self.layer_planes is not None:
                item["layersMm"] = [float(v / MM) for v in self.layer_thickness]
            res.append(item)
        return {"kind": "inserts", "inserts": res}
