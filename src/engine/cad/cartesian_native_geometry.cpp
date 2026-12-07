// Native geometry and predicted post-region-split determinant diagnostics.
// This utility does not alter mesh points, topology, materials, or thresholds.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include "primitiveMeshTools.H"
#include "OSspecific.H"
#include "regionSplit.H"
#include "SHA1.H"
#include "cellZoneMesh.H"
#include <array>
#include <fstream>
#include <iomanip>
#include <vector>

using namespace Foam;

int main(int argc, char *argv[])
{
    argList::addOption("output", "file", "Float64 Nx9 cell centre/min/max in mm");
    argList::addOption("volumes", "file", "Float64 N actual native cell volumes in SI m3");
    argList::addOption("cell-labels", "file", "Uint8 N material labels for determinant prediction");
    argList::addOption("determinant-set", "word", "Candidate refinement cellSet name");
    argList::addOption("material-report", "file", "Actual native connectivity and predicted split determinant report");
    argList::addOption("export-zone-labels", "file", "Export complete disjoint native cellZone membership as uint8 labels");
    #include "setRootCase.H"
    #include "createTime.H"
    polyMesh mesh(IOobject(polyMesh::defaultRegion,runTime.constant(),runTime,IOobject::MUST_READ));
    if(args.found("export-zone-labels"))
    {
        if(mesh.cellZones().empty() || mesh.cellZones().size()>256) FatalErrorInFunction<<"Expected one to 256 named native cellZones"<<exit(FatalError);
        std::vector<unsigned char> membership(mesh.nCells());
        bitSet seen(mesh.nCells());
        forAll(mesh.cellZones(),zonei) for(const label celli:mesh.cellZones()[zonei])
        {
            if(seen.test(celli)) FatalErrorInFunction<<"Native material cellZones overlap"<<exit(FatalError);
            seen.set(celli);membership[celli]=zonei;
        }
        if(static_cast<label>(seen.count())!=mesh.nCells()) FatalErrorInFunction<<"Native material cellZones do not cover every cell"<<exit(FatalError);
        const fileName path=args.get<fileName>("export-zone-labels");
        std::ofstream stream(path.c_str(),std::ios::binary);
        stream.write(reinterpret_cast<const char*>(membership.data()),membership.size());stream.close();
        if(!stream.good()) FatalErrorInFunction<<"Cannot export native cellZone labels"<<exit(FatalError);
        Info<<"Exported "<<mesh.nCells()<<" inherited native cellZone labels in zone order "<<mesh.cellZones().names()<<nl;
    }
    SHA1 geometryDigest;
    if (args.found("output") || args.found("cell-labels"))
    {
        std::ofstream stream;
        if(args.found("output"))
        {
            const fileName path=args.get<fileName>("output");
            stream.open(path.c_str(),std::ios::binary);
            if(!stream.good()) FatalErrorInFunction << "Cannot open " << path << exit(FatalError);
        }
        const pointField& points=mesh.points();
        const vectorField& centres=mesh.cellCentres();
        forAll(mesh.cells(),celli)
        {
            scalar lo[3]={GREAT,GREAT,GREAT}, hi[3]={-GREAT,-GREAT,-GREAT};
            for(const label facei:mesh.cells()[celli]) for(const label pointi:mesh.faces()[facei])
                for(label d=0;d<3;++d)
                {
                    lo[d]=min(lo[d],points[pointi][d]); hi[d]=max(hi[d],points[pointi][d]);
                }
            double row[9];
            for(label d=0;d<3;++d){row[d]=1000*centres[celli][d];row[d+3]=1000*lo[d];row[d+6]=1000*hi[d];}
            geometryDigest.append(reinterpret_cast<const char*>(row),sizeof(row));
            if(args.found("output")) stream.write(reinterpret_cast<const char*>(row),sizeof(row));
        }
        if(args.found("output"))
        {
            stream.close();
            if(!stream.good()) FatalErrorInFunction << "Geometry output failed" << exit(FatalError);
            Info<< "Exported " << mesh.nCells() << " cell centre/min/max records in mm" << nl;
        }
    }
    if (args.found("volumes"))
    {
        const fileName path=args.get<fileName>("volumes");
        std::ofstream stream(path.c_str(),std::ios::binary);
        for(const scalar volume:mesh.cellVolumes())
        {
            const double value=volume;
            stream.write(reinterpret_cast<const char*>(&value),sizeof(value));
        }
        stream.close();
        if(!stream.good()) FatalErrorInFunction << "Volume output failed" << exit(FatalError);
        Info<< "Exported " << mesh.nCells() << " actual native volumes in SI m3" << nl;
    }
    if(args.found("cell-labels"))
    {
        const fileName path=args.get<fileName>("cell-labels");
        std::ifstream input(path.c_str(),std::ios::binary|std::ios::ate);
        if(!input.good() || input.tellg()!=mesh.nCells())
            FatalErrorInFunction << "Expected one uint8 material label per native cell" << exit(FatalError);
        std::vector<unsigned char> labels(mesh.nCells());
        input.seekg(0); input.read(reinterpret_cast<char*>(labels.data()),labels.size());
        if(!input.good()) FatalErrorInFunction << "Cannot read material labels" << exit(FatalError);
        bitSet sameRegionFace(mesh.nFaces()),blockedFace(mesh.nFaces());
        forAll(mesh.faceNeighbour(),facei)
            if(labels[mesh.faceOwner()[facei]]==labels[mesh.faceNeighbour()[facei]]) sameRegionFace.set(facei);
            else blockedFace.set(facei);
        for(label facei=mesh.nInternalFaces();facei<mesh.nFaces();++facei) blockedFace.set(facei);
        const tmp<scalarField> determinant=primitiveMeshTools::cellDeterminant(mesh,Vector<label>(1,1,1),mesh.faceAreas(),sameRegionFace);
        const regionSplit regions(mesh,blockedFace,List<labelPair>(),false);
        std::vector<label> componentLabel(regions.nRegions(),-1),componentSize(regions.nRegions(),0);
        std::array<label,256> components{},cellCount{},underdetermined{},largest{};
        std::array<scalar,256> minDet;
        minDet.fill(GREAT);
        std::vector<label> selected;
        scalar minimum=GREAT;
        forAll(determinant(),celli)
        {
            const label labeli=labels[celli],component=regions[celli];
            if(componentLabel[component]<0){componentLabel[component]=labeli;++components[labeli];}
            if(componentLabel[component]!=labeli) FatalErrorInFunction << "Native component crosses a material interface" << exit(FatalError);
            ++cellCount[labeli]; ++componentSize[component];
            minDet[labeli]=min(minDet[labeli],determinant()[celli]);
            minimum=min(minimum,determinant()[celli]);
            if(determinant()[celli] < 1e-3){selected.push_back(celli);++underdetermined[labeli];}
        }
        for(label i=0;i<regions.nRegions();++i) largest[componentLabel[i]]=max(largest[componentLabel[i]],componentSize[i]);
        const word setName=args.getOrDefault<word>("determinant-set","cadDeterminantRefine");
        const fileName folder=runTime.path()/mesh.facesInstance()/mesh.meshDir()/"sets";
        mkDir(folder);
        std::ofstream output((folder/setName).c_str());
        output<<"FoamFile {version 2.0; format ascii; class cellSet; object "<<setName<<";}\n"<<selected.size()<<"\n(\n";
        for(const label celli:selected) output<<celli<<'\n';
        output<<")\n"; output.close();
        if(!output.good()) FatalErrorInFunction << "Cannot write determinant cellSet" << exit(FatalError);
        const fileName reportPath=args.getOrDefault<fileName>("material-report",runTime.path()/"native-material-quality.json");
        SHA1 labelDigest; labelDigest.append(reinterpret_cast<const char*>(labels.data()),labels.size());
        std::ofstream report(reportPath.c_str());
        report<<std::setprecision(17)<<"{\"schemaVersion\":1,\"cells\":"<<mesh.nCells()<<",\"labelsSha1\":\""<<labelDigest.digest().str()
            <<"\",\"geometrySha1\":\""<<geometryDigest.digest().str()<<"\",\"connectivityMethod\":\"native-regionSplit-blocked-material-faces\",\"nativeDeterminantThreshold\":0.001,\"regions\":[";
        bool comma=false;
        for(label labeli=0;labeli<256;++labeli) if(cellCount[labeli])
        {
            if(comma) report<<',';comma=true;
            report<<"{\"label\":"<<labeli<<",\"cells\":"<<cellCount[labeli]<<",\"components\":"<<components[labeli]
                <<",\"largestComponentCells\":"<<largest[labeli]<<",\"minimumPredictedDeterminant\":"<<minDet[labeli]<<",\"underdeterminedCells\":"<<underdetermined[labeli]<<'}';
        }
        report<<"]}\n";report.close();
        if(!report.good()) FatalErrorInFunction << "Cannot write native material quality report" << exit(FatalError);
        Info<< "Predicted post-material-split minimum determinant " << minimum << "; cells below native 0.001: " << selected.size() << nl;
    }
    return 0;
}
