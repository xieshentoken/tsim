"""Measure a serialized finite ownership box across the knots of its trimmed faces."""
import math


def mass_with_error(shape):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    properties = GProp_GProps()
    error = BRepGProp.VolumePropertiesGK_s(shape, properties, 1e-9, True, True, False, False, False)
    mass = properties.Mass()
    if not math.isfinite(error) or error < 0 or not math.isfinite(mass) or mass <= 0:
        raise ValueError("The bounded ownership volume could not be measured.")
    return mass, error*mass+math.ulp(mass)


def removal_matches(removed, bounds, tolerance, integration_error=0):
    """A numerical allowance must never make zero removal a valid ownership transfer."""
    low, high = bounds
    if not all(math.isfinite(v) for v in (low, high, removed, tolerance, integration_error)):
        return False
    if not 0 < low <= high or integration_error < 0 or tolerance < 0 or removed <= integration_error:
        return False
    # At a sub-tolerance intersection, use only the resolution of this
    # particular pair of integrations, and require the signal to exceed it.
    if low <= tolerance:
        if integration_error >= low:
            return False
        tolerance = integration_error
    return low-tolerance <= removed <= high+tolerance


def measure_fill(shapes, expected, expected_count):
    from OCP.BRepGProp import BRepGProp
    from OCP.GProp import GProp_GProps
    masses, errors = [], []
    for shape in shapes:
        props = GProp_GProps()
        relative_error = BRepGProp.VolumePropertiesGK_s(shape, props, 1e-11, True, True, False, False, False)
        mass = props.Mass()
        if not math.isfinite(relative_error) or relative_error < 0 or not math.isfinite(mass) or mass <= 0:
            raise ValueError("Cannot measure every serialized ownership fragment with a finite positive volume.")
        masses.append(mass)
        errors.append(relative_error*mass)
    total = math.fsum(masses)
    difference, estimated_error = total-expected, math.fsum(errors)
    if not math.isfinite(expected) or expected <= 0:
        raise ValueError("The certified ownership box needs a positive finite volume.")
    # The fixed integration allowance must never exceed the whole-source
    # relative volume limit when the selected window is very small.
    tolerance = min(max(1e-10, expected*1e-6), expected*1e-5)
    return {"method": "native-split-knot-gauss-kronrod", "boxVolumeMm3": expected, "fragmentCount": len(masses),
            "fragmentVolumeMm3": total, "differenceMm3": difference, "estimatedIntegrationErrorMm3": estimated_error,
            "toleranceMm3": tolerance,
            "passed": len(masses) == expected_count and abs(difference)+estimated_error <= tolerance}
