"""Matrix-free static condensation with all six gas-coupon trace faces kept.

Boundary reactions include material faces and neighboring-gas side faces.
No scalar face law, boundary interpolation, or engineering adoption is implied.
"""
import math
import numpy as np
from scipy.sparse import diags
from scipy.sparse.linalg import cg


class BoundaryOperator:
    def __init__(self, stiffness, vertex_shape):
        self.shape = tuple(vertex_shape)
        if len(self.shape) != 3 or any(not isinstance(n, int) or n < 3 for n in self.shape):
            raise ValueError('Static condensation needs three node counts of at least three.')
        count = math.prod(self.shape)
        if stiffness.shape != (count, count) or not np.all(np.isfinite(stiffness.data)):
            raise ValueError('The complete finite-element stiffness does not match its trace grid.')
        self.matrix = stiffness.tocsr()
        scale = float(np.max(abs(self.matrix.data)))
        if not scale:
            raise ValueError('A zero stiffness cannot define a gas-layer trace operator.')
        difference = self.matrix-self.matrix.T
        self.symmetry_error = (float(np.max(abs(difference.data))) if difference.nnz else 0)/scale
        self.constant_residual = float(np.linalg.norm(self.matrix@np.ones(count)))/(scale*math.sqrt(count))
        if self.symmetry_error > 1e-10 or self.constant_residual > 1e-10:
            raise ValueError('The source stiffness does not preserve symmetry and the raw constant null mode.')
        ijk = np.stack(np.unravel_index(np.arange(count), self.shape), axis=-1)
        boundary = np.any((ijk == 0) | (ijk == np.asarray(self.shape)-1), axis=1)
        self.trace = np.flatnonzero(boundary)
        self.interior = np.flatnonzero(~boundary)
        self.bb = self.matrix[self.trace][:, self.trace]
        self.bi = self.matrix[self.trace][:, self.interior]
        self.ii = self.matrix[self.interior][:, self.interior]
        if np.any(self.ii.diagonal() <= 0):
            raise ValueError('The interior condensation system has a nonpositive diagonal.')
        self.preconditioner = diags(1/self.ii.diagonal())

    def apply(self, temperatures_k, *, include_full_field=False):
        values = np.asarray(temperatures_k, dtype=float)
        if values.shape != (len(self.trace),) or not np.all(np.isfinite(values)):
            raise ValueError('Supply one finite temperature for every retained trace node.')
        # Remove the physical constant null mode to avoid cancellation at 300 K.
        # The unmodified full stiffness's null mode was independently checked.
        mean = float(np.mean(values))
        boundary = values-mean
        rhs = -self.bi.T@boundary
        iterations = [0]
        def iteration(_):
            iterations[0] += 1
        interior, info = cg(self.ii, rhs, M=self.preconditioner, rtol=1e-12, atol=0,
                            maxiter=30000, callback=iteration)
        if info:
            raise ValueError(f'The matrix-free source-layer condensation did not converge ({info}).')
        flux = np.asarray(self.bb@boundary+self.bi@interior)
        norm_rhs = float(np.linalg.norm(rhs))
        result = {'boundaryFluxW': flux,
                  'quadraticFormWK': float(boundary@flux),
                  'relativeTotalFluxClosure': abs(float(flux.sum()))/max(float(np.sum(abs(flux))), 1e-300),
                  'relativeInteriorResidual': float(np.linalg.norm(self.ii@interior-rhs))/max(norm_rhs, 1e-300),
                  'iterations': iterations[0]}
        if include_full_field:
            full = np.empty(self.matrix.shape[0])
            full[self.trace] = values
            full[self.interior] = interior+mean
            result['fullTemperatureK'] = full
        return result

    def provenance(self):
        return {'method': 'matrix-free Schur complement Kbb-Kbi*Kii^-1*Kib',
                'traceDofs': len(self.trace), 'interiorDofs': len(self.interior),
                'retainsAllSixFaces': True, 'fullStiffnessSymmetryError': self.symmetry_error,
                'rawFullStiffnessConstantNullResidual': self.constant_residual,
                'fluxConvention': 'W entering the gas coupon at each trace node; positive reaction supplies heat.',
                'temperatureUnits': 'K', 'operatorUnits': 'W/K',
                'conservativeMeshCouplingContract': 'u_local=P*u_native, q_native=P^T*q_local; require P*1=1 and complete geometric trace-face ownership.',
                'engineeringAdoption': False}
