// Compute the full native 2:1 closure before any refinement can exceed budget.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include "hexRef8.H"
#include "cellSet.H"
#include "OSspecific.H"
#include <fstream>

using namespace Foam;
int main(int argc,char* argv[])
{
    argList::addOption("set","word","Requested refinement cellSet");
    argList::addOption("output-set","word","Balanced refinement cellSet");
    argList::addOption("max-cells","count","Mandatory actual cell budget");
    #include "setRootCase.H"
    #include "createTime.H"
    polyMesh mesh(IOobject(polyMesh::defaultRegion,runTime.constant(),runTime,IOobject::MUST_READ));
    const label budget=args.getOrDefault<label>("max-cells",0);
    if(budget<mesh.nCells()) FatalErrorInFunction<<"Actual mesh exceeds the explicit budget"<<exit(FatalError);
    const word input=args.getOrDefault<word>("set","cadDeterminantRefine");
    const word output=args.getOrDefault<word>("output-set","cadBalancedRefine");
    const cellSet requested(mesh,input);
    hexRef8 cutter(mesh);
    const labelList balanced=cutter.consistentRefinement(requested.toc(),true);
    const long long expected=static_cast<long long>(mesh.nCells())+7LL*balanced.size();
    if(expected>budget) FatalErrorInFunction<<"Native 2:1 closure would create "<<expected<<" cells, exceeding "<<budget<<"; no refinement set written"<<exit(FatalError);
    const fileName directory=runTime.path()/mesh.facesInstance()/mesh.meshDir()/"sets";
    mkDir(directory);
    std::ofstream stream((directory/output).c_str());
    stream<<"FoamFile {version 2.0; format ascii; class cellSet; object "<<output<<";}\n"<<balanced.size()<<"\n(\n";
    for(const label celli:balanced) stream<<celli<<'\n';
    stream<<")\n";stream.close();
    if(!stream.good()) FatalErrorInFunction<<"Cannot write balanced refinement set"<<exit(FatalError);
    std::ofstream report((runTime.path()/"native-balanced-refinement.json").c_str());
    report<<"{\"schemaVersion\":1,\"nativeCellsBefore\":"<<mesh.nCells()<<",\"requestedCells\":"<<requested.size()<<",\"balancedRefinementCells\":"<<balanced.size()<<",\"expectedNativeCellsAfter\":"<<expected<<",\"maxCells\":"<<budget<<",\"meshMutated\":false}\n";
    report.close();
    if(!report.good()) FatalErrorInFunction<<"Cannot write refinement preview"<<exit(FatalError);
    Info<<"Native 2:1 closed set "<<balanced.size()<<"; expected cells after refineHexMesh -minSet: "<<expected<<nl;
    return 0;
}
