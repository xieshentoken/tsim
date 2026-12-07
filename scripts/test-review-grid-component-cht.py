"""Native v2512 regression: one disconnected fluid versus two native fluids.

Run inside the official OpenFOAM shell with NumPy available, after building the
review-grid runtime. Generates only fresh small cases in --output.
"""
import argparse
import csv
import json
import re
import resource
import subprocess
import sys
import time
from pathlib import Path

ENGINE=Path(__file__).resolve().parents[1]/'src/engine/cad'
sys.path.insert(0,str(ENGINE))
import cartesian_region_writer as writer
np=writer.np


def dictionary(path,body,cls='dictionary',name=None):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(writer.header(name or path.name,cls)+body+'\n')


def field(case,region,name,dimension,values,patches,vector=False):
    cls='volVectorField' if vector else 'volScalarField'
    internal='uniform '+values if isinstance(values,str) else 'nonuniform List<scalar>\n'+str(len(values))+'\n(\n'+'\n'.join(map(str,values))+'\n)'
    body='dimensions ['+dimension+'];\ninternalField '+internal+';\nboundaryField\n{\n'
    body+='\n'.join(p+' { '+v+' }' for p,v in patches.items())+'\n}'
    dictionary(case/'0'/region/name,body,cls)


def run(args,case,log):
    with log.open('w') as stream:
        subprocess.run(args+['-case',str(case)],stdout=stream,stderr=subprocess.STDOUT,check=True,timeout=300)


def make_case(folder,separate=False,open_left=False):
    case=folder/'case'
    labels=np.zeros((12,4,4),dtype=np.uint8);labels[4:8]=1
    names=['air','heater']
    if separate:
        labels[8:]=2;names=['airLeft','heater','airRight']
    np.savez(folder/'grid.npz',labels=labels,x=np.linspace(0,30,13),y=np.linspace(0,10,5),z=np.linspace(0,10,5))
    job=dict(regionNames=names,sourceHash='synthetic-component-regression',maxCells=1000)
    (folder/'job.json').write_text(json.dumps(job))
    old=sys.argv;sys.argv=['writer','--grid',str(folder/'grid.npz'),'--job',str(folder/'job.json'),'--case',str(case),'--split','1']
    try:writer.main()
    finally:sys.argv=old
    manifest=json.loads((case/'candidate-mesh.json').read_text())
    fluids=['airLeft','airRight'] if separate else ['air']
    dictionary(case/'constant/regionProperties','regions (fluid ('+' '.join(fluids)+') solid (heater));')
    dictionary(case/'system/controlDict','application '+('chtMultiRegionSimpleFoam' if separate else 'reviewGridChtMultiRegionSimpleFoam')+'; startFrom startTime; startTime 0; stopAt endTime; endTime 180; deltaT 1; writeControl timeStep; writeInterval 180; writeFormat ascii; writePrecision 17; runTimeModifiable false;')
    dictionary(case/'constant/g','dimensions [0 1 -2 0 0 0 0]; value (0 0 -9.81);','uniformDimensionedVectorField')
    schemes='ddtSchemes {default steadyState;} gradSchemes {default Gauss linear;} divSchemes {default none; div(phi,U) bounded Gauss upwind; div(phi,h) bounded Gauss upwind; div(phi,K) bounded Gauss upwind; div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear; div(Ji,Ii_h) Gauss upwind;} laplacianSchemes {default Gauss linear corrected;} interpolationSchemes {default linear;} snGradSchemes {default corrected;}'
    fluid_solution='solvers {p_rgh {solver PCG; preconditioner DIC; tolerance 1e-10; relTol 0;} "(U|h|ILambda.*|Ii|G)" {solver PBiCGStab; preconditioner DILU; tolerance 1e-10; relTol 0;}} SIMPLE {nNonOrthogonalCorrectors 0; momentumPredictor yes; pRefCell 0; pRefValue 100000;} relaxationFactors {fields {rho 1; p_rgh 0.7;} equations {U 0.5; h 0.7; "ILambda.*" 1;}}'
    solid_solution='solvers {h {solver PCG; preconditioner DIC; tolerance 1e-10; relTol 0;}} SIMPLE {nNonOrthogonalCorrectors 0;} relaxationFactors {equations {h 0.7;}}'
    fluid_thermo='thermoType {type heRhoThermo; mixture pureMixture; transport const; thermo hConst; equationOfState perfectGas; specie specie; energy sensibleEnthalpy;} mixture {specie {molWeight 28.9;} thermodynamics {Cp 1000; Hf 0;} transport {mu 1.8e-5; Pr 0.7;}}'
    solid_thermo='thermoType {type heSolidThermo; mixture pureMixture; transport constIso; thermo hConst; equationOfState rhoConst; specie specie; energy sensibleEnthalpy;} mixture {specie {molWeight 12;} transport {kappa 10;} thermodynamics {Hf 0; Cp 450;} equationOfState {rho 8000;}}'
    radiation='radiation on; radiationModel fvDOM; fvDOMCoeffs {nPhi 2; nTheta 2; tolerance 1e-8; maxIter 30;} solverFreq 1; absorptionEmissionModel constantAbsorptionEmission; constantAbsorptionEmissionCoeffs {absorptivity absorptivity [0 -1 0 0 0 0 0] 0.5; emissivity emissivity [0 -1 0 0 0 0 0] 0.5; E E [1 -1 -3 0 0 0 0] 0;} scatterModel none; sootModel none;'
    for entry in manifest['regions']:
        region=entry['name'];fluid=region in fluids
        patches=[p['name'] for p in entry['patches']]
        interfaces={p['name'] for p in entry['patches'] if p['neighbour']}
        dictionary(case/'system'/region/'fvSchemes',schemes)
        dictionary(case/'system'/region/'fvSolution',fluid_solution if fluid else solid_solution)
        dictionary(case/'constant'/region/'thermophysicalProperties',fluid_thermo if fluid else solid_thermo)
        dictionary(case/'constant'/region/'radiationProperties',radiation if fluid else 'radiation off; radiationModel none;')
        if fluid:dictionary(case/'constant'/region/'boundaryRadiationProperties','".*" {type lookup; emissivity 0.8; absorptivity 0.8; transmissivity 0;}')
        temp={p:'type zeroGradient;' for p in patches}
        for p in interfaces:
            temp[p]='type compressible::turbulentTemperatureRadCoupledMixed; Tnbr T; kappaMethod '+('fluidThermo; qr qr; qrNbr none;' if fluid else 'solidThermo; qr none; qrNbr qr;')+' value uniform 320;'
        for p,value in (('xmin',300),('xmax',320),('zmax',360)):
            if p in temp:temp[p]='type fixedValue; value uniform '+str(value)+';'
        if fluid and open_left and 'xmin' in temp:temp['xmin']='type inletOutlet; inletValue uniform 300; value uniform 300;'
        if separate:
            initial='300' if region=='airLeft' else '340' if region=='airRight' else '320'
        else:
            initial=np.r_[np.full(64,300.),np.full(64,340.)] if fluid else '320'
        field(case,region,'T','0 0 0 1 0 0 0',initial,temp)
        field(case,region,'p','1 -1 -2 0 0 0 0','100000',{p:'type zeroGradient;' for p in patches})
        if not fluid:continue
        dictionary(case/'constant'/region/'turbulenceProperties','simulationType laminar;')
        velocity={p:'type noSlip;' for p in patches}
        if open_left and 'xmin' in velocity:velocity['xmin']='type pressureInletOutletVelocity; value uniform (0 0 0);'
        field(case,region,'U','0 1 -1 0 0 0 0','(0 0 0)',velocity,True)
        pressure={p:'type fixedFluxPressure; value uniform 100000;' for p in patches}
        if open_left and 'xmin' in pressure:pressure['xmin']='type fixedValue; value uniform 100000;'
        field(case,region,'p_rgh','1 -1 -2 0 0 0 0','100000',pressure)
        field(case,region,'alphat','1 -1 -1 0 0 0 0','0',{p:'type calculated; value uniform 0;' for p in patches})
        field(case,region,'IDefault','1 0 -3 0 0 0 0','0',{p:'type greyDiffusiveRadiation; emissivityMode lookup; emissivity uniform 0.8; value uniform 0;' for p in patches})
    return case


def values(path,name='internalField'):
    text=path.read_text();m=re.search(name+r'\s+nonuniform\s+List<\w+>\s+(\d+)\s*\((.*?)\)\s*;',text,re.S)
    if m:return np.fromstring(re.sub(r'[()]',' ',m[2]),sep=' ')
    m=re.search(name+r'\s+uniform\s+([^;]+);',text)
    if not m:raise ValueError('No readable field in '+str(path))
    return np.fromstring(re.sub(r'[()]',' ',m[1]),sep=' ')


def test(output,build):
    if output.exists():raise ValueError('Choose fresh regression output')
    output.mkdir(parents=True)
    started=time.monotonic();cases={}
    for name,separate,opened in [('disconnected',False,False),('native-separated',True,False),('mixed-pressure',False,True),('native-separated-open',True,True)]:
        folder=output/name;folder.mkdir();case=make_case(folder,separate,opened);cases[name]=case
        run(['checkMesh','-allRegions','-allTopology','-allGeometry'],case,folder/'log.checkMesh')
        text=(folder/'log.checkMesh').read_text()
        if text.count('Mesh OK.')!=(3 if separate else 2) or 'Failed ' in text:raise AssertionError('Native strict failed '+name)
        solver='chtMultiRegionSimpleFoam' if separate else str(build/'bin/reviewGridChtMultiRegionSimpleFoam')
        run([solver],case,folder/'log.solver')
        text=(folder/'log.solver').read_text()
        if 'End' not in text or 'FOAM FATAL' in text or 'nan' in text.lower():raise AssertionError('Native solve failed '+name)
        if 'Selecting radiationModel fvDOM' not in text:raise AssertionError('fvDOM was not exercised')
    single=cases['disconnected'];native=cases['native-separated'];diff={}
    for test_name,reference_name in [('disconnected','native-separated'),('mixed-pressure','native-separated-open')]:
        differences={}
        for field_name,tolerance in [('T',2e-3),('p',0.5),('U',1e-5)]:
            a=values(cases[test_name]/'180/air'/field_name)
            b=np.r_[values(cases[reference_name]/'180/airLeft'/field_name),values(cases[reference_name]/'180/airRight'/field_name)]
            if a.size!=b.size:raise AssertionError('Inconsistent native comparison field shape')
            error=float(abs(a-b).max());differences[field_name]=error
            if error>tolerance:raise AssertionError(f'Component overlay differs from independent official native fluids: {test_name}/{field_name} {error}')
        diff[test_name]=differences
    maximum_mass=0.;metadata={}
    for name in ('disconnected','mixed-pressure'):
        folder=cases[name]/'reviewGridComponents'
        metadata[name]=json.loads((folder/'air.json').read_text())
        if len(metadata[name]['components'])!=2:raise AssertionError('Expected two native fluid components')
        expected=2 if name=='disconnected' else 1
        if sum(c['needsPressureReference'] for c in metadata[name]['components'])!=expected:raise AssertionError('Incorrect pressure reference coverage')
        rows=list(csv.DictReader((folder/'air-mass.csv').open()))
        closed=[r for r in rows if r['closedFlux']=='1']
        if not closed:raise AssertionError('No component mass constraints were exercised')
        error=max(abs(float(r['relativeThermoMassError'])) for r in closed);maximum_mass=max(maximum_mass,error)
        if error>1e-10:raise AssertionError('Independent sealed-component mass drift '+str(error))
    temp=values(single/'180/air/T');velocity=values(single/'180/air/U')
    if temp.max()<320 or abs(velocity).max()<1e-9:raise AssertionError('Thermal coupling/buoyancy not exercised')
    result=dict(schemaVersion=1,status='passed',cellsPerCase=192,cases=list(cases),strictNativeRegionChecks=10,
                iterationsPerCase=180,nativeSeparatedMaximumFieldDifferences=diff,maxClosedComponentRelativeMassError=maximum_mass,
                maxVelocityComponent=float(abs(velocity).max()),fluidTemperatureRangeK=[float(temp.min()),float(temp.max())],
                gravity=[0,0,-9.81],radiation='fvDOM',serialOnly=True,wallSeconds=time.monotonic()-started,engineeringAdoption=False)
    result['maximumNativeChildRssBytes']=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss*(1 if sys.platform=='darwin' else 1024)
    (output/'result.json').write_text(json.dumps(result,indent=2));print(json.dumps(result),flush=True)


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--output',type=Path,required=True);p.add_argument('--runtime-build',type=Path,required=True)
    a=p.parse_args();test(a.output,a.runtime_build)
