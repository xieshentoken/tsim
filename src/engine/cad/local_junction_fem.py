"""Independent Q1 conduction on a shared, source-ray-deformed hexahedral grid."""
import itertools
import math
import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import cg


def assemble_physical(labels, x_field_mm, axes_mm, conductivities):
    shape = labels.shape
    vertex_shape = tuple(n+1 for n in shape)
    if x_field_mm.shape != vertex_shape:
        raise ValueError('The fitted geometry must provide every shared Cartesian vertex.')
    _, y, z = np.meshgrid(*axes_mm, indexing='ij')
    xyz = np.stack((x_field_mm, y, z), axis=-1).reshape(-1, 3)*.001
    cells = np.arange(labels.size)
    ijk = np.stack(np.unravel_index(cells, shape), axis=-1)
    offsets = np.asarray(list(itertools.product((0, 1), repeat=3)))
    connectivity = np.stack([np.ravel_multi_index(tuple((ijk+offset).T), vertex_shape) for offset in offsets], axis=-1)
    signs = 2*offsets-1
    rows, cols, values = [], [], []
    minimum_jacobian = math.inf
    region_volumes = np.zeros(len(conductivities))
    quadrature = list(itertools.product((-1/math.sqrt(3), 1/math.sqrt(3)), repeat=3))
    gradients = []
    for point in quadrature:
        gradient = np.empty((8, 3))
        for axis in range(3):
            others = [i for i in range(3) if i != axis]
            gradient[:, axis] = signs[:, axis]*.125*np.prod(1+signs[:, others]*np.asarray(point)[others], axis=1)
        gradients.append(gradient)
    for start in range(0, len(cells), 4096):
        connected = connectivity[start:start+4096]
        positions = xyz[connected]
        material = labels.ravel()[start:start+4096]
        conductivity = np.asarray(conductivities)[material]
        stiffness = np.zeros((len(connected), 8, 8))
        volume = np.zeros(len(connected))
        for gradient in gradients:
            jacobian = np.einsum('cna,nb->cab', positions, gradient)
            determinant = np.linalg.det(jacobian)
            minimum_jacobian = min(minimum_jacobian, float(determinant.min()))
            if minimum_jacobian <= 0:
                raise ValueError('A fitted shared hexahedron has a non-positive quadrature Jacobian.')
            physical_gradient = np.einsum('nb,cba->cna', gradient, np.linalg.inv(jacobian))
            stiffness += np.einsum('cna,cma,c->cnm', physical_gradient, physical_gradient, determinant*conductivity)
            volume += determinant
        region_volumes += np.bincount(material, weights=volume, minlength=len(conductivities))
        rows.append(np.repeat(connected, 8, axis=1).ravel().astype(np.int32))
        cols.append(np.tile(connected, (1, 8)).ravel().astype(np.int32))
        values.append(stiffness.ravel())
    matrix = coo_matrix((np.concatenate(values), (np.concatenate(rows), np.concatenate(cols))), shape=(len(xyz), len(xyz))).tocsr()
    return matrix, {'vertexShape': vertex_shape, 'minimumQuadratureJacobianM3': minimum_jacobian,
                    'regionIntegratedVolumesMm3': (region_volumes*1e9).tolist()}


def conduction(labels, x_field_mm, axes_mm, conductivities):
    matrix, geometry = assemble_physical(labels, x_field_mm, axes_mm, conductivities)
    vertex_shape = geometry['vertexShape']
    count = math.prod(vertex_shape)
    plane = vertex_shape[1]*vertex_shape[2]
    hot = np.arange(plane)
    cold = np.arange(count-plane, count)
    free = np.arange(plane, count-plane)
    temperature = np.zeros(count)
    temperature[hot] = 1
    reduced = matrix[free][:, free]
    rhs = -np.asarray(matrix[free][:, hot].sum(axis=1)).ravel()
    solution, info = cg(reduced, rhs, M=diags(1/reduced.diagonal()), rtol=1e-9, atol=0, maxiter=20000)
    if info != 0:
        raise ValueError(f'The fitted-grid independent finite element solve did not converge ({info}).')
    temperature[free] = solution
    residual = matrix@temperature
    incoming, outgoing = float(residual[hot].sum()), -float(residual[cold].sum())
    return {'method': 'independent conforming Q1 finite elements, 2x2x2 Gauss integration, source-ray-deformed shared vertices',
            'temperatureDifferenceK': 1, 'hotFluxW': incoming, 'coldFluxW': outgoing,
            'relativeEnergyImbalance': abs(incoming-outgoing)/abs(incoming),
            'relativeLinearResidual': float(np.linalg.norm(reduced@solution-rhs)/np.linalg.norm(rhs)),
            'minimumQuadratureJacobianM3': geometry['minimumQuadratureJacobianM3'],
            'regionIntegratedVolumesMm3': geometry['regionIntegratedVolumesMm3'],
            'minimumTemperatureK': float(temperature.min()), 'maximumTemperatureK': float(temperature.max())}
