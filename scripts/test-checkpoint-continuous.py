"""Direct continuous-worker acceptance: real ZIPs, holes/gaps/contacts and scalar-error safeguards."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import zipfile

import numpy as np

engine = Path(__file__).resolve().parents[1] / 'src/engine/foam'
sys.path.insert(0, str(engine))
import checkpoint_continuous as worker


def digest(data):
    return hashlib.sha256(data).hexdigest()


def header(obj, kind):
    return f'FoamFile\n{{version 2.0; format ascii; class {kind}; object {obj};}}\n'


def fixtures(folder):
    grid = {}; checkpoint = {}
    xyz = [(0,0,0),(1,0,0),(1,1,0),(0,1,0),(1.2,0,0),(2.2,0,0),(2.2,1,0),(1.2,1,0),
           (4,0,0),(7,0,0),(7,3,0),(4,3,0),(5,1,0),(6,1,0),(6,2,0),(5,2,0)]
    smooth = [[0,1,2],[0,2,3],[4,5,6],[4,6,7]]
    contact = [[0,1,2],[0,2,3]]
    ring=[]
    for i in range(4):
        a,b,c,d=8+i,8+(i+1)%4,12+(i+1)%4,12+i
        ring.extend([[a,b,c],[a,c,d]])
    regions=[dict(name='solid_a',kind='solid',cells=2),dict(name='solid_b',kind='solid',cells=2)]
    for region in regions:
        first=region['name']=='solid_a'; coords=xyz if first else xyz[:4]
        groups=[('smooth',smooth,[300,400,450,450]),('contact',contact,[500,500]),('ring',ring,[600]*8)] if first else [('contact',contact,[700,700])]
        prefix=f"constant/{region['name']}/polyMesh/"
        grid[prefix+'points']=(header('points','vectorField')+str(len(coords))+'\n(\n'+''.join('('+ ' '.join(str(v/1000) for v in p)+')\n' for p in coords)+')\n').encode()
        faces=[face for _,group,_ in groups for face in group]
        grid[prefix+'faces']=(header('faces','faceList')+str(len(faces))+'\n(\n'+''.join(str(len(face))+'('+' '.join(map(str,face))+')\n' for face in faces)+')\n').encode()
        grid[prefix+'owner']=(header('owner','labelList')+str(len(faces))+'\n(\n'+''.join(str(i%2)+'\n' for i in range(len(faces)))+')\n').encode()
        patches=[]; start=0; fields=[]
        for name,group,values in groups:
            neighbour='solid_b' if first else 'solid_a'
            patches.append(f'{name} {{type wall; nFaces {len(group)}; startFace {start}; sampleRegion {neighbour};}}\n')
            fields.append(f'{name} {{type fixedValue; value nonuniform List<scalar>\n{len(values)}\n(\n'+''.join(str(v)+'\n' for v in values)+')\n; }\n')
            start+=len(group)
        grid[prefix+'boundary']=(header('boundary','polyBoundaryMesh')+str(len(groups))+'\n(\n'+''.join(patches)+')\n').encode()
        checkpoint[f"1/{region['name']}/T"]=(header('T','volScalarField')+'dimensions [0 0 0 1 0 0 0]; internalField uniform 300; boundaryField {\n'+''.join(fields)+'}\n').encode()
    purpose='independent-review-grid-computational-validation'
    grid['.thermal/mesh.json']=json.dumps(dict(cells=4,regions=regions)).encode()
    grid['.thermal/review-grid-validation.json']=json.dumps(dict(purpose=purpose,formalResultAdoption=False,sourceMeshSha256='a'*64,thermalSpecSha256='b'*64,sourceSha256='c'*64)).encode()
    grid['.thermal/cad-source.json']=json.dumps(dict(sha256='c'*64)).encode()
    rows=lambda files: [dict(path=p,bytes=len(b),sha256=digest(b),executable=False) for p,b in files.items()]
    canonical=dict(sourceMeshSha256='a'*64,specSha256='b'*64,purpose=purpose,files=rows(grid))
    fingerprint=digest(json.dumps(canonical,sort_keys=True,separators=(',',':')).encode())
    manifest=json.dumps(dict(schemaVersion=1,format='thermal-review-grid-validation-v1',inputFingerprint=fingerprint,**canonical)).encode()
    grid['validation-input-manifest.json']=manifest
    checkpoint['checkpoint-manifest.json']=json.dumps(dict(schemaVersion=1,format='thermal-review-checkpoint-v1',latestTime='1',inputFingerprint=fingerprint,inputManifestSha256=digest(manifest),files=rows(checkpoint))).encode()
    paths=[]
    for name,files in [('grid',grid),('checkpoint',checkpoint)]:
        path=folder/(name+'.zip')
        with zipfile.ZipFile(path,'w',compression=zipfile.ZIP_DEFLATED) as archive:
            for member,data in files.items(): archive.writestr(member,data)
        paths.append(path)
    return paths


with tempfile.TemporaryDirectory(prefix='thermal-continuous-test-') as temp:
    folder=Path(temp).resolve(); grid,checkpoint=fixtures(folder); output=folder/'output'
    worker.build(str(grid),str(checkpoint),str(output))
    result=json.loads((output/'surface.json').read_text()); raw=(output/'surface.bin').read_bytes()
    assert result['nativeFaces']==16 and result['triangles']==16
    assert result['archiveSha256']==dict(grid=digest(grid.read_bytes()),checkpoint=digest(checkpoint.read_bytes()))
    def arrays(region,patch):
        row=next(p for p in result['patches'] if p['region']==region and p['patch']==patch)
        def read(key,kind):
            s=row[key]; return np.frombuffer(raw,dtype=kind,count=s['length'],offset=s['offset'])
        return read('positionsMm','<f4').reshape(-1,3),read('temperatureC','<f4'),read('triangles','<u4').reshape(-1,3)
    xyz,t,tri=arrays('solid_a','smooth')
    assert len(xyz)==8 and len(tri)==4
    assert np.allclose(t[:4],[76.85,26.85,76.85,126.85],atol=1e-4), t
    assert np.allclose(t[4:],176.85,atol=1e-4)
    assert all(np.ptp(xyz[face,0])<=1.00001 for face in tri), 'A triangle crossed the native physical gap'
    _,contact_t,_=arrays('solid_a','contact'); _,other_t,_=arrays('solid_b','contact')
    assert np.allclose(contact_t,226.85,atol=1e-4) and np.allclose(other_t,426.85,atol=1e-4), 'Contacts or regions were welded'
    xyz,t,tri=arrays('solid_a','ring')
    area=sum(np.linalg.norm(np.cross(xyz[f[1]]-xyz[f[0]],xyz[f[2]]-xyz[f[0]]))/2 for f in tri)
    assert abs(area-8)<1e-6, area
    assert all(not (5<float(xyz[f].mean(axis=0)[0])<6 and 1<float(xyz[f].mean(axis=0)[1])<2) for f in tri), 'A native hole was filled'
    assert all(not p['decimated'] for p in result['patchDetails'])
    assert next(p for p in result['patchDetails'] if p['patch']=='smooth')['temperatureVerification']['components']==2
    assert not list(output.glob('.continuous-native-*')), 'Verified extraction workspace leaked'

# A planar sharp temperature front and isolated hot island must win over scalar-blind reduction.
size=80
points=np.array([(x,y,0) for y in range(size+1) for x in range(size+1)]+[(200,0,0),(201,0,0),(200,1,0)],dtype=np.float64)
faces=[]; values=[]
for y in range(size):
    for x in range(size):
        a=y*(size+1)+x; faces.append([a,a+1,a+size+2,a+size+1]); values.append(300 if x<size//2 else 500)
faces.append([len(points)-3,len(points)-2,len(points)-1]); values.append(1000)
raw=''.join(str(len(face))+'('+' '.join(map(str,face))+')\n' for face in faces).encode()
poly=worker.make_poly(raw,len(faces),points,np.array(values,np.float64))
reduced,changed,measured=worker.simplify(poly,300)
assert measured['coverage']==1 and measured['maximumErrorC']<=.1 and measured['extremaLossC']<=.1, measured
assert worker.components(reduced)==2 and reduced.GetNumberOfPolys()>300
assert abs(reduced.GetPointData().GetArray('temperatureC').GetRange()[1]-726.85)<1e-3
print(json.dumps(dict(passContinuous=True,guardedTriangles=reduced.GetNumberOfPolys(),decimated=changed,temperatureVerification=measured)))

constant_values=np.full(len(faces),300.,np.float64); constant_values[-1]=1000
constant_poly=worker.make_poly(raw,len(faces),points,constant_values)
constant_reduced,constant_changed,constant_measured=worker.simplify(constant_poly,300)
assert constant_changed and constant_reduced.GetNumberOfPolys()<constant_poly.GetNumberOfPolys()
assert constant_measured['coverage']==1 and constant_measured['maximumErrorC']<1e-4, constant_measured
assert worker.components(constant_reduced)==2
print(json.dumps(dict(passConstantReduction=True,triangles=constant_reduced.GetNumberOfPolys(),temperatureVerification=constant_measured)))
