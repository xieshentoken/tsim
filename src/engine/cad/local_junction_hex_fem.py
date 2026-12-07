"""Independent isotropic Q1 heat benchmark on an actual linear hexahedral mesh.

This only solves a specified finite coupon with isothermal node sets and
insulated remaining boundaries. It does not apply engineering loads.
"""
import itertools
import math

import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import cg


def assemble(points_mm, cells, material_tags, conductivities):
    points = np.asarray(points_mm, dtype=float)
    cells = np.asarray(cells)
    tags = np.asarray(material_tags)
    if (points.ndim != 2 or points.shape[1] != 3 or not 8 <= len(points) <= 1000000 or
            not np.all(np.isfinite(points)) or cells.ndim != 2 or cells.shape[1] != 8 or
            not 1 <= len(cells) <= 500000 or not np.issubdtype(cells.dtype, np.integer) or
            np.any(cells < 0) or np.any(cells >= len(points)) or tags.shape != (len(cells),) or
            not np.issubdtype(tags.dtype, np.integer)):
        raise ValueError('Finite XYZ vertices, valid eight-node hexes and one material tag per cell are required.')
    if (not isinstance(conductivities, dict) or any(tag not in conductivities for tag in tags) or
            any(isinstance(v, bool) or not math.isfinite(v) or v <= 0 for v in conductivities.values())):
        raise ValueError('Every material needs a positive finite conductivity in W/(m K).')
    signs = 2*np.asarray([(0,0,0),(1,0,0),(1,1,0),(0,1,0),
                          (0,0,1),(1,0,1),(1,1,1),(0,1,1)])-1
    gradients = []
    for point in itertools.product((-1/math.sqrt(3), 1/math.sqrt(3)), repeat=3):
        gradient = np.empty((8, 3))
        for axis in range(3):
            other = [i for i in range(3) if i != axis]
            gradient[:, axis] = signs[:, axis]*.125*np.prod(1+signs[:, other]*np.asarray(point)[other], axis=1)
        gradients.append(gradient)
    rows, cols, values, volumes = [], [], [], {}
    minimum_jacobian = math.inf
    for start in range(0, len(cells), 4096):
        connected = cells[start:start+4096]
        positions = points[connected]*.001
        conductivity = np.asarray([conductivities[tag] for tag in tags[start:start+4096]])
        stiffness = np.zeros((len(connected), 8, 8))
        volume = np.zeros(len(connected))
        for gradient in gradients:
            jacobian = np.einsum('cna,nb->cab', positions, gradient)
            determinant = np.linalg.det(jacobian)
            minimum_jacobian = min(minimum_jacobian, float(determinant.min()))
            if minimum_jacobian <= 0:
                raise ValueError('A coupon hex has a non-positive quadrature Jacobian.')
            physical_gradient = np.einsum('nb,cba->cna', gradient, np.linalg.inv(jacobian))
            stiffness += np.einsum('cna,cma,c->cnm', physical_gradient, physical_gradient, determinant*conductivity)
            volume += determinant
        for tag, mass in zip(tags[start:start+4096], volume):
            volumes[int(tag)] = volumes.get(int(tag), 0.)+float(mass)*1e9
        rows.append(np.repeat(connected, 8, axis=1).ravel())
        cols.append(np.tile(connected, (1, 8)).ravel())
        values.append(stiffness.ravel())
    matrix = coo_matrix((np.concatenate(values), (np.concatenate(rows), np.concatenate(cols))),
                        shape=(len(points), len(points))).tocsr()
    return matrix, {'minimumQuadratureJacobianM3': minimum_jacobian, 'materialVolumesMm3': volumes}


def conduction(points_mm, cells, material_tags, conductivities, hot_nodes, cold_nodes):
    matrix, geometry = assemble(points_mm, cells, material_tags, conductivities)
    hot, cold = np.asarray(hot_nodes), np.asarray(cold_nodes)
    for indices in (hot, cold):
        if (indices.ndim != 1 or not len(indices) or not np.issubdtype(indices.dtype, np.integer) or
                np.any(indices < 0) or np.any(indices >= matrix.shape[0]) or len(set(map(int, indices))) != len(indices)):
            raise ValueError('Each isothermal boundary needs distinct valid node indices.')
    if np.intersect1d(hot, cold).size:
        raise ValueError('Hot and cold isothermal node sets must be disjoint.')
    free = np.setdiff1d(np.arange(matrix.shape[0]), np.concatenate((hot, cold)))
    reduced = matrix[free][:, free]
    rhs = -np.asarray(matrix[free][:, hot].sum(axis=1)).ravel()
    if np.any(reduced.diagonal() <= 0):
        raise ValueError('The coupon has an unconnected or non-positive interior node.')
    count = [0]
    def iterate(_):
        count[0] += 1
    if len(free):
        solution, info = cg(reduced, rhs, M=diags(1/reduced.diagonal()), rtol=1e-10, atol=0, maxiter=30000, callback=iterate)
        if info != 0:
            raise ValueError(f'The independent actual-hex coupon solve did not converge ({info}).')
    else:
        solution = np.empty(0)
    temperature = np.zeros(matrix.shape[0])
    temperature[hot], temperature[free] = 1., solution
    residual = matrix@temperature
    incoming, outgoing = float(residual[hot].sum()), -float(residual[cold].sum())
    if incoming <= 0 or outgoing <= 0:
        raise ValueError('The actual coupon has no positive hot-to-cold conduction path.')
    return {'method': 'actual linear hex Q1 FEM, 2x2x2 Gauss, unit isothermal ends and insulated remaining sides',
            'temperatureDifferenceK': 1, 'hotFluxW': incoming, 'coldFluxW': outgoing,
            'relativeEnergyImbalance': abs(incoming-outgoing)/incoming,
            'relativeLinearResidual': float(np.linalg.norm(reduced@solution-rhs)/max(np.linalg.norm(rhs), np.finfo(float).tiny)),
            'temperatureRangeK': [float(temperature.min()), float(temperature.max())],
            'hotNodes': len(hot), 'coldNodes': len(cold), 'iterations': count[0], **geometry}
