"""Source-bound assembly wrapper and independent STEP acceptance for healing."""
import os
import math
import uuid

from OCP.BOPAlgo import BOPAlgo_CUT
from OCP.BRepExtrema import BRepExtrema_DistShapeShape
from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE

from assembly_repair import LocalBooleans, solid_mass, valid
from assembly_step import (gmsh_inventory, inventory, metrics, read_step, reconcile,
                           replace_instance, same_faces, same_metrics, subshapes, write_step)
from cad_validity import require_source
from geometry_diagnostics import source_info
from pcurve_exchange import verify_exchange
from protected_healing_native import coverage, heal_shape, retained_geometry, same_line, tolerance
from worker_progress import progress


def distance(a, b):
    probe = BRepExtrema_DistShapeShape(a,b)
    probe.Perform()
    if not probe.IsDone() or not math.isfinite(probe.Value()) or probe.Value() < 0:
        raise ValueError('Could not establish a protected inter-instance distance.')
    return probe.Value()


def neighbour_distances(before, native, readback, instances, readback_instances, selected):
    rows = []
    for n,instance in enumerate(instances):
        if n == selected:
            continue
        values = [distance(before,instance.shape),distance(native,instance.shape),distance(readback,readback_instances[n].shape)]
        if any((v > 0) != (values[0] > 0) or abs(v-values[0]) > 1e-12 for v in values[1:]):
            raise ValueError('Healing changed an inter-instance gap or created/removed a touch.')
        rows.append(dict(bodyIndex=n,beforeMm=values[0],nativeMm=values[1],readbackMm=values[2]))
    return rows


def repair(job, gmsh, load, length_unit):
    path, output = job['file'], job['candidateStep']
    if not os.path.isabs(path) or not os.path.isabs(output) or os.path.lexists(output):
        raise ValueError('Protected healing requires an absolute source and a new candidate STEP.')
    source = require_source(path, job['sourceSha256'], length_unit)
    operation = {k: job[k] for k in ('method', 'bodyIndex', 'selectedFaceIndices',
                                   'protectedFaceIndices', 'protectedEdgeIndices', 'boundsMm', 'toleranceMm')}
    if 'approvedFreeEdgePairs' in job:
        operation['approvedFreeEdgePairs'] = job['approvedFreeEdgePairs']
    index = operation['bodyIndex']
    if type(index) is not int or index < 0:
        raise ValueError('Select an original body index.')
    gmsh.option.setNumber('General.NumThreads', 1)
    names, formal = gmsh_inventory(gmsh, path, load)
    doc = read_step(path)
    tool, instances, mode = inventory(doc)
    records = [metrics(i.shape) for i in instances]
    order = reconcile(formal, records, lambda a,b: same_metrics(a,b,gmsh=True), 'Healing source reconciliation')
    instances, records = [instances[i] for i in order], [records[i] for i in order]
    if index >= len(instances):
        raise ValueError('Selected body is outside the reconciled source inventory.')
    lineage = job.get('sourceLineage')
    if lineage is not None and (len(lineage) != len(instances) or any(
            row['candidateIndex'] != n or row['candidateName'] != names[n] or
            list(row['candidatePath']) != list(instances[n].path) or
            row['candidateFingerprint'] != records[n].fingerprint() for n,row in enumerate(lineage))):
        raise ValueError('Saved lineage does not match the source assembly.')
    if any(r.volume <= 0 for r in records) or any(not all(valid(i.shape)) for n,i in enumerate(instances) if n != index):
        raise ValueError('Protected occurrences must have positive volume and exact validity.')
    shapes = [i.shape for i in instances]
    progress('protected-healing-native', bodyIndex=index)
    replacement, history, removable = heal_shape(shapes[index], operation)
    expected = list(records)
    expected[index] = metrics(replacement)
    if not same_metrics(records[index], expected[index]):
        raise ValueError('Healing changed source volume, area, center or bounds.')
    shapes[index] = replacement
    replace_instance(tool, instances[index], replacement)
    try:
        progress('protected-healing-exchange')
        write_step(doc, output)
        if os.stat(output).st_size > 256*1024**2:
            raise ValueError('Healing candidate exceeds the geometry size limit.')
        _, exported, actual_mode = inventory(read_step(output))
        if mode != actual_mode:
            raise ValueError('Healing changed the assembly representation.')
        actual = [metrics(i.shape) for i in exported]
        revision_order = reconcile(expected, actual, same_metrics, 'Healing independent STEP readback')
        boolean = LocalBooleans(limit=len(instances)*2+2)
        readback_rows = []
        for n,j in enumerate(revision_order):
            original, after = instances[n], exported[j]
            if ([x.split(': ',1)[-1] for x in original.path] != [x.split(': ',1)[-1] for x in after.path] or any(
                    abs(a-b) > (1e-12 if k % 4 == 3 else 1e-13)
                    for k,(a,b) in enumerate(zip(original.placement,after.placement)))):
                raise ValueError('Healing STEP exchange changed an occurrence path or placement.')
            if not all(valid(after.shape)) or not same_faces(shapes[n], after.shape):
                raise ValueError('Independent STEP readback failed face identity or exact validity.')
            verify_exchange(shapes[n], after.shape, names[n])
            for a,b in ((shapes[n],after.shape),(after.shape,shapes[n])):
                if solid_mass(boolean(BOPAlgo_CUT,a,b,'Healing exchange occupancy'),'Healing exchange occupancy') != 0:
                    raise ValueError('Healing STEP exchange changed material occupancy.')
            if n == index:
                readback_rows = coverage(original.shape, after.shape, n)
                # Correspondence history is translated through the verified readback.
                private_rows = coverage(replacement, after.shape, n)
                for row, native in zip(readback_rows,history):
                    row['historyCandidateFaceIndices'] = sorted({c for h in native['historyCandidateFaceIndices']
                        for c in private_rows[h-1]['candidateFaceIndices']})
                retained_geometry(original.shape,after.shape,removable)
        # The original target may be an invalid unsewn shell; in that case its
        # directed planar boundary equality is the occupancy proof, not a Boolean
        # on an invalid solid. A valid source also gets exact solid difference.
        if all(valid(instances[index].shape)):
            for a,b in ((instances[index].shape, replacement),(replacement,instances[index].shape)):
                if solid_mass(boolean(BOPAlgo_CUT,a,b,'Healing source occupancy'),'Healing source occupancy') != 0:
                    raise ValueError('Healing changed source solid occupancy.')
        distances = neighbour_distances(instances[index].shape,replacement,
                                       exported[revision_order[index]].shape,instances,
                                       [exported[j] for j in revision_order],index)
        readback_edges = subshapes(exported[revision_order[index]].shape,TopAbs_EDGE)
        edge_tolerances = []
        for i,edge in enumerate(subshapes(instances[index].shape,TopAbs_EDGE)):
            matches = [j for j,candidate in enumerate(readback_edges) if same_line(edge,candidate)]
            edge_tolerances.append(dict(sourceEdgeIndex=i+1,toleranceMm=tolerance(edge,TopAbs_EDGE),
                                        candidateEdgeIndices=[j+1 for j in matches],
                                        candidateTolerancesMm=[tolerance(readback_edges[j],TopAbs_EDGE) for j in matches]))
        candidate_names,candidate_metrics = gmsh_inventory(gmsh,output,load)
        candidate_order = reconcile([actual[j] for j in revision_order],candidate_metrics,
                                   lambda a,b:same_metrics(a,b,gmsh=True),'Healing Gmsh readback')
        written = source_info(output,length_unit)
        if written['sha256'] == source['sha256'] or require_source(path,job['sourceSha256'],length_unit) != source:
            raise ValueError('Source or candidate identity changed during healing.')
        ids = [row['instanceId'] for row in lineage] if lineage else [str(uuid.uuid4()) for _ in instances]
        mapping = [dict(instanceId=ids[n],sourceIndex=n,sourceName=names[n],candidateIndex=k,
                        candidateName=candidate_names[k],sourcePath=instances[n].path,candidatePath=exported[j].path,
                        sourceFingerprint=records[n].fingerprint(),candidateFingerprint=actual[j].fingerprint(),
                        sourcePlacement=instances[n].placement,candidatePlacement=exported[j].placement,
                        beforeVolumeMm3=records[n].volume,afterVolumeMm3=actual[j].volume)
                   for n,(j,k) in enumerate(zip(revision_order,candidate_order))]
        return dict(schemaVersion=5,strategy='protected-healing',assembly=mode,source=source,
                    outputSha256=written['sha256'],operation=operation,bodyMapping=mapping,
                    faceCorrespondence=readback_rows,
                    verification=dict(nativeExact=True,stepReadbackExact=True,closedShell=True,
                                      toleranceIncrease=False,geometryCoverage='bidirectional-planar-area',
                                      unchangedOtherInstances=True,neighbourDistances=distances,
                                      edgeTolerances=edge_tolerances,
                                      changedSourceFaceIndices=[row['sourceFaceIndex'] for row in history if row['historyCandidateFaceIndices']]),
                    requiresRemapping=['materials','boundaries','interfaces','heatSources'])
    except Exception:
        if os.path.isfile(output):
            os.unlink(output)
        raise
