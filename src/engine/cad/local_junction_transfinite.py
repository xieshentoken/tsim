"""Shared native hexahedra for a bounded six-face, four-edge CAD partition."""
def configure(gmsh, kinds, settings):
    if not isinstance(settings, dict):
        raise ValueError('transfiniteCells must be a settings object.')
    normal = settings.get('normalAxis', 0)
    tangential = settings.get('tangential', 18)
    solid = settings.get('solidNormal', 10)
    fluid = settings.get('fluidNormal', 2)
    if type(normal) is not int or normal not in (0, 1, 2):
        raise ValueError('Transfinite normalAxis must be 0, 1, or 2.')
    if any(type(n) is not int or not 2 <= n <= 256 for n in (tangential, solid, fluid)):
        raise ValueError('Transfinite cell counts must be integers between 2 and 256.')
    budget = sum((fluid if name == 'air' else solid)*tangential**2 for name in kinds.values())
    if budget > 3000000:
        raise ValueError('The transfinite candidate exceeds the three-million-cell local budget.')
    faces, curves = set(), set()
    for tag in kinds:
        sides = gmsh.model.getBoundary([(3, tag)], oriented=False)
        if len(sides) != 6:
            raise ValueError(f'Transfinite region {kinds[tag]} needs exactly six native CAD faces.')
        for dim, surface in sides:
            edges = gmsh.model.getBoundary([(dim, surface)], oriented=False)
            if len(edges) != 4:
                raise ValueError('Every transfinite CAD face must have exactly four native edges.')
            faces.add(surface)
            curves.update(edge for _, edge in edges)
    counts = {}
    for curve in curves:
        vertices = gmsh.model.getBoundary([(1, curve)], oriented=False)
        if len(vertices) != 2:
            raise ValueError('Transfinite CAD curves must have two distinct endpoints.')
        ends = [gmsh.model.getValue(0, tag, []) for _, tag in vertices]
        delta = [abs(a-b) for a, b in zip(*ends)]
        axis = max(range(3), key=delta.__getitem__)
        if delta[axis] <= 1e-12:
            raise ValueError('A transfinite CAD edge has coincident endpoints.')
        owners = {int(volume) for face in gmsh.model.getAdjacencies(1, curve)[0]
                  for volume in gmsh.model.getAdjacencies(2, int(face))[0] if int(volume) in kinds}
        count = tangential if axis != normal else (fluid if any(kinds[tag] == 'air' for tag in owners) else solid)
        counts[curve] = count
        gmsh.model.mesh.setTransfiniteCurve(curve, count+1)
    for surface in faces:
        gmsh.model.mesh.setTransfiniteSurface(surface)
        gmsh.model.mesh.setRecombine(2, surface)
    for tag in kinds:
        gmsh.model.mesh.setTransfiniteVolume(tag)
    return {'method': 'native-CAD-shared-transfinite-hexahedra', 'normalAxis': normal,
            'tangentialCells': tangential, 'solidNormalCells': solid, 'fluidNormalCells': fluid,
            'estimatedCells': budget, 'curveCells': {str(k): v for k, v in sorted(counts.items())},
            'nativeSupportsUnchanged': True}
