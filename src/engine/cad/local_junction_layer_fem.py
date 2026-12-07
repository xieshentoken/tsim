"""Isolated gas-layer experiment: exact graph map on a regular tensor grid.

The caller supplies source graph values and derivatives. This does not create
an engineering material or authorize a contact law. Isothermal source ends
and insulated vertical side walls define this finite coupon experiment.
"""
import itertools
import math
import numpy as np
from scipy.sparse import coo_matrix, diags
from scipy.sparse.linalg import cg


def _system(axes, graph, conductivity, thickness_mm, *, flux_window_mm=None):
    """Solve div(K grad(T))=0 after x=left(y,z)+s*gap(y,z).

    axes are dimensionless s and physical y,z in mm. graph(y,z) returns
    left, right, left_y, left_z, right_y, right_z in mm/mm. The regular
    computational x coordinate is s*thickness_mm. Off-diagonal tensor terms
    retain both support slopes and tangential spreading.
    """
    if not math.isfinite(conductivity) or conductivity <= 0 or not math.isfinite(thickness_mm) or thickness_mm <= 0:
        raise ValueError('The tensor layer needs positive finite conductivity and thickness.')
    axes = [np.asarray(axis, dtype=float) for axis in axes]
    if len(axes) != 3 or any(axis.ndim != 1 or len(axis) < 3 or not np.all(np.isfinite(axis)) or np.any(np.diff(axis) <= 0) for axis in axes):
        raise ValueError('The tensor experiment needs three finite increasing axes with at least two cells.')
    if axes[0][0] != 0 or axes[0][-1] != 1:
        raise ValueError('The tensor experiment needs increasing axes with at least two cells and s from zero to one.')
    window = None
    if flux_window_mm is not None:
        window = np.asarray(flux_window_mm, dtype=float)
        if window.shape != (4,) or not np.all(np.isfinite(window)) or any(
                not axes[i+1][0] <= window[2*i] < window[2*i+1] <= axes[i+1][-1] for i in range(2)):
            raise ValueError('A boundary flux window must be a finite YZ rectangle inside the coupon.')
    shape = tuple(len(axis)-1 for axis in axes)
    vertex_shape = tuple(n+1 for n in shape)
    ijk = np.stack(np.unravel_index(np.arange(math.prod(shape)), shape), axis=-1)
    offsets = np.asarray(list(itertools.product((0, 1), repeat=3)))
    connectivity = np.stack([np.ravel_multi_index(tuple((ijk+offset).T), vertex_shape) for offset in offsets], axis=-1)
    signs = 2*offsets-1
    lower = np.stack([axis[ijk[:, i]] for i, axis in enumerate(axes)], axis=-1)
    width = np.stack([np.diff(axis)[ijk[:, i]] for i, axis in enumerate(axes)], axis=-1)
    rows, cols, values = [], [], []
    least_eigenvalue, smallest_gap = math.inf, math.inf
    largest_gap, largest_condition = 0., 0.
    trial_energy, source_volume = 0., 0.
    for start in range(0, len(ijk), 2048):
        connected = connectivity[start:start+2048]
        lo, delta = lower[start:start+2048], width[start:start+2048]
        stiffness = np.zeros((len(connected), 8, 8))
        for point in itertools.product((-1/math.sqrt(3), 1/math.sqrt(3)), repeat=3):
            parameter = lo+delta*(np.asarray(point)+1)*.5
            data = np.asarray(graph(parameter[:, 1], parameter[:, 2]), dtype=float)
            if data.shape != (len(connected), 6) or not np.all(np.isfinite(data)):
                raise ValueError('The source graph did not return six finite values for each quadrature point.')
            left, right, ly, lz, ry, rz = data.T
            gap = right-left
            if np.any(gap <= 0):
                raise ValueError('The isolated tensor experiment requires a strictly positive source gas layer.')
            a = gap/thickness_mm
            b = ly+parameter[:, 0]*(ry-ly)
            c = lz+parameter[:, 0]*(rz-lz)
            tensor = np.zeros((len(connected), 3, 3))
            tensor[:, 0, 0] = (1+b*b+c*c)/a
            tensor[:, 0, 1] = tensor[:, 1, 0] = -b
            tensor[:, 0, 2] = tensor[:, 2, 0] = -c
            tensor[:, 1, 1] = tensor[:, 2, 2] = a
            tensor *= conductivity
            eigenvalues = np.linalg.eigvalsh(tensor)
            least_eigenvalue = min(least_eigenvalue, float(eigenvalues.min()))
            largest_condition = max(largest_condition, float((eigenvalues[:, -1]/eigenvalues[:, 0]).max()))
            if least_eigenvalue <= 0:
                raise ValueError('The transformed source tensor is not positive definite.')
            half_m = delta*.0005
            half_m[:, 0] *= thickness_mm
            determinant = np.prod(half_m, axis=1)
            gradient = np.empty((8, 3))
            for axis in range(3):
                others = [i for i in range(3) if i != axis]
                gradient[:, axis] = signs[:, axis]*.125*np.prod(1+signs[:, others]*np.asarray(point)[others], axis=1)
            physical_gradient = gradient[None, :, :]/half_m[:, None, :]
            stiffness += np.einsum('cna,cab,cmb,c->cnm', physical_gradient, tensor, physical_gradient, determinant)
            smallest_gap, largest_gap = min(smallest_gap, float(gap.min())), max(largest_gap, float(gap.max()))
            source_volume += float(np.sum(gap*delta[:, 0]*delta[:, 1]*delta[:, 2]/8))
            trial_energy += float(np.sum(tensor[:, 0, 0]*determinant/(thickness_mm*.001)**2))
        rows.append(np.repeat(connected, 8, axis=1).ravel().astype(np.int32))
        cols.append(np.tile(connected, (1, 8)).ravel().astype(np.int32))
        values.append(stiffness.ravel())
    count = math.prod(vertex_shape)
    matrix = coo_matrix((np.concatenate(values), (np.concatenate(rows), np.concatenate(cols))), shape=(count, count)).tocsr()
    return {'matrix': matrix, 'axes': axes, 'shape': shape, 'vertexShape': vertex_shape,
            'ijk': ijk, 'lower': lower, 'width': width, 'connectivity': connectivity,
            'signs': signs, 'offsets': offsets, 'window': window,
            'minimumTensorEigenvalueWPerMK': least_eigenvalue,
            'maximumTensorCondition': largest_condition,
            'quadratureGapBoundsMm': [smallest_gap, largest_gap],
            'quadratureSourceVolumeMm3': source_volume,
            'linearSAdmissibleTrialConductanceWPerK': trial_energy}


def assemble_transformed_layer(axes, graph, conductivity, thickness_mm):
    """Return the full symmetric source-derived stiffness for trace operators."""
    return _system(axes, graph, conductivity, thickness_mm)


def transformed_layer(axes, graph, conductivity, thickness_mm, *, flux_window_mm=None):
    system = _system(axes, graph, conductivity, thickness_mm, flux_window_mm=flux_window_mm)
    matrix, vertex_shape, shape = system['matrix'], system['vertexShape'], system['shape']
    ijk, lower, width = system['ijk'], system['lower'], system['width']
    connectivity, signs, window = system['connectivity'], system['signs'], system['window']
    axes = system['axes']
    count = math.prod(vertex_shape)
    plane = vertex_shape[1]*vertex_shape[2]
    hot, cold, free = np.arange(plane), np.arange(count-plane, count), np.arange(plane, count-plane)
    temperature = np.zeros(count)
    temperature[hot] = 1
    reduced = matrix[free][:, free]
    rhs = -np.asarray(matrix[free][:, hot].sum(axis=1)).ravel()
    iterations = [0]
    def iteration(_):
        iterations[0] += 1
    solution, info = cg(reduced, rhs, M=diags(1/reduced.diagonal()), rtol=1e-10, atol=0, maxiter=30000, callback=iteration)
    if info:
        raise ValueError(f'The isolated tensor solve did not converge ({info}).')
    temperature[free] = solution
    residual = matrix@temperature
    incoming, outgoing = float(residual[hot].sum()), -float(residual[cold].sum())
    window_flux = None
    if window is not None:
        measured = []
        for end, cell_plane in ((0, 0), (1, shape[0]-1)):
            selected = np.flatnonzero(ijk[:, 0] == cell_plane)
            lo, delta = lower[selected], width[selected]
            clipped_lo = np.maximum(lo[:, 1:], window[[0, 2]])
            clipped_hi = np.minimum(lo[:, 1:]+delta[:, 1:], window[[1, 3]])
            active = np.all(clipped_hi > clipped_lo, axis=1)
            selected, lo, delta = selected[active], lo[active], delta[active]
            clipped_lo, clipped_width = clipped_lo[active], (clipped_hi-clipped_lo)[active]
            local_temperature = temperature[connectivity[selected]]
            flux = 0.
            for point in itertools.product((-1/math.sqrt(3), 1/math.sqrt(3)), repeat=2):
                yz = clipped_lo+clipped_width*(np.asarray(point)+1)*.5
                local_point = np.column_stack((np.full(len(selected), 2*end-1), 2*(yz-lo[:, 1:])/delta[:, 1:]-1))
                gradient = np.empty((len(selected), 8, 3))
                for axis in range(3):
                    others = [i for i in range(3) if i != axis]
                    gradient[:, :, axis] = signs[None, :, axis]*.125*np.prod(
                        1+signs[None, :, others]*local_point[:, None, others], axis=-1)
                half_m = delta*.0005
                half_m[:, 0] *= thickness_mm
                grad_t = np.einsum('cna,cn->ca', gradient/half_m[:, None, :], local_temperature)
                data = np.asarray(graph(yz[:, 0], yz[:, 1]), dtype=float)
                a = (data[:, 1]-data[:, 0])/thickness_mm
                b, c = data[:, 2+2*end], data[:, 3+2*end]
                first_row = conductivity*np.column_stack(((1+b*b+c*c)/a, -b, -c))
                flux += float(np.sum(-np.einsum('ca,ca->c', first_row, grad_t)*np.prod(clipped_width, axis=1)*.000001/4))
            measured.append(flux)
        window_flux = {'yzBoundsMm': window.tolist(), 'hotSourceBoundaryFluxW': measured[0],
                       'coldSourceBoundaryFluxW': measured[1],
                       'method': 'direct source-boundary tensor flux, Q1 boundary gradient and clipped 2x2 Gauss face integration',
                       'limitation': 'Boundary-gradient measurement has its own normal-grid convergence; an interior window can exchange heat laterally.'}
    return {'method': 'Q1 regular-grid full transformed tensor; exact source-graph value/derivative at 2x2x2 Gauss points',
            'boundaryConditions': 'source left T=1K, source right T=0K; vertical finite-coupon sides insulated',
            'cells': math.prod(shape), 'temperatureDifferenceK': 1, 'hotFluxW': incoming, 'coldFluxW': outgoing,
            'relativeEnergyImbalance': abs(incoming-outgoing)/abs(incoming),
            'relativeLinearResidual': float(np.linalg.norm(reduced@solution-rhs)/np.linalg.norm(rhs)),
            'minimumTensorEigenvalueWPerMK': system['minimumTensorEigenvalueWPerMK'], 'maximumTensorCondition': system['maximumTensorCondition'],
            'quadratureGapBoundsMm': system['quadratureGapBoundsMm'], 'quadratureSourceVolumeMm3': system['quadratureSourceVolumeMm3'],
            'linearSAdmissibleTrialConductanceWPerK': system['linearSAdmissibleTrialConductanceWPerK'],
            'minimumTemperatureK': float(temperature.min()), 'maximumTemperatureK': float(temperature.max()),
            'cgIterations': iterations[0], 'boundaryFluxWindow': window_flux, 'engineeringAdoption': False}
