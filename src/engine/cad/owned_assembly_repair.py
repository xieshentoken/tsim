"""Restore unchanged STEP occurrences and retain the verified trims on grafted occurrences."""
from pathlib import Path

from local_junction_identity import gmsh_signature, native_signature
from owned_patch_native import read, solids
from source_solid_repair import prepare


def repair(gmsh, job, volumes, sources, reports, source_sha, folder, progress):
    raw_path = folder / 'source-with-finite-grafts-mm.brep'
    gmsh.write(str(raw_path))
    by_signature = {}
    for shape in solids(read(raw_path)):
        sig = native_signature(shape)
        if sig:
            by_signature.setdefault(sig['sha256'], []).append((sig, shape))
    selected = []
    for source in sources:
        sig = gmsh_signature(gmsh, (3, volumes[source.index]))
        hits = [shape for key, shape in by_signature.get(sig['sha256'], ()) if key == sig] if sig else []
        if len(hits) != 1:
            raise ValueError(f'Cannot identify the grafted source occurrence for {source.region}.')
        selected.append(hits[0])
    boxes = {}
    for report in reports:
        boxes.setdefault(report['trimmedSourceIndex'], []).append(report['boundsMm'])
    options = job['cadBoundaryRefinement']
    directory = folder / 'owned-assembly-native-repair'
    restored, evidence = prepare(Path(job['file']), source_sha, selected, sources, directory,
                                 options['acceptance']['volumeRelativeTolerance'], progress, use_xde=True,
                                 protections=options.get('sourceFaceProtections', ()), graft_boxes=boxes)
    occ = gmsh.model.occ
    occ.remove([(3, volumes[s.index]) for s in sources], recursive=True)
    imported = occ.importShapes(str(directory/evidence['file']), highestDimOnly=True)
    occ.synchronize()
    identities = [(entity, gmsh_signature(gmsh, entity)) for entity in imported if entity[0] == 3]
    used = set()
    for source, shape in zip(sources, restored, strict=True):
        sig = native_signature(shape)
        matches = [entity for entity, identity in identities if sig and identity == sig and entity not in used]
        if len(matches) != 1:
            raise ValueError(f'The repaired graft assembly lost the native identity of {source.region} on import.')
        used.add(matches[0])
        volumes[source.index] = matches[0][1]
    if len(used) != len(imported):
        raise ValueError('The repaired graft assembly contains an unbound occurrence.')
    return evidence
