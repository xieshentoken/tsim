"""Continuous native checkpoint surfaces: all faces first, topology-preserving reduction only.

Requires ParaView's pvpython (NumPy + VTK). This worker never executes case code.
Native point labels are shared within one patch only; contacts and gaps stay separate.
"""
import collections
import hashlib
import itertools
import json
import math
import os
from pathlib import Path
import re
import resource
import sys
import tempfile
import time as clock

import numpy as np
from vtkmodules.util.numpy_support import numpy_to_vtk, numpy_to_vtkIdTypeArray, vtk_to_numpy
from vtkmodules.vtkCommonCore import vtkPoints, reference
from vtkmodules.vtkCommonDataModel import vtkCellArray, vtkPolyData, vtkStaticCellLocator
from vtkmodules.vtkFiltersCore import vtkDecimatePro, vtkTriangleFilter, vtkProbeFilter, vtkPolyDataConnectivityFilter

from checkpoint_surface import Archive, HASH, WORD, boundary, require, sha

MAX_BYTES = 160 * 1024**2
MAX_TRIANGLES = 8000000
MAX_POINTS = 5000000
TARGET_TRIANGLES = 1000000
EXACT_PATCH_TRIANGLES = 5000
MAX_TEMPERATURE_ERROR_C = 0.1
TRANSLATE = bytes.maketrans(b'();', b'   ')
COMMENT = re.compile(rb'/\*.*?\*/|//[^\n]*', re.S)
SCALAR = rb'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?'


def progress(message):
    print(json.dumps(dict(progress=message)), flush=True)


def native_header(stream, obj, classes):
    header = bytearray()
    while len(header) < 65536:
        line = stream.readline(65537)
        require(len(line) <= 65536 and line, 'Invalid native ASCII header')
        header.extend(line)
        plain = COMMENT.sub(b' ', bytes(header))
        match = re.fullmatch(rb'\s*FoamFile\s*\{([^}]+)\}\s*(\d+)\s*\(\s*', plain)
        if not match:
            continue
        fields = match[1]
        require(re.search(rb'\bformat\s+ascii\s*;', fields) and
                re.search(rb'\bobject\s+' + obj.encode() + rb'\s*;', fields), 'Unsupported native ASCII object')
        kind = re.search(rb'\bclass\s+([^;\s]+)\s*;', fields)
        require(kind and kind[1].decode() in classes, 'Unsupported native ASCII class')
        count = int(match[2]); require(count <= 100000000, 'Native list exceeds capacity')
        return count, fields
    raise ValueError('Native ASCII header exceeds capacity')


def footer(stream):
    require(re.fullmatch(rb'\s*\)\s*;?\s*', COMMENT.sub(b' ', stream.read(65537))), 'Invalid or oversized native list footer')


def verified_copy(archive, member, target):
    require(member in archive.rows, 'Required native input missing: ' + member)
    total = 0; digest = hashlib.sha256()
    with archive.z.open(member) as source, target.open('xb') as out:
        while chunk := source.read(1024**2):
            total += len(chunk); require(total <= archive.rows[member]['bytes'], 'Native input exceeds declared size')
            digest.update(chunk); out.write(chunk)
    require(total == archive.rows[member]['bytes'] and digest.hexdigest() == archive.rows[member]['sha256'], 'Native input SHA256 mismatch: ' + member)
    archive.consumed[member] = dict(path=member, bytes=total, sha256=digest.hexdigest())


def read_points(path):
    with path.open('rb') as stream:
        count, _ = native_header(stream, 'points', ('vectorField', 'pointField'))
        require(0 < count <= 20000000, 'Native points exceed capacity')
        result = np.empty((count, 3), dtype=np.float64)
        for start in range(0, count, 65536):
            rows = min(65536, count-start)
            raw = b''.join(itertools.islice(stream, rows))
            require(len(raw) <= rows * 256, 'Native coordinate row exceeds capacity')
            parsed = np.fromstring(raw.translate(TRANSLATE), dtype=np.float64, sep=' ')
            require(len(parsed) == rows*3 and np.isfinite(parsed).all() and np.abs(parsed).max() < 1e9, 'Invalid native coordinate rows')
            result[start:start+rows] = parsed.reshape(-1, 3) * 1000
        footer(stream)
    return result


def read_boundary_owners(path, patches, cells):
    first = patches[0]['first']; count = patches[-1]['first'] + patches[-1]['count']
    with path.open('rb') as stream:
        declared, fields = native_header(stream, 'owner', ('labelList',))
        require(declared == count, 'Owner and boundary face counts disagree')
        note = re.search(rb'\bnCells:(\d+)', fields)
        require(not note or int(note[1]) == cells, 'Native owner cell count disagrees with inventory')
        result = np.empty(count-first, dtype=np.int64)
        for start in range(0, count, 262144):
            rows = min(262144, count-start)
            raw = b''.join(itertools.islice(stream, rows))
            require(len(raw) <= rows*16, 'Invalid native owner row length')
            values = np.fromstring(raw, dtype=np.int64, sep=' ')
            require(len(values) == rows and np.all((values >= 0) & (values < cells)), 'Invalid native owner labels')
            if start+rows > first:
                begin = max(first, start)
                result[begin-first:start+rows-first] = values[begin-start:]
        footer(stream)
    return result


def scalar_field(text, offset, count):
    head = re.compile(rb'\s*(?:uniform\s+(' + SCALAR + rb')\s*;|nonuniform\s+List<scalar>\s+(\d+)\s*\()').match(text, offset)
    require(head, 'Unsupported native temperature value')
    if head[1] is not None:
        value = float(head[1]); values = np.full(count, value, np.float64)
    else:
        require(int(head[2]) == count, 'Native T count disagrees with topology')
        close = text.find(b')', head.end()); require(close >= 0 and re.match(rb'\s*;', text[close+1:close+16]), 'Truncated native temperature list')
        values = np.fromstring(text[head.end():close], dtype=np.float64, sep=' ')
        require(len(values) == count, 'Incomplete native temperature list')
    require(np.isfinite(values).all() and np.all((values > 0) & (values <= 1e7)), 'Native temperature is nonfinite or outside physical display range')
    return values


def temperatures(path, region, patches, owners):
    text = path.read_bytes()
    header = COMMENT.sub(b' ', text[:8192]); require(re.search(rb'\bclass\s+volScalarField\s*;', header) and re.search(rb'\bobject\s+T\s*;', header) and re.search(rb'\bformat\s+ascii\s*;', header), 'Unsupported native temperature object')
    dimensions = re.search(rb'\bdimensions\s*\[([^]]+)\]\s*;', text)
    require(dimensions and dimensions[1].split() == [b'0',b'0',b'0',b'1',b'0',b'0',b'0'], 'Native T dimensions are not kelvin')
    internal = re.search(rb'\binternalField\s+', text); require(internal, 'Missing native internal T')
    cell_values = scalar_field(text, internal.end(), region['cells'])
    field = re.search(rb'\bboundaryField\s*\{', text); require(field, 'Missing native boundary T')
    inventory = {p['name']: p for p in patches}; result = {}; sources = {}
    for block in re.finditer(rb'([A-Za-z0-9_-]+)\s*\{([^{}]*)\}', text[field.end():]):
        name = block[1].decode(); require(name in inventory and name not in result, 'Unexpected native boundary T patch')
        patch = inventory[name]; body = block[2]
        value = re.search(rb'(?:^|\s)value\s+', body)
        if value:
            result[name] = scalar_field(body, value.end(), patch['count']); sources[name] = 'boundary-value'
        else:
            kind = re.search(rb'\btype\s+([^;\s]+)\s*;', body)
            require(kind and kind[1] in (b'zeroGradient', b'empty', b'symmetry', b'symmetryPlane', b'wedge'), 'Missing actual boundary T for ' + name)
            start = patch['first'] - patches[0]['first']
            result[name] = cell_values[owners[start:start+patch['count']]]; sources[name] = 'owner-cell'
    require(set(result) == set(inventory), 'Incomplete native boundary temperature inventory')
    return result, sources, [float(cell_values.min()-273.15), float(cell_values.max()-273.15)]


def make_poly(raw, count, original_points, face_values):
    # Rows are the application's native faceList serialization. Reject alternate layout rather than guess addressing.
    counts = np.fromiter((int(value) for value in re.findall(rb'(?:^|\n)\s*(\d+)\s*\(', raw)), np.int64)
    require(len(counts) == count and np.all((counts >= 3) & (counts <= 64)), 'Invalid native polygon rows')
    words = np.fromstring(raw.translate(TRANSLATE), dtype=np.int64, sep=' ')
    starts = np.empty(count+1, np.int64); starts[0] = 0; np.cumsum(counts+1, out=starts[1:])
    require(starts[-1] == len(words) and np.array_equal(words[starts[:-1]], counts), 'Native polygon count/addressing mismatch')
    keep = np.ones(len(words), dtype=bool); keep[starts[:-1]] = False
    labels = words[keep]
    require(labels.size and labels.min() >= 0 and labels.max() < len(original_points), 'Native polygon references a missing point')
    native_ids, inverse = np.unique(labels, return_inverse=True)
    coordinates = np.ascontiguousarray(original_points[native_ids], np.float64)
    offsets = np.empty(count+1, np.int64); offsets[0] = 0; np.cumsum(counts, out=offsets[1:])
    weights = np.bincount(inverse, minlength=len(native_ids))
    values = np.bincount(inverse, weights=np.repeat(face_values, counts), minlength=len(native_ids)) / weights - 273.15
    points = vtkPoints(); points.SetData(numpy_to_vtk(coordinates, deep=True))
    cells = vtkCellArray(); cells.SetData(numpy_to_vtkIdTypeArray(offsets, deep=True), numpy_to_vtkIdTypeArray(inverse, deep=True))
    poly = vtkPolyData(); poly.SetPoints(points); poly.SetPolys(cells)
    field = numpy_to_vtk(values.astype(np.float32), deep=True); field.SetName('temperatureC'); poly.GetPointData().SetScalars(field)
    triangles = vtkTriangleFilter(); triangles.SetInputData(poly); triangles.PassLinesOff(); triangles.PassVertsOff(); triangles.Update()
    out = vtkPolyData(); out.ShallowCopy(triangles.GetOutput())
    require(out.GetNumberOfPolys() > 0, 'Native boundary has no nondegenerate filled triangles')
    return out


def components(poly):
    connected = vtkPolyDataConnectivityFilter(); connected.SetInputData(poly)
    connected.SetExtractionModeToAllRegions(); connected.Update()
    return connected.GetNumberOfExtractedRegions()


def temperature_error(original, reduced):
    # Probe every original native vertex in C++. Closest-cell snapping accommodates
    # normal geometric approximation, while never welding separate components.
    probe = vtkProbeFilter(); probe.SetInputData(original); probe.SetSourceData(reduced)
    probe.SnapToCellWithClosestPointOn(); probe.Update()
    result = probe.GetOutput(); valid = vtk_to_numpy(result.GetPointData().GetArray('vtkValidPointMask')) != 0
    actual = vtk_to_numpy(original.GetPointData().GetArray('temperatureC')).astype(np.float64)
    interpolated = vtk_to_numpy(result.GetPointData().GetArray('temperatureC')).astype(np.float64)
    rendered = vtk_to_numpy(reduced.GetPointData().GetArray('temperatureC'))
    missed = np.flatnonzero(~valid); max_projection = 0.
    if len(missed):
        # vtkProbeFilter can miss even retained boundary vertices at zero distance.
        # Resolve every miss explicitly on the closest *filled triangle*, never a point splat.
        locator = vtkStaticCellLocator(); locator.SetDataSet(reduced); locator.BuildLocator()
        original_xyz = vtk_to_numpy(original.GetPoints().GetData())
        reduced_xyz = vtk_to_numpy(reduced.GetPoints().GetData())
        triangles = vtk_to_numpy(reduced.GetPolys().GetConnectivityArray()).reshape(-1,3)
        closest = [0.,0.,0.]; cell_id=reference(0); sub_id=reference(0); squared=reference(0.)
        nearest=np.empty((len(missed),3),np.float64); triangle_ids=np.empty(len(missed),np.int64)
        for index, point in enumerate(missed):
            locator.FindClosestPoint(original_xyz[point],closest,cell_id,sub_id,squared)
            require(0<=int(cell_id)<len(triangles) and math.isfinite(float(squared)), 'Could not verify a reduced native vertex')
            nearest[index]=closest; triangle_ids[index]=int(cell_id)
            max_projection=max(max_projection,math.sqrt(max(0.,float(squared))))
        ids=triangles[triangle_ids]; a=reduced_xyz[ids[:,0]]; b=reduced_xyz[ids[:,1]]; c=reduced_xyz[ids[:,2]]
        ab=b-a; ac=c-a; aq=nearest-a
        dot=lambda x,y: np.einsum('ij,ij->i',x,y)
        aa=dot(ab,ab); cc=dot(ac,ac); cross=dot(ab,ac); av=dot(aq,ab); cv=dot(aq,ac)
        denominator=aa*cc-cross*cross
        require(np.all(denominator>0), 'Degenerate reduced triangle prevents temperature verification')
        u=(cc*av-cross*cv)/denominator; v=(aa*cv-cross*av)/denominator
        interpolated[missed]=rendered[ids[:,0]]*(1-u-v)+rendered[ids[:,1]]*u+rendered[ids[:,2]]*v
        valid[missed]=True
    error = np.abs(actual-interpolated)
    return dict(coverage=float(valid.mean()), maximumErrorC=float(error.max()), rmsErrorC=float(np.sqrt(np.mean(error**2))),
                extremaLossC=float(max(abs(actual.min()-rendered.min()), abs(actual.max()-rendered.max()))),
                closestTriangleQueries=len(missed),maximumProjectionDistanceMm=max_projection)


def simplify(poly, budget):
    before = poly.GetNumberOfPolys()
    source_components = components(poly)
    exact = dict(coverage=1., maximumErrorC=0., rmsErrorC=0., extremaLossC=0., components=source_components, nativePoints=poly.GetNumberOfPoints())
    if before <= max(EXACT_PATCH_TRIANGLES, budget):
        return poly, False, exact
    last_rejected = None
    for target in (budget, budget*2, budget*4):
        if target >= before: break
        decimator = vtkDecimatePro(); decimator.SetInputData(poly)
        decimator.PreserveTopologyOn(); decimator.SplittingOff(); decimator.BoundaryVertexDeletionOff()
        decimator.SetTargetReduction(1 - max(1, target) / before)
        decimator.Update()
        reduced = decimator.GetOutput()
        require(reduced.GetNumberOfPolys() > 0 and reduced.GetPointData().GetArray('temperatureC') is not None, 'Continuous surface reduction lost native temperature coverage')
        if components(reduced) != source_components: continue
        measured = temperature_error(poly,reduced)
        last_rejected = {key: value if math.isfinite(value) else None for key,value in measured.items()}
        if measured['coverage']==1 and max(measured['maximumErrorC'],measured['extremaLossC']) <= MAX_TEMPERATURE_ERROR_C:
            out = vtkPolyData(); out.ShallowCopy(reduced)
            return out, out.GetNumberOfPolys()<before, dict(**measured,components=source_components,nativePoints=poly.GetNumberOfPoints())
    # A sharp temperature feature or an isolated island wins over the rendering target.
    if last_rejected is not None: exact['rejectedReduction'] = last_rejected
    return poly, False, exact


def build(grid_path, checkpoint_path, output_dir):
    started = clock.monotonic()
    grid = Archive(os.path.realpath(grid_path), 'validation-input-manifest.json')
    checkpoint = Archive(os.path.realpath(checkpoint_path), 'checkpoint-manifest.json')
    gm, cm = grid.manifest, checkpoint.manifest
    require(gm.get('format') == 'thermal-review-grid-validation-v1' and cm.get('format') == 'thermal-review-checkpoint-v1' and
            cm['inputFingerprint'] == gm['inputFingerprint'] and cm.get('inputManifestSha256') == sha(grid.manifest_bytes), 'Checkpoint belongs to a different input manifest')
    receipt = json.loads(grid.small('.thermal/review-grid-validation.json')); cad = json.loads(grid.small('.thermal/cad-source.json'))
    canonical = dict(sourceMeshSha256=gm.get('sourceMeshSha256'), specSha256=gm.get('specSha256'), purpose=receipt.get('purpose'), files=gm['files'])
    require(sha(json.dumps(canonical,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()) == gm['inputFingerprint'], 'Input fingerprint mismatch')
    require(receipt.get('purpose') == 'independent-review-grid-computational-validation' and receipt.get('formalResultAdoption') is False and
            receipt.get('sourceMeshSha256') == gm.get('sourceMeshSha256') and receipt.get('thermalSpecSha256') == gm.get('specSha256') and
            HASH.fullmatch(receipt.get('sourceSha256','')) and cad.get('sha256') == receipt['sourceSha256'], 'Native source provenance mismatch')
    time = cm.get('latestTime',''); require(isinstance(time,str) and re.fullmatch(r'\d+(?:\.\d+)?',time) and math.isfinite(float(time)) and float(time)>0, 'Invalid checkpoint iteration')
    mesh = json.loads(grid.small('.thermal/mesh.json')); regions = mesh.get('regions',[])
    require(0<len(regions)<=64 and len({r.get('name') for r in regions})==len(regions) and
            all(WORD.fullmatch(r.get('name','')) and r.get('kind') in ('solid','fluid') and type(r.get('cells')) is int and 0<r['cells']<=20000000 for r in regions) and
            sum(r['cells'] for r in regions)==mesh.get('cells')<=20000000, 'Invalid native region inventory')
    all_patches = [boundary(grid,r['name']) for r in regions]
    display = lambda r,p: r['kind']=='solid' or p['neighbour'] is not None
    native_faces = sum(p['count'] for r,ps in zip(regions,all_patches) for p in ps if display(r,p))
    require(0<native_faces<=10000000, 'Continuous native boundary exceeds capacity')
    output = Path(output_dir); output.mkdir(parents=True,exist_ok=True)
    patches_out=[]; details=[]; low=math.inf; high=-math.inf; offset=0; triangles_total=0; points_total=0; reduced_count=0
    with tempfile.TemporaryDirectory(prefix='.continuous-native-',dir=output) as workspace, (output/'surface.bin').open('xb') as binary:
        for index,(region,patches) in enumerate(zip(regions,all_patches)):
            progress(f"Continuous boundary {region['name']} ({index+1}/{len(regions)})")
            require(patches and patches[0]['first']>=0,'Missing native boundary inventory')
            folder=Path(workspace)/region['name']; folder.mkdir()
            for file in ('points','faces','owner'):
                verified_copy(grid,f"constant/{region['name']}/polyMesh/{file}",folder/file)
            verified_copy(checkpoint,f"{time}/{region['name']}/T",folder/'T')
            coordinates=read_points(folder/'points')
            owners=read_boundary_owners(folder/'owner',patches,region['cells'])
            temperatures_by_patch,sources,internal_range=temperatures(folder/'T',region,patches,owners)
            with (folder/'faces').open('rb') as faces:
                count,_=native_header(faces,'faces',('faceList',))
                require(patches[-1]['first']+patches[-1]['count']==count,'Native face inventory mismatch')
                collections.deque(itertools.islice(faces,patches[0]['first']),maxlen=0)
                for patch in patches:
                    raw=b''.join(itertools.islice(faces,patch['count']))
                    require(len(raw)<=patch['count']*1024,'Native polygon data exceeds capacity')
                    if not patch['count'] or not display(region,patch): continue
                    poly=make_poly(raw,patch['count'],coordinates,temperatures_by_patch[patch['name']])
                    original_triangles=poly.GetNumberOfPolys()
                    budget=max(1,round(TARGET_TRIANGLES*patch['count']/native_faces))
                    poly,reduced,errors=simplify(poly,budget); reduced_count+=int(reduced)
                    if 'rejectedReduction' in errors:
                        progress(f"Retained exact {region['name']}/{patch['name']}: {original_triangles} triangles; rejected reduction {json.dumps(errors['rejectedReduction'],separators=(',',':'))}")
                    xyz=np.ascontiguousarray(vtk_to_numpy(poly.GetPoints().GetData()),dtype='<f4')
                    temperature=np.ascontiguousarray(vtk_to_numpy(poly.GetPointData().GetArray('temperatureC')),dtype='<f4')
                    cells=poly.GetPolys(); cell_offsets=vtk_to_numpy(cells.GetOffsetsArray()); indices=vtk_to_numpy(cells.GetConnectivityArray())
                    require(np.all(np.diff(cell_offsets)==3) and len(xyz)==len(temperature) and np.isfinite(xyz).all() and np.isfinite(temperature).all(), 'Invalid continuous triangle/temperature coverage')
                    triangles_total+=len(indices)//3; points_total+=len(xyz)
                    require(triangles_total<=MAX_TRIANGLES and points_total<=MAX_POINTS,'Protected native surface topology exceeds desktop rendering capacity')
                    record=dict(region=region['name'],regionKind=region['kind'],patch=patch['name'],role='interface' if patch['neighbour'] else 'boundary')
                    if patch['neighbour']: record['neighbour']=patch['neighbour']
                    for key,data in (('positionsMm',xyz.reshape(-1)),('temperatureC',temperature),('triangles',np.ascontiguousarray(indices,dtype='<u4'))):
                        require(offset+data.nbytes<=MAX_BYTES,'Continuous surface binary exceeds desktop capacity')
                        record[key]=dict(offset=offset,length=int(data.size)); binary.write(data.tobytes()); offset+=data.nbytes
                    low=min(low,float(temperature.min())); high=max(high,float(temperature.max())); patches_out.append(record)
                    details.append(dict(region=region['name'],patch=patch['name'],nativeFaces=patch['count'],nativeTriangles=original_triangles,triangles=poly.GetNumberOfPolys(),temperatureSource=sources[patch['name']],decimated=reduced,temperatureVerification=errors))
                    del poly,xyz,temperature,indices
                footer(faces)
            del coordinates,owners,temperatures_by_patch
            for file in folder.iterdir(): file.unlink()
            folder.rmdir()
    require(patches_out and len(patches_out)<=2048 and math.isfinite(low),'No continuous native temperature surface')
    archive_hashes=dict(grid=grid.finish(),checkpoint=checkpoint.finish())
    warnings=['Continuous surfaces use every displayed native boundary face before reduction. Shared native vertices average adjacent saved face temperatures independently within each patch; contacts and gaps are not welded.',
              'Exterior fluid box faces are omitted. This is independent checkpoint visualization; engineering acceptance and convergence are unchanged.']
    if reduced_count: warnings.append(f'{reduced_count} large patches were reduced with topology preservation, splitting disabled and boundary vertex deletion disabled. Every original native vertex was temperature-probed; coverage is 100%, maximum error and extrema loss are at most {MAX_TEMPERATURE_ERROR_C} C. Component counts and full-resolution small patches are retained.')
    result=dict(schemaVersion=1,time=time,rangeC=[low,high],patches=patches_out,nativeFaces=native_faces,triangles=triangles_total,inputFingerprint=gm['inputFingerprint'],archiveSha256=archive_hashes,warnings=warnings,
                patchDetails=details,consumedFiles=dict(grid=list(grid.consumed.values()),checkpoint=list(checkpoint.consumed.values())),metrics=dict(wallTimeMs=round((clock.monotonic()-started)*1000),peakRssBytes=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*(1 if sys.platform=='darwin' else 1024),binaryBytes=offset,points=points_total))
    with (output/'surface.json').open('x') as stream: json.dump(result,stream,allow_nan=False,separators=(',',':'))


if __name__=='__main__':
    try: build(*sys.argv[1:])
    except Exception as error:
        print(json.dumps(dict(error=str(error))),flush=True)
        sys.exit(1)
