// Bounded convex caps for native 2:1 Cartesian refinement transitions.
// Only shared interior subface centres move. Source CAD and enclosure stay fixed.
// This is a geometric candidate operation; native strict checks remain mandatory.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include "OSspecific.H"
#include "cellZoneMesh.H"
#include <array>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <vector>
#include <fcntl.h>
#include <unistd.h>

using namespace Foam;

int main(int argc, char *argv[])
{
    argList::addOption("rise", "fraction", "Cap rise / square root of native subface area (0.005..0.08)");
    argList::addOption("max-point-shift-mm", "length", "Optional upper bound on any proposed point displacement");
    argList::addOption("cell-labels", "file", "Optional frozen uint8 material labels for actual native volume distortion audit");
    argList::addBoolOption("use-cell-zones", "Audit frozen native material cellZones after inherited-label refinement");
    argList::addOption("max-region-volume-change", "fraction", "Optional rejection threshold for frozen-label relative volume distortion");
    #include "setRootCase.H"
    #include "createTime.H"
    const fileName marker=runTime.path()/"candidate-convex-transition.json";
    if(isFile(marker)) FatalErrorInFunction << "A transition operation was already attempted; use a fresh candidate case" << exit(FatalError);
    polyMesh mesh(IOobject(polyMesh::defaultRegion,runTime.constant(),runTime,IOobject::MUST_READ));
    const scalar rise=args.getOrDefault<scalar>("rise",0.025);
    if(!std::isfinite(rise) || rise<0.005 || rise>0.08) FatalErrorInFunction << "Unsupported cap rise" << exit(FatalError);
    const scalar maxShift=args.getOrDefault<scalar>("max-point-shift-mm",GREAT)/1000;
    const scalar maxVolumeChange=args.getOrDefault<scalar>("max-region-volume-change",GREAT);
    if(!std::isfinite(maxShift) || !std::isfinite(maxVolumeChange) || !(maxShift>0) || !(maxVolumeChange>=0)) FatalErrorInFunction << "Invalid distortion bounds" << exit(FatalError);
    if(args.found("max-region-volume-change") && !args.found("cell-labels") && !args.found("use-cell-zones"))
        FatalErrorInFunction << "A material volume bound requires frozen cell labels" << exit(FatalError);
    if(args.found("cell-labels") && args.found("use-cell-zones")) FatalErrorInFunction << "Choose one frozen material label source" << exit(FatalError);
    std::vector<unsigned char> labels;
    if(args.found("cell-labels"))
    {
        const fileName path=args.get<fileName>("cell-labels");
        std::ifstream stream(path.c_str(),std::ios::binary|std::ios::ate);
        if(!stream.good() || stream.tellg()!=mesh.nCells()) FatalErrorInFunction << "Expected one uint8 material label per cell" << exit(FatalError);
        labels.resize(mesh.nCells()); stream.seekg(0);
        stream.read(reinterpret_cast<char*>(labels.data()),labels.size());
        if(!stream.good()) FatalErrorInFunction << "Cannot read frozen material labels" << exit(FatalError);
    }
    if(args.found("use-cell-zones"))
    {
        if(mesh.cellZones().empty() || mesh.cellZones().size()>256) FatalErrorInFunction<<"Expected complete named native material cellZones"<<exit(FatalError);
        labels.resize(mesh.nCells());bitSet seen(mesh.nCells());
        forAll(mesh.cellZones(),zonei) for(const label celli:mesh.cellZones()[zonei])
        {
            if(seen.test(celli)) FatalErrorInFunction<<"Native material zones overlap"<<exit(FatalError);
            seen.set(celli);labels[celli]=zonei;
        }
        if(static_cast<label>(seen.count())!=mesh.nCells()) FatalErrorInFunction<<"Native material zones lost a cell"<<exit(FatalError);
    }
    std::array<double,256> before{}, after{};
    std::array<label,256> counts{};
    forAll(mesh.cellVolumes(),celli)
    {
        if(!std::isfinite(mesh.cellVolumes()[celli]) || !(mesh.cellVolumes()[celli]>0))
            FatalErrorInFunction << "Original mesh has a nonpositive native volume" << exit(FatalError);
        const label labeli=labels.empty()?0:labels[celli];
        before[labeli]+=mesh.cellVolumes()[celli]; ++counts[labeli];
    }
    const faceList& faces=mesh.faces();
    const vectorField& areas=mesh.faceAreas();
    const labelList& owners=mesh.faceOwner();
    pointField points(mesh.points());
    bitSet fixed(mesh.nPoints()),changed(mesh.nPoints());
    for(label f=mesh.nInternalFaces();f<mesh.nFaces();++f) for(const label p:faces[f]) fixed.set(p);
    label groups=0,unsupported=0;
    scalar maximum=0.,total=0.,maximumInputAxisAngle=0.;
    forAll(mesh.cells(),celli)
    {
        const cell& shell=mesh.cells()[celli];
        if(shell.size()<=6) continue;
        std::array<DynamicList<label>,6> sides;
        for(const label facei:shell)
        {
            const vector normal=(owners[facei]==celli?1.:-1.)*areas[facei];
            const direction axis=findMax(cmptMag(normal));
            if(!(mag(normal)>0)) FatalErrorInFunction<<"Original transition has a zero face normal"<<exit(FatalError);
            maximumInputAxisAngle=max(maximumInputAxisAngle,std::acos(min(scalar(1),mag(normal[axis])/mag(normal)))*180/std::acos(-1.));
            sides[2*axis+(normal[axis]>0)].append(facei);
        }
        for(const auto& side:sides)
        {
            if(side.size()<=1) continue;
            if(side.size()!=4){++unsupported;continue;}
            label centre=-1;
            for(const label pointi:faces[side[0]])
                if(faces[side[1]].found(pointi) && faces[side[2]].found(pointi) && faces[side[3]].found(pointi))
                {
                    if(centre!=-1) FatalErrorInFunction << "Multiple shared transition centres" << exit(FatalError);
                    centre=pointi;
                }
            if(centre<0 || fixed.test(centre)){++unsupported;continue;}
            if(changed.test(centre)) FatalErrorInFunction << "Duplicate coarse/fine transition origin" << exit(FatalError);
            const vector normal=(owners[side[0]]==celli?1.:-1.)*areas[side[0]];
            const scalar area=mag(normal),delta=rise*std::sqrt(area);
            if(!std::isfinite(delta) || !(area>0) || delta>maxShift)
                FatalErrorInFunction << "Proposed transition shift exceeds its finite displacement bound" << exit(FatalError);
            points[centre]+=delta*normal/area;
            changed.set(centre); ++groups; maximum=max(maximum,delta); total+=delta;
        }
    }
    if(unsupported) FatalErrorInFunction << "Unsupported 2:1 transition groups: " << unsupported << "; no mesh written" << exit(FatalError);
    // Reserve the operation before any mutation. An interrupted or rejected
    // attempt cannot be silently repeated on possibly moved native points.
    {
        const int descriptor=::open(marker.c_str(),O_WRONLY|O_CREAT|O_EXCL,0600);
        if(descriptor<0) FatalErrorInFunction << "Cannot exclusively reserve transition operation" << exit(FatalError);
        const char pending[]="{\"schemaVersion\":1,\"status\":\"applying\",\"geometryAccepted\":false}\n";
        const bool written=::write(descriptor,pending,sizeof(pending)-1)==sizeof(pending)-1;
        const bool durable=::fsync(descriptor)==0;
        ::close(descriptor);
        if(!written || !durable) FatalErrorInFunction << "Cannot persist transition reservation" << exit(FatalError);
    }
    mesh.movePoints(points);
    // polyMesh (unlike fvMesh) retains geometry caches after movePoints in
    // v2512. Recompute volumes from the proposed points before the audit.
    mesh.clearGeom();
    scalar maximumVolumeChange=0.;
    forAll(mesh.cellVolumes(),celli)
    {
        const scalar volume=mesh.cellVolumes()[celli];
        if(!std::isfinite(volume) || !(volume>0)) FatalErrorInFunction << "Transition produced a nonpositive native cell volume; no mesh written" << exit(FatalError);
        after[labels.empty()?0:labels[celli]]+=volume;
    }
    for(label labeli=0;labeli<256;++labeli) if(counts[labeli])
        maximumVolumeChange=max(maximumVolumeChange,mag(after[labeli]/before[labeli]-1));
    if(maximumVolumeChange>maxVolumeChange)
        FatalErrorInFunction << "Frozen-material volume distortion exceeds the explicit bound; no mesh written" << exit(FatalError);
    mesh.setInstance(runTime.constant());
    if(!mesh.write()) FatalErrorInFunction << "Failed to write native transition mesh" << exit(FatalError);
    std::ofstream report(marker.c_str(),std::ios::out|std::ios::trunc);
    report<<std::setprecision(17)<<"{\"schemaVersion\":1,\"status\":\"applied\",\"geometryAccepted\":false,\"strictChecksComplete\":false,\"nativeCells\":"<<mesh.nCells()
        <<",\"groups\":"<<groups<<",\"riseAreaLengthFraction\":"<<rise<<",\"maxPointShiftMm\":"<<1000*maximum<<",\"meanPointShiftMm\":"<<1000*total/max(groups,1)
        <<",\"boundaryPointsMoved\":0,\"maxInputFaceAxisDeviationDegrees\":"<<maximumInputAxisAngle<<",\"maximumFrozenLabelVolumeChange\":"<<maximumVolumeChange<<",\"volumeUnit\":\"m3\",\"frozenMaterialVolumes\":[";
    bool comma=false;
    for(label labeli=0;labeli<256;++labeli) if(counts[labeli])
    {
        if(comma) report<<','; comma=true;
        report<<"{\"label\":"<<labeli<<",\"cells\":"<<counts[labeli]<<",\"before\":"<<before[labeli]<<",\"after\":"<<after[labeli]<<",\"relative\":"<<after[labeli]/before[labeli]-1<<'}';
    }
    report<<"]}\n"; report.close();
    if(!report.good()) FatalErrorInFunction << "Cannot finalize transition evidence" << exit(FatalError);
    Info<<"Convex 2:1 caps applied to "<<groups<<" groups; maximum shift mm "<<1000*maximum<<"; native strict verification required"<<nl;
    return 0;
}
