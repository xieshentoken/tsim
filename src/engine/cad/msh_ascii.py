"""MSH 2.2 ASCII scalars, independent of NumPy scalar repr changes."""
import math


def node_line(tag, point_mm):
    coordinates = [float(value) / 1000.0 for value in point_mm]
    if len(coordinates) != 3 or not all(math.isfinite(value) for value in coordinates):
        raise ValueError("Gmsh node coordinates must be three finite millimetre values.")
    # 17 significant digits preserve double precision and remain valid OpenFOAM tokens.
    return f"{int(tag)} " + " ".join(format(value, ".17g") for value in coordinates) + "\n"
