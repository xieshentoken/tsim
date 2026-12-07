"""Explicit standalone shell intake, without pretending the source was a solid.

Only one named, unplaced XDE carrier is accepted. It has no source Gmsh solid
inventory or material assignments. Publication returns a separately reviewed solid.
"""
import hashlib
import json
import math
import os

from OCP.BRep import BRep_Tool
from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
from OCP.TDF import TDF_Tool
from OCP.TDocStd import TDocStd_Document
from OCP.TopAbs import TopAbs_COMPOUND, TopAbs_EDGE, TopAbs_FACE, TopAbs_SHELL, TopAbs_SOLID
from OCP.TopoDS import TopoDS, TopoDS_Iterator
from OCP.XCAFDoc import XCAFDoc_DocumentTool, XCAFDoc_ShapeTool
from OCP.TDataStd import TDataStd_Name
from OCP.collections import Sequence_TDF_Label

from assembly_repair import valid
from assembly_step import (bounds, gmsh_inventory, inventory, items, label_name, metrics,
                           read_step, same_faces, same_metrics, subshapes, surface_area, write_step)
from cad_validity import require_source
from geometry_diagnostics import source_info
from pcurve_exchange import verify_exchange
from protected_healing_native import coverage, heal_shape, line, normal, plane, retained_geometry, same_line, tolerance


def _carrier(job, length_unit):
    path = job['file']
    if not os.path.isabs(path):
        raise ValueError('Standalone shell intake requires an absolute STEP source.')
    source = require_source(path,job['sourceSha256'],length_unit)
    doc = read_step(path)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    roots = Sequence_TDF_Label()
    tool.GetFreeShapes(roots)
    if roots.Length() != 1:
        raise ValueError('Standalone sewing requires exactly one named XDE free product; assembly intake is unsupported.')
    label = roots.Value(1)
    name = label_name(label)
    shape = XCAFDoc_ShapeTool.GetShape_s(label)
    attrs = Sequence_TDF_Label()
    if not name or XCAFDoc_ShapeTool.IsAssembly_s(label) or XCAFDoc_ShapeTool.IsReference_s(label) or not shape.Location().IsIdentity() or (
            XCAFDoc_ShapeTool.GetSubShapes_s(label,attrs) and attrs.Length()):
        raise ValueError('Standalone sewing needs a literal named unplaced carrier with no subshape metadata.')
    if subshapes(shape,TopAbs_SOLID):
        raise ValueError('This entry accepts non-solid standalone shells only; use protected solid healing for solids.')
    leaves = []
    def check_nodes(s):
        if not s.Location().IsIdentity():
            raise ValueError('A standalone shell carries a nonliteral local placement.')
        kind = s.ShapeType()
        if kind == TopAbs_FACE:
            leaves.append(s)
            if not all(valid(s)):
                raise ValueError('Every source face must pass standard and exact native validity.')
            plane(s)
            for edge in subshapes(s,TopAbs_EDGE):
                line(edge)
            return
        if kind not in (TopAbs_COMPOUND,TopAbs_SHELL):
            raise ValueError('Standalone shell carrier contains unsupported loose geometry.')
        children = TopoDS_Iterator(s)
        while children.More():
            check_nodes(children.Value())
            children.Next()
    check_nodes(shape)
    faces,edges = subshapes(shape,TopAbs_FACE),subshapes(shape,TopAbs_EDGE)
    if len(leaves) != len(faces):
        raise ValueError('Standalone carrier repeats a face occurrence; oriented shell ownership is ambiguous.')
    if not 2 <= len(faces) <= 64 or not 3 <= len(edges) <= 256:
        raise ValueError('Standalone shell sewing supports 2–64 planar faces and at most 256 original edges.')
    entry = TCollection_AsciiString()
    TDF_Tool.Entry_s(label,entry)
    identity = dict(name=name,labelEntry=entry.ToCString(),faceCount=len(faces),edgeCount=len(edges),areaMm2=surface_area(shape))
    identity['carrierId'] = hashlib.sha256(json.dumps([source['sha256'],identity],sort_keys=True,separators=(',',':')).encode()).hexdigest()
    return source,identity,shape


def inspect(job, gmsh, load, length_unit):
    source,product,shape = _carrier(job,length_unit)
    faces,edges = subshapes(shape,TopAbs_FACE),subshapes(shape,TopAbs_EDGE)
    face_rows = [dict(faceIndex=i+1,areaMm2=surface_area(f),boundsMm=bounds(f),normal=list(normal(f)),
                      toleranceMm=tolerance(f,TopAbs_FACE)) for i,f in enumerate(faces)]
    edge_rows = [dict(edgeIndex=i+1,incidentFaceIndices=[j+1 for j,f in enumerate(faces) if any(e.IsSame(edge) for e in subshapes(f,TopAbs_EDGE))],
                      endsMm=line(edge),toleranceMm=tolerance(edge,TopAbs_EDGE)) for i,edge in enumerate(edges)]
    free = [r['edgeIndex'] for r in edge_rows if len(r['incidentFaceIndices']) == 1]
    if any(len(row['incidentFaceIndices']) > 2 for row in edge_rows):
        raise ValueError('Standalone sewing requires manifold source-face adjacency.')
    pairs = [[i,j] for k,i in enumerate(free) for j in free[k+1:] if edge_rows[i-1]['incidentFaceIndices'] != edge_rows[j-1]['incidentFaceIndices'] and same_line(edges[i-1],edges[j-1])]
    if require_source(job['file'],job['sourceSha256'],length_unit) != source:
        raise ValueError('Standalone source changed during inspection.')
    return dict(schemaVersion=1,kind='standalone-shell-inspection',source=source,sourceProduct=product,
                faces=face_rows,edges=edge_rows,coincidentFreeEdgePairs=pairs)


def sew(job, gmsh, load, length_unit):
    source,product,shape = _carrier(job,length_unit)
    if job.get('carrierId') != product['carrierId']:
        raise ValueError('Standalone shell carrier identity changed after inspection.')
    operation = {k:job[k] for k in ('method','bodyIndex','selectedFaceIndices','protectedFaceIndices',
                                  'protectedEdgeIndices','boundsMm','toleranceMm','approvedFreeEdgePairs')}
    if operation['method'] != 'sew' or operation['bodyIndex'] != 0:
        raise ValueError('Standalone shell operation must sew the sole carrier ordinal zero.')
    output = job['candidateStep']
    if not os.path.isabs(output) or os.path.lexists(output):
        raise ValueError('Standalone sewing requires a new absolute candidate STEP.')
    result,history,_ = heal_shape(shape,operation)
    candidate = metrics(result)
    if candidate.volume <= 0:
        raise ValueError('Sewn candidate does not enclose positive signed volume.')
    doc = TDocStd_Document(TCollection_ExtendedString('BinXCAF'))
    XCAFDoc_DocumentTool.SetLengthUnit_s(doc,.001)
    tool = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    TDataStd_Name.Set_s(tool.AddShape(result,False),TCollection_ExtendedString(product['name']))
    try:
        write_step(doc,output)
        if os.stat(output).st_size > 16*1024**2:
            raise ValueError('Standalone sewing output exceeds its bounded size limit.')
        _,instances,_ = inventory(read_step(output))
        if len(instances) != 1 or not all(valid(instances[0].shape)) or not same_metrics(candidate,metrics(instances[0].shape)) or not same_faces(result,instances[0].shape):
            raise ValueError('Independent STEP sewing readback did not establish one exact-valid matching solid.')
        actual = instances[0].shape
        verify_exchange(result,actual,product['name'])
        rows = coverage(shape,actual)
        private_rows = coverage(result,actual)
        for row,native in zip(rows,history):
            row['historyCandidateFaceIndices'] = sorted({c for h in native['historyCandidateFaceIndices'] for c in private_rows[h-1]['candidateFaceIndices']})
        retained_geometry(shape,actual)
        before_edges,after_edges = subshapes(shape,TopAbs_EDGE),subshapes(actual,TopAbs_EDGE)
        edge_rows = []
        for i,edge in enumerate(before_edges):
            matches = [j for j,c in enumerate(after_edges) if same_line(edge,c)]
            edge_rows.append(dict(sourceEdgeIndex=i+1,toleranceMm=tolerance(edge,TopAbs_EDGE),
                                  candidateEdgeIndices=[j+1 for j in matches],candidateTolerancesMm=[tolerance(after_edges[j],TopAbs_EDGE) for j in matches]))
        names,formal = gmsh_inventory(gmsh,output,load)
        if len(formal) != 1 or not same_metrics(candidate,formal[0],gmsh=True):
            raise ValueError('Independent Gmsh output does not match the sewn candidate solid.')
        written = source_info(output,length_unit)
        if require_source(job['file'],job['sourceSha256'],length_unit) != source or written['sha256'] == source['sha256']:
            raise ValueError('Standalone source or candidate identity changed during sewing.')
        return dict(schemaVersion=1,kind='standalone-shell-sewing',sourceTopology='standalone-shell',source=source,
                    sourceProduct=product,operation=operation,outputSha256=written['sha256'],
                    candidate=dict(name=names[0],volumeMm3=candidate.volume,faceCount=len(subshapes(actual,TopAbs_FACE)),edgeCount=len(after_edges)),
                    faceCorrespondence=rows,verification=dict(nativeExact=True,stepReadbackExact=True,gmshReadback=True,
                    closedShell=True,toleranceIncrease=False,geometryCoverage='bidirectional-planar-area',
                    edgeTolerances=edge_rows,changedSourceFaceIndices=[r['sourceFaceIndex'] for r in history if r['historyCandidateFaceIndices']]),
                    requiresNewSolidAssignments=True,automaticAdoption=False)
    except Exception:
        if os.path.isfile(output):
            os.unlink(output)
        raise
