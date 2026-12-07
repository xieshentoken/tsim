"""Prepare exact, source-bound solid occurrences before constructing an enclosure."""
import hashlib
import json

from OCP.BRep import BRep_Builder
from OCP.BRepTools import BRepTools
from OCP.TopAbs import TopAbs_FACE
from OCP.TopoDS import TopoDS_Compound

from assembly_step import inventory, read_step
from cad_reconstruction import trial_reconstruction
from cad_validity import analyzer, indexed
from local_junction_identity import native_signature
from owned_patch_native import read, solids, volume


def _digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _finite_graft_faces(shape, boxes):
    """Freeze the native faces contained in each verified graft before rebuilding its carrier."""
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    faces = indexed(shape, TopAbs_FACE)
    found = [set() for _ in boxes]
    for i in range(1, faces.Extent()+1):
        bb = Bnd_Box()
        BRepBndLib.AddOptimal_s(faces.FindKey(i), bb, False, False)
        low, high = bb.CornerMin().Coord(), bb.CornerMax().Coord()
        for box, matches in zip(boxes, found, strict=True):
            if all(low[k] >= box[k]-1e-7 and high[k] <= box[k+3]+1e-7 for k in range(3)):
                matches.add(i)
    if any(not matches for matches in found):
        raise ValueError('A finite graft on the solid has no identifiable native faces to protect.')
    return set().union(*found)


def prepare(source_file, source_sha, current, sources, folder, tolerance, progress, *, use_xde, protections=(), graft_boxes=None):
    """Return only a serialized, checked revision. The original shapes remain available for material tests."""
    raw = list(current)
    identities = [native_signature(shape) for shape in current]
    if use_xde:
        if _digest(source_file) != source_sha:
            raise ValueError('The original STEP changed before native solid repair.')
        document = read_step(str(source_file))
        _, occurrences, _ = inventory(document)
        by_identity = {}
        for occurrence in occurrences:
            sig = native_signature(occurrence.shape)
            if sig:
                by_identity.setdefault(sig['sha256'], []).append(occurrence.shape)
        shapes = []
        for source, shape, sig in zip(sources, current, identities, strict=True):
            if graft_boxes and source.index in graft_boxes:
                shapes.append(shape)
                continue
            hits = by_identity.get(sig['sha256'], []) if sig else []
            if len(hits) != 1 or native_signature(hits[0]) != sig:
                raise ValueError('Native solid repair cannot uniquely identify an original STEP occurrence.')
            shapes.append(hits[0])
        raw = shapes
    folder.mkdir()
    receipt = folder/'solid-repair.json'
    evidence = {'method':'native-source-solid-reconstruction','sourceSha256':source_sha,'status':'checking',
                'volumeRelativeTolerance':tolerance,'bodies':[],'engineeringAccepted':False}
    by_region = {p['region']:p for p in protections}
    names = [s.region for s in sources]
    if len(by_region)!=len(protections) or any(names.count(name)!=1 for name in by_region):
        raise ValueError('Mating face protection must identify a distinct source region for each entry.')
    compound = TopoDS_Compound()
    builder = BRep_Builder()
    builder.MakeCompound(compound)
    for index, (source, shape, identity) in enumerate(zip(sources, raw, identities, strict=True)):
        progress('source-solid-repair', region=source.region, completed=index, count=len(raw))
        row = {'sourceIndex': source.index, 'region': source.region}
        evidence['bodies'].append(row)
        protected = set()
        if source.region in by_region:
            protection = by_region[source.region]
            original = folder / f'protected-source-{index}.brep'
            if not BRepTools.Write_s(shape, str(original)) or _digest(original) != protection['originalBrepSha256']:
                raise ValueError(f'The native solid for {source.region} changed. Review its mating faces again.')
            faces = indexed(shape, TopAbs_FACE)
            protected = set(protection['faces'])
            if (not protected or len(protected) != len(protection['faces'])
                    or any(type(i) is not int or not 1 <= i <= faces.Extent()
                           or not analyzer(faces.FindKey(i), True).IsValid() for i in protected)):
                raise ValueError(f'Mating face numbers for {source.region} must identify distinct exact-valid original faces.')
            row.update(protectedSourceFaces=sorted(protected), originalBrepSha256=protection['originalBrepSha256'])
        before = volume(shape)
        valid = analyzer(shape, True).IsValid() and analyzer(shape, False).IsValid()
        if graft_boxes and source.index in graft_boxes:
            row['graftBoundsMm'] = graft_boxes[source.index]
            if not valid:
                locks = _finite_graft_faces(shape, graft_boxes[source.index])
                protected.update(locks)
                row['protectedGraftFaces'] = sorted(locks)
        row.update(originalExact=valid, originalVolumeMm3=before)
        result = shape
        accepted = valid
        if not valid:
            result, report = trial_reconstruction(shape,protected,source.index)
            row['failedFaceIndices'] = report['failedFaceIndices']
            row['exactAfterRepair'] = report['exact']
            accepted = report['nativeAccepted']
            if protected:
                row['protectedTrimGeometryPreserved'] = report['protectedTrimGeometryPreserved']
                accepted = accepted and row['protectedTrimGeometryPreserved']
            (folder/f'body-{index}.json').write_text(json.dumps(report,indent=2))
        after = before if valid else volume(result)
        row.update(volumeMm3=after, relativeVolumeChange=after/before-1,
                   worldVerticesPreserved=native_signature(result)==identity)
        row['passed'] = accepted and row['worldVerticesPreserved'] and abs(row['relativeVolumeChange'])<=tolerance
        if row['passed']:
            builder.Add(compound,result)
        receipt.write_text(json.dumps(evidence, indent=2))
    if not all(row['passed'] for row in evidence['bodies']):
        evidence['status']='blocked'
        receipt.write_text(json.dumps(evidence,indent=2))
        names=', '.join(row['region'] for row in evidence['bodies'] if not row['passed'])
        raise ValueError(f'Native solid repair failed the source geometry or volume check for {names}. Evidence: {receipt}')
    target=folder/'repaired-source-mm.brep'
    if not BRepTools.Write_s(compound,str(target)):
        raise ValueError('Could not save the native repaired solid assembly.')
    fresh=solids(read(target))
    signatures=[native_signature(s) for s in fresh]
    restored=[]
    for row,sig in zip(evidence['bodies'],identities,strict=True):
        matches=[s for s,identity in zip(fresh,signatures) if identity==sig]
        row['readbackExact']=len(matches)==1 and analyzer(matches[0],True).IsValid() and analyzer(matches[0],False).IsValid()
        if row['readbackExact']:
            restored.append(matches[0])
    evidence.update(status='ready' if len(restored)==len(fresh)==len(raw) else 'blocked',
                    file=target.name,sha256=_digest(target),exactCount=len(restored))
    receipt.write_text(json.dumps(evidence,indent=2))
    if evidence['status']!='ready':
        raise ValueError(f'The saved repaired assembly failed exact geometry or occurrence identity checks. Evidence: {receipt}')
    return restored,evidence
