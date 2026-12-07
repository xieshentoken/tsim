"""Build and check an isolated exact-CAD junction candidate: <job.json>.

The source assembly is read only. Candidate coordinates are local millimetres;
preview coordinates are source millimetres. No candidate is adopted here.

Required job fields: file, sourceSha256, bodyIndices (two native zero-based
indices), regionNames, boundsMm [xmin,ymin,zmin,xmax,ymax,zmax],
overlapOwnerBodyIndex, candidateDir (must not exist), meshSizeMm, gapWitnesses
[{pointMm:[x,y,z], expectedRegion:region}]. At least one air witness is required.
Optional: cacheDir; method=exact|source-ray-cartesian; approximationLevels;
conductivitiesWPerMK (air and both regions); subcellGasResistance (diagnostic
only); meshMethod=tetra-median|transfinite; transfiniteCells={normalAxis,
tangential,solidNormal,fluidNormal}. Defaults retain the exact tetra/median path.
The final receipt is candidateDir/junction-result.json; verified means every
required local geometry and native mesh gate passed, never whole-case adoption.
"""
import itertools
import json
import math
import os
from pathlib import Path
import sys
import traceback

sys.path.insert(0, os.environ.get('GMSH_PYTHON_DIR', ''))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from local_junction_contract import digest, validate
from worker_progress import progress


def native_validity(path):
    runtime = os.environ.get('THERMAL_OCP_PYTHON_DIR')
    if not runtime:
        return {'status': 'not-run', 'reason': 'Application-managed OCP runtime is not configured.'}
    sys.path.insert(0, runtime)
    try:
        from OCP.BRep import BRep_Builder
        from OCP.BRepCheck import BRepCheck_Analyzer
        from OCP.BRepTools import BRepTools
        from OCP.TopoDS import TopoDS_Shape
    except (ImportError, OSError) as error:
        return {'status': 'not-run', 'reason': f'Could not load the configured native CAD runtime: {error}'}
    shape = TopoDS_Shape()
    if not BRepTools.Read_s(shape, str(path), BRep_Builder()):
        return {'status': 'blocked', 'reason': 'The exported local BREP could not be read back.'}
    topology = BRepCheck_Analyzer(shape, False).IsValid()
    exact = BRepCheck_Analyzer(shape, True, False, True).IsValid()
    return {'status': 'passed' if topology and exact else 'blocked', 'topologyValid': topology, 'exactGeometryValid': exact}


def preview(gmsh, kinds, origin, path, *, model_scale=1):
    tags, coords, _ = gmsh.model.mesh.getNodes()
    nodes = {int(t): [float(coords[3*i+j])/model_scale+origin[j] for j in range(3)] for i, t in enumerate(tags)}
    batches = {}
    total = sum(sum(len(tags)*(2 if int(kind) == 3 else 1) for kind, tags in zip(*gmsh.model.mesh.getElements(2, tag)[:2]))
                for _, tag in gmsh.model.getEntities(2))
    stride = max(1, math.ceil(total*2/30000))
    count = 0
    missing = []
    for _, surface in gmsh.model.getEntities(2):
        owners = sorted({kinds[int(v)] for v in gmsh.model.getAdjacencies(2, surface)[0] if int(v) in kinds})
        types, elements, vertices = gmsh.model.mesh.getElements(2, surface)
        if not any(len(a) for a in elements):
            missing.append(surface)
        for kind, connected in zip(types, vertices):
            if int(kind) not in (2, 3):
                continue
            corners = 3 if int(kind) == 2 else 4
            for i in range(0, len(connected), corners):
                count += 1
                if count % stride:
                    continue
                triangle = [nodes[int(v)] for v in connected[i:i+corners]]
                for name in owners:
                    row = batches.setdefault(name, {'region': name, 'positions': [], 'indices': []})
                    base = len(row['positions'])//3
                    row['positions'].extend(v for p in triangle for v in p)
                    row['indices'].extend([base, base+1, base+2])
                    if corners == 4:
                        row['indices'].extend([base, base+2, base+3])
    value = {'schemaVersion': 1, 'units': 'mm', 'coordinateFrame': 'source',
             'displayOnly': True, 'sampleStride': stride, 'missingSurfaceTags': missing,
             'regions': list(batches.values())}
    path.write_text(json.dumps(value, separators=(',', ':')))
    return {'path': str(path), 'sha256': digest(path), 'triangles': sum(len(r['indices'])//3 for r in batches.values()),
            'missingSurfaceTags': missing, 'sampleStride': stride}


def run(job, directory):
    import gmsh
    # Use the identical source importer and body ordering as source inspection.
    import worker
    gmsh.initialize(readConfigFiles=False)
    gmsh.option.setNumber('General.Terminal', 0)
    gmsh.option.setNumber('General.NumThreads', 1)
    gmsh.logger.start()
    result = {'schemaVersion': 1, 'status': 'blocked', 'approximation': False,
              'approximationScope': 'No CAD support approximation; the volume mesh uses piecewise planar CAD surface facets.',
              'source': {'file': job['file'], 'sha256': job['sourceSha256']},
              'scope': {k: job[k] for k in ('bodyIndices', 'regionNames', 'boundsMm', 'overlapOwnerBodyIndex')},
              'candidate': {}, 'geometryChecks': {}, 'meshChecks': {'status': 'not-run'}, 'blockers': []}
    kinds = {}
    try:
        if worker.step_length_unit(job['file']) != 'mm':
            raise ValueError('The source STEP must explicitly declare millimetre units.')
        worker.CACHE['dir'] = job.get('cacheDir')
        progress('junction-source')
        volumes, names = worker.load(job['file'], target_unit='MM')
        if max(job['bodyIndices']) >= len(volumes):
            raise ValueError('A selected source body index is outside the inspected assembly.')
        result['source']['selectedNames'] = [names[i] for i in job['bodyIndices']]
        lower, upper = job['boundsMm'][:3], job['boundsMm'][3:]
        origin = [(a+b)/2 for a, b in zip(lower, upper)]
        widths = [b-a for a, b in zip(lower, upper)]
        result['candidate']['originMm'] = origin
        result['candidate']['coordinateFrame'] = 'local; source point = local point + originMm'
        occ = gmsh.model.occ
        box = (3, occ.addBox(*[-v/2 for v in widths], *widths))
        originals = {}
        selected = dict(zip(job['bodyIndices'], job['regionNames']))
        # Reject any third source solid whose native bounding box enters the crop.
        # This is conservative: no unselected material is silently discarded.
        other = []
        progress('junction-scope', bodyCount=len(volumes))
        for index, tag in enumerate(volumes):
            bb = gmsh.model.getBoundingBox(3, tag)
            intersects = all(bb[i] < upper[i] and bb[i+3] > lower[i] for i in range(3))
            if intersects and index not in selected:
                other.append({'bodyIndex': index, 'cadName': names[index]})
        result['geometryChecks']['otherBodiesInBounds'] = other
        if other:
            raise ValueError('An unselected source body enters the local crop; select a different scope.')
        progress('junction-isolate', selectedBodyCount=2)
        occ.remove([(3, tag) for index, tag in enumerate(volumes) if index not in selected], recursive=True)
        for index, name in selected.items():
            entity = (3, volumes[index])
            occ.translate([entity], *[-v for v in origin])
            originals[entity] = name
        occ.synchronize()
        progress('junction-source-samples', sampleCount=729)
        from local_junction_identity import gmsh_signature
        result['candidate']['sourceSnapshotBodies'] = [{'bodyIndex': index, 'region': name,
            'boundsMm': list(gmsh.model.getBoundingBox(3, volumes[index])), 'vertexSignature': gmsh_signature(gmsh, (3, volumes[index]))}
            for index, name in selected.items()]
        from local_junction_classification import classifier
        source_classify = classifier(gmsh, originals, directory/'original-local.brep', original=True)
        if (directory/'original-local.brep').exists():
            result['candidate']['sourceSnapshot'] = {'path': str(directory/'original-local.brep'),
                                                     'sha256': digest(directory/'original-local.brep'), 'units': 'mm'}
        axis = [(-.471 + i*.942/8) for i in range(9)]
        points = [[axis[i]*widths[0], axis[j]*widths[1], axis[k]*widths[2]] for i, j, k in itertools.product(range(9), repeat=3)]
        expected = [source_classify(point) for point in points]
        witnesses = []
        for witness in job['gapWitnesses']:
            point = [a-b for a, b in zip(witness['pointMm'], origin)]
            state = source_classify(point)
            actual = sorted(set(state['inside']+state['boundary'])) or ['air']
            wanted = witness['expectedRegion']
            strict_match = not state['boundary'] and state['inside'] == ([] if wanted == 'air' else [wanted])
            witnesses.append({**witness, 'sourceRegions': actual, 'sourceClassification': state, 'sourceMatches': strict_match})
        result['geometryChecks']['gapWitnesses'] = witnesses
        if not all(row['sourceMatches'] for row in witnesses):
            raise ValueError('A supplied positive-gap or material witness does not match the original CAD.')
        progress('junction-clip')
        clipped = {}
        for entity, name in originals.items():
            part, _ = occ.intersect(occ.copy([box]), [entity])
            clipped[name] = [e for e in part if e[0] == 3]
            if not clipped[name]:
                raise ValueError('A selected source body has no volume in the crop.')
        owner = selected[job['overlapOwnerBodyIndex']]
        trimmed = next(name for name in clipped if name != owner)
        before = sum(occ.getMass(*e) for e in clipped[trimmed])
        clipped[trimmed], _ = occ.cut(clipped[trimmed], occ.copy(clipped[owner]))
        after = sum(occ.getMass(*e) for e in clipped[trimmed] if e[0] == 3)
        result['geometryChecks']['idealContactRemovedFromNonOwnerMm3'] = before-after
        ordered = [(name, e) for name, entities in clipped.items() for e in entities if e[0] == 3]
        _, mappings = occ.fragment([box], [e for _, e in ordered])
        members = {e: set() for e in mappings[0] if e[0] == 3}
        outside = []
        for (name, _), mapping in zip(ordered, mappings[1:]):
            for e in mapping:
                if e[0] == 3:
                    if e not in members:
                        outside.append(e)
                    else:
                        members[e].add(name)
        occ.synchronize()
        if outside or any(len(names) > 1 for names in members.values()):
            raise ValueError('Shared-boundary reconstruction retained outside or overlapping material fragments.')
        kinds = {tag: next(iter(names), 'air') for (_, tag), names in members.items()}
        volumes_by_region = {name: sum(occ.getMass(3, tag) for tag, region in kinds.items() if region == name)
                             for name in ['air', *job['regionNames']]}
        closure = sum(volumes_by_region.values())/math.prod(widths)-1
        result['geometryChecks'].update(regionVolumesMm3=volumes_by_region, relativeClosure=closure)
        if abs(closure) > 1e-5 or any(v <= 0 for v in volumes_by_region.values()):
            result['blockers'].append('Local material volumes do not close within 0.001%, or a material is missing.')
        candidate_volumes = {(3, tag): name for tag, name in kinds.items()}
        candidate_classify = classifier(gmsh, candidate_volumes, directory/'partition-local.brep')
        mismatches, boundary_samples = [], []
        for point, answer in zip(points, expected):
            state = candidate_classify(point)
            if answer['boundary']:
                # ON points have zero volume and do not establish volumetric
                # overlap. Retain both classifications as boundary evidence.
                boundary_samples.append({'pointMm': [a+b for a, b in zip(point, origin)], 'source': answer, 'candidate': state})
                continue
            wanted = [owner] if len(answer['inside']) == 2 else (answer['inside'] or ['air'])
            actual = sorted(set(state['inside']+state['boundary']))
            if state['boundary'] or actual != wanted:
                mismatches.append({'pointMm': [a+b for a, b in zip(point, origin)], 'expected': wanted, 'actual': actual, 'candidateClassification': state})
        result['geometryChecks']['sampleComparison'] = {'count': len(points), 'interiorSamples': len(points)-len(boundary_samples),
            'boundarySamplesExcludedFromVolumeComparison': len(boundary_samples), 'boundaryExamples': boundary_samples[:20],
            'mismatches': len(mismatches), 'examples': mismatches[:20]}
        if mismatches:
            result['blockers'].append('Material occupancy is ambiguous or differs after reconstruction; inspect sampleComparison.')
        for row in witnesses:
            state = candidate_classify([a-b for a, b in zip(row['pointMm'], origin)])
            row['candidateClassification'] = state
            row['candidateRegions'] = sorted(set(state['inside']+state['boundary']))
            row['candidateMatches'] = not state['boundary'] and state['inside'] == [row['expectedRegion']]
        if not all(row['candidateMatches'] for row in witnesses):
            result['blockers'].append('A positive-gap or material witness changed after reconstruction.')
        exterior, orphan, interfaces = [], [], {}
        for _, surface in gmsh.model.getEntities(2):
            up = [int(t) for t in gmsh.model.getAdjacencies(2, surface)[0] if int(t) in kinds]
            if len(up) == 2:
                pair = '/'.join(sorted({kinds[t] for t in up}))
                interfaces[pair] = interfaces.get(pair, 0)+occ.getMass(2, surface)
            elif len(up) == 1:
                exterior.append(surface)
                # OCC can inflate a planar cut's box; test its actual support.
                box_side = False
                if gmsh.model.getType(2, surface) == 'Plane':
                    uv0, uv1 = gmsh.model.getParametrizationBounds(2, surface)
                    uv = [(a+b)/2 for a, b in zip(uv0, uv1)]
                    point = gmsh.model.getValue(2, surface, uv)
                    normal = gmsh.model.getNormal(surface, uv)
                    axis = max(range(3), key=lambda i: abs(normal[i]))
                    box_side = abs(abs(normal[axis])-1) < 1e-9 and abs(abs(point[axis])-widths[axis]/2) < 1e-6
                if not box_side:
                    orphan.append(surface)
        result['geometryChecks'].update(interfaceAreasMm2=interfaces, unpairedInteriorFaces=orphan)
        if orphan:
            result['blockers'].append('Unpaired material boundary faces remain inside the crop.')
        for physical, name in enumerate(['air', *job['regionNames']], 1):
            group = gmsh.model.addPhysicalGroup(3, [tag for tag, region in kinds.items() if region == name], physical)
            gmsh.model.setPhysicalName(3, group, name)
        gmsh.model.setPhysicalName(2, gmsh.model.addPhysicalGroup(2, exterior, 101), 'patchExterior')
        brep = directory/'candidate-local.brep'
        gmsh.write(str(brep))
        result['candidate']['brep'] = {'path': str(brep), 'sha256': digest(brep), 'units': 'mm'}
        region_map = directory/'region-map.json'
        region_map.write_text(json.dumps({'units': 'mm', 'originMm': origin,
            'volumes': [{'exportTag': tag, 'region': name, 'volumeMm3': occ.getMass(3, tag),
                         'centerMm': list(occ.getCenterOfMass(3, tag)), 'boundsMm': list(gmsh.model.getBoundingBox(3, tag))}
                        for tag, name in kinds.items()]}, indent=2))
        result['candidate']['regionMap'] = {'path': str(region_map), 'sha256': digest(region_map)}
        result['geometryChecks']['nativeBrep'] = native_validity(brep)
        if job.get('repairSharedPcurves') and result['geometryChecks']['nativeBrep']['status'] == 'blocked':
            from local_junction_pcurves import repair_file, reload_partition
            progress('junction-shared-pcurve-repair')
            repaired = repair_file(brep, directory/'candidate-pcurve-repaired.brep')
            evidence_file = directory/'shared-pcurve-repair.json'
            evidence_file.write_text(json.dumps(repaired, indent=2))
            result['geometryChecks']['sharedPcurveRepair'] = repaired
            result['candidate']['pcurveRepairEvidence'] = {'path': str(evidence_file), 'sha256': digest(evidence_file)}
            if repaired['status'] == 'repaired':
                result['geometryChecks']['nativeBrepBeforePcurveRepair'] = result['geometryChecks']['nativeBrep']
                result['candidate']['beforePcurveBrep'] = result['candidate']['brep']
                references = json.loads(region_map.read_text())['volumes']
                kinds, region_rows, measurements = reload_partition(gmsh, repaired['candidate']['path'], references, widths)
                result['geometryChecks'].update(measurements)
                region_map.write_text(json.dumps({'units': 'mm', 'originMm': origin, 'volumes': region_rows}, indent=2))
                result['candidate']['regionMap']['sha256'] = digest(region_map)
                result['candidate']['brep'] = {**repaired['candidate'], 'units': 'mm'}
                result['geometryChecks']['nativeBrep'] = native_validity(repaired['candidate']['path'])
                candidate_classify = classifier(gmsh, {(3, tag): name for tag, name in kinds.items()}, directory/'partition-after-pcurve.brep')
                comparison = result['geometryChecks']['sampleComparison']
                new_mismatches = []
                for point, answer in zip(points, expected):
                    if answer['boundary']:
                        continue
                    wanted = [owner] if len(answer['inside']) == 2 else (answer['inside'] or ['air'])
                    state = candidate_classify(point)
                    if state['boundary'] or state['inside'] != wanted:
                        new_mismatches.append({'pointMm': [a+b for a, b in zip(point, origin)], 'expected': wanted, 'actual': state})
                comparison.update(mismatches=len(new_mismatches), examples=new_mismatches[:20])
                for witness in witnesses:
                    state = candidate_classify([a-b for a, b in zip(witness['pointMm'], origin)])
                    witness.update(candidateClassification=state, candidateRegions=sorted(set(state['inside']+state['boundary'])),
                                   candidateMatches=not state['boundary'] and state['inside'] == [witness['expectedRegion']])
                if new_mismatches:
                    result['blockers'].append('Source occupancy did not pass after the isolated pcurve repair.')
                if not all(w['candidateMatches'] for w in witnesses):
                    result['blockers'].append('A source witness changed after the isolated pcurve repair.')
        if result['geometryChecks']['nativeBrep']['status'] != 'passed':
            result['blockers'].append('Exact native CAD validity has not passed on the exported local candidate.')
        if job.get('method') == 'source-ray-cartesian':
            from local_junction_approximation import run_candidate
            progress('junction-approximation')
            return run_candidate(job, directory, result)
        progress('junction-mesh')
        # This is the mesher's angular feature discrimination, not a mesh quality
        # acceptance threshold. All native -allGeometry checks remain unchanged.
        options = {'Mesh.MeshSizeMin': job['meshSizeMm']/8, 'Mesh.MeshSizeMax': job['meshSizeMm'],
                   'Mesh.AngleToleranceFacetOverlap': 0.01, 'Mesh.MaxRetries': 2,
                   'Mesh.MeshSizeFromCurvature': 0, 'Mesh.Optimize': 1}
        result['meshChecks']['mesherOptions'] = options
        for key, value in options.items():
            gmsh.option.setNumber(key, value)
        transfinite = job.get('meshMethod') == 'transfinite'
        if transfinite:
            from local_junction_transfinite import configure
            result['meshChecks']['cellConstruction'] = configure(gmsh, kinds, job.get('transfiniteCells', {}))
        try:
            gmsh.model.mesh.generate(3)
            count = sum(len(a) for a in gmsh.model.mesh.getElements(3)[1])
            result['meshChecks']['cellCount'] = count
            if count <= 0:
                raise ValueError('The local volume mesher produced no cells.')
            mesh = directory/('mesh-si.msh' if transfinite else 'tetra-si.msh')
            gmsh.option.setNumber('Mesh.MshFileVersion', 2.2)
            gmsh.option.setNumber('Mesh.ScalingFactor', 0.001)
            gmsh.write(str(mesh))
            if not transfinite:
                result['candidate']['tetraMesh'] = {'path': str(mesh), 'sha256': digest(mesh), 'units': 'm'}
                from local_junction_cells import median_cells
                median = directory/'mesh-si.msh'
                result['meshChecks']['cellConstruction'] = median_cells(mesh, median)
                mesh = median
                result['meshChecks']['cellCount'] *= 4
            else:
                result['meshChecks']['cellConstruction']['hexahedra'] = count
            result['candidate']['mesh'] = {'path': str(mesh), 'sha256': digest(mesh), 'units': 'm'}
            from local_junction_native import check
            result['meshChecks']['native'] = check(directory, ['air', *job['regionNames']])
            if result['meshChecks']['native']['status'] != 'passed':
                result['blockers'].append(result['meshChecks']['native'].get('reason')
                                          or 'Strict native mesh checks have not passed for the combined mesh and every material region.')
            result['meshChecks']['status'] = result['meshChecks']['native']['status']
        finally:
            result['candidate']['preview'] = preview(gmsh, kinds, origin, directory/'preview.json')
        if digest(job['file']) != job['sourceSha256']:
            raise ValueError('The source STEP changed during local reconstruction.')
        if not result['blockers']:
            result['status'] = 'verified'
    except Exception as error:
        result['blockers'].append(f'{type(error).__name__}: {error}')
        result['failureTraceback'] = traceback.format_exc()
    finally:
        log = '\n'.join(gmsh.logger.get())
        (directory/'gmsh.log').write_text(log)
        result['geometryChecks']['nativeWarnings'] = sorted({word for word in log.split() if word.startswith('BOPAlgo_')})
        if set(result['geometryChecks']['nativeWarnings']) - {'BOPAlgo_AlertFaceBuilderUnusedEdges'}:
            result['blockers'].append('Native CAD operations reported unresolved Boolean geometry warnings.')
            result['status'] = 'blocked'
        result['source']['preserved'] = digest(job['file']) == job['sourceSha256']
        if not result['source']['preserved']:
            result['status'] = 'blocked'
            result['blockers'].append('The source STEP identity changed during the operation.')
        gmsh.logger.stop()
        gmsh.finalize()
    return result


def main():
    job = json.loads(Path(sys.argv[1]).read_text())
    _, directory = validate(job)
    (directory/'job.json').write_text(json.dumps(job, indent=2))
    result = run(job, directory)
    result['resultPath'] = str(directory/'junction-result.json')
    (directory/'junction-result.json').write_text(json.dumps(result, indent=2, allow_nan=False))
    progress('junction-complete', status=result['status'], resultPath=result['resultPath'])


if __name__ == '__main__':
    main()
