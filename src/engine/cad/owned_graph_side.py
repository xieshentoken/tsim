"""Classify against a certified finite X graph using its rational tangent-plane residual."""
from contact_bernstein import projected_graph_bounds, rational, outward


class GraphSide:
    def __init__(self, surface, rectangle, bounds):
        u0, u1, v0, v1 = map(rational, rectangle)
        centre, (du, dv) = surface.derivatives((u0+u1)/2, (v0+v1)/2)
        determinant = du[1]*dv[2]-du[2]*dv[1]
        if not determinant:
            raise ValueError("The certified ownership support has a singular YZ projection.")
        self.slope_y = (du[0]*dv[2]-du[2]*dv[0])/determinant
        self.slope_z = (du[1]*dv[0]-du[0]*dv[1])/determinant
        self.centre = centre
        self.bounds = tuple(map(rational, bounds))
        # The original proof establishes one trimmed graph over the entire YZ
        # footprint. Positive rational weights enclose its residual on every span.
        self.low, self.high = projected_graph_bounds(surface, rectangle, centre, (self.slope_y, self.slope_z),
                                                      certify_jacobian=False)["height"]

    def side(self, point):
        x, y, z = map(rational, point)
        if not (self.bounds[1] <= y <= self.bounds[4] and self.bounds[2] <= z <= self.bounds[5]):
            return None
        cx, cy, cz = self.centre
        residual = x-cx-self.slope_y*(y-cy)-self.slope_z*(z-cz)
        if residual < self.low:
            return -1
        if residual > self.high:
            return 1
        return None

    def interval_mm(self):
        return [outward(self.low), outward(self.high, True)]
