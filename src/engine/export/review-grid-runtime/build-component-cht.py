"""Generate/build a named serial diagnostic CHT solver from official v2512.

Usage inside the installed OpenFOAM shell (Linux or macOS):
  python3 build-component-cht.py --openfoam-root "$WM_PROJECT_DIR" --output /tmp/review-cht --build
The generated source retains upstream GPL notices; no installed source is edited.
"""
# SPDX-License-Identifier: GPL-3.0-or-later
import argparse
import hashlib
import json
import shutil
import subprocess
import time
from pathlib import Path

NAME='reviewGridChtMultiRegionSimpleFoam'


def sha(path):
    value=hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda:stream.read(1024*1024),b''):
            value.update(block)
    return value.hexdigest()


def replace(path,old,new):
    text=path.read_text()
    if text.count(old)!=1:
        raise ValueError(f'Unsupported official v2512 source layout in {path.name}: expected one exact patch anchor')
    path.write_text(text.replace(old,new))


def generate(root,output,build):
    if any(c.isspace() for c in str(output.resolve())):
        raise ValueError('wmake build output path must contain no whitespace')
    source=root/'applications/solvers/heatTransfer/chtMultiRegionFoam'
    official=source/'chtMultiRegionSimpleFoam'
    if not (root/'META-INFO/api-info').exists() or '2512' not in (root/'META-INFO/api-info').read_text():
        raise ValueError('Only the official OpenFOAM v2512 source API is supported')
    if output.exists():
        raise ValueError('Choose a fresh output directory; existing generated builds are preserved')
    output.mkdir(parents=True)
    hashes={str(p.relative_to(source)):sha(p) for p in source.rglob('*') if p.is_file() and p.suffix in ('.C','.H')}
    shutil.copytree(source,output/'source')
    solver=output/'source/chtMultiRegionSimpleFoam'
    local=Path(__file__).resolve().parent
    shutil.copy2(local/'componentPressure.H',solver/'componentPressure.H')
    replace(solver/'chtMultiRegionSimpleFoam.C','#include "loopControl.H"','#include "loopControl.H"\n#include "componentPressure.H"')
    replace(solver/'chtMultiRegionSimpleFoam.C','    #define NO_CONTROL','    if (Pstream::parRun()) FatalErrorInFunction << "Diagnostic component solver supports serial execution only" << exit(FatalError);\n\n    #define NO_CONTROL')
    replace(solver/'fluid/createFluidFields.H','List<bool> frozenFlowFluid(fluidRegions.size(), false);',
            'List<bool> frozenFlowFluid(fluidRegions.size(), false);\nPtrList<reviewGridComponentPressure> componentPressureFluid(fluidRegions.size());')
    replace(solver/'fluid/createFluidFields.H','    simpleDict.readIfPresent("frozenFlow", frozenFlowFluid[i]);',
            '    componentPressureFluid.set(i, new reviewGridComponentPressure(fluidRegions[i], rhoFluid[i], thermoFluid[i].p(), p_rghFluid[i], pRefCellFluid[i], pRefValueFluid[i]));\n\n    simpleDict.readIfPresent("frozenFlow", frozenFlowFluid[i]);')
    replace(solver/'fluid/setRegionFluidFields.H','    const label pRefCell = pRefCellFluid[i];\n    const scalar pRefValue = pRefValueFluid[i];',
            '    reviewGridComponentPressure& componentPressure = componentPressureFluid[i];')
    pressure=solver/'fluid/pEqn.H'
    replace(pressure,'    bool closedVolume = adjustPhi(phiHbyA, U, p_rgh);','    componentPressure.adjustFlux(phiHbyA, U);')
    replace(pressure,'    dimensionedScalar compressibility = fvc::domainIntegrate(psi);\n    bool compressible = (compressibility.value() > SMALL);','')
    replace(pressure,'        p_rghEqn.setReference(pRefCell, getRefCellValue(p_rgh, pRefCell));','        componentPressure.setReferences(p_rghEqn, p_rgh);')
    text=pressure.read_text();start=text.index('    // For closed-volume cases adjust the pressure level');end=text.index('    rho = thermo.rho();',start)
    pressure.write_text(text[:start]+'    componentPressure.correctMass(p, p_rgh, rho, psi, gh);\n    // Refresh cached EOS density after changing absolute component pressure.\n    thermo.correct();\n\n'+text[end:])
    replace(pressure,'    rho.relax();','    rho.relax();\n    componentPressure.updateRgh(p, p_rgh, rho, gh);\n    componentPressure.reportMass(thermo.rho(), rho);')
    (solver/'chtMultiRegionSimpleFoam.C').rename(solver/(NAME+'.C'))
    (output/'bin').mkdir()
    (solver/'Make/files').write_text(NAME+'.C\n\nEXE = '+str(output.resolve()/'bin'/NAME)+'\n')
    license_path=root/'COPYING'
    if license_path.exists():
        shutil.copy2(license_path,output/'COPYING')
    result=dict(schemaVersion=1,name=NAME,upstreamApi=2512,license='GPL-3.0-or-later',serialOnly=True,
                officialSourceSha256=hashes,overlaySha256={p.name:sha(p) for p in (local/'componentPressure.H',Path(__file__).resolve())},
                source=str(solver),executable=str(output.resolve()/'bin'/NAME),built=False,geometrySealingCertified=False)
    (output/'build-manifest.json').write_text(json.dumps(result,indent=2))
    if build:
        started=time.monotonic()
        with (output/'log.wmake').open('w') as log:
            subprocess.run(['wmake'],cwd=solver,stdout=log,stderr=subprocess.STDOUT,check=True)
        result.update(built=True,buildSeconds=time.monotonic()-started,executableSha256=sha(output/'bin'/NAME))
        (output/'build-manifest.json').write_text(json.dumps(result,indent=2))
    print(json.dumps({k:result[k] for k in ('name','source','executable','built','serialOnly')}),flush=True)


if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--openfoam-root',type=Path,required=True);p.add_argument('--output',type=Path,required=True);p.add_argument('--build',action='store_true')
    a=p.parse_args();generate(a.openfoam_root,a.output,a.build)
