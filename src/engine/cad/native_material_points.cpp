// Read each final native region once; emit bounded-batch material query rows.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include <fstream>
#include <iomanip>
using namespace Foam;

int main(int argc, char *argv[])
{
    argList::addOption("regions", "list", "Exact engineering region inventory");
    argList::addOption("output", "file", "NDJSON native centroid and near-boundary queries");
    argList::addOption("metadata", "file", "Actual coverage and batch ranges");
    argList::addOption("batch-size", "integer", "Maximum query rows in one CAD classification batch");
    #include "setRootCase.H"
    #include "createTime.H"
    const wordList names=args.getList<word>("regions");
    const label batchSize=args.getOrDefault<label>("batch-size",50000);
    if(names.empty() || batchSize<1 || batchSize>200000) FatalErrorInFunction<<"Invalid native audit inventory/batch size"<<exit(FatalError);
    std::ofstream rows(args.get<fileName>("output").c_str()), metadata(args.get<fileName>("metadata").c_str());
    rows<<std::setprecision(17);metadata<<"{\"batches\":[";
    label totalCells=0,totalFaces=0,batchPoints=0,firstRow=0,allRows=0;
    bool comma=false;
    auto flushBatch=[&](const word& region)
    {
        if(!batchPoints)return;
        if(comma)metadata<<',';comma=true;
        metadata<<"{\"region\":\""<<region<<"\",\"points\":"<<batchPoints<<",\"firstRow\":"<<firstRow<<",\"lastRow\":"<<allRows<<'}';
        firstRow=allRows;batchPoints=0;
    };
    for(const word& region:names)
    {
        polyMesh mesh(IOobject(region,runTime.constant(),runTime,IOobject::MUST_READ));
        const vectorField& centres=mesh.cellCentres();const vectorField& faces=mesh.faceCentres();
        totalCells+=mesh.nCells();totalFaces+=mesh.nFaces()-mesh.nInternalFaces();
        auto writePoint=[&](const char* kind,label cell,label face,const point& value)
        {
            rows<<"{\"kind\":\""<<kind<<"\",\"region\":\""<<region<<"\",\"cell\":"<<cell;
            if(face>=0)rows<<",\"face\":"<<face;
            rows<<",\"pointMm\":";
            if(mesh.pointInCell(value,cell))rows<<'['<<1000*value.x()<<','<<1000*value.y()<<','<<1000*value.z()<<']';
            else rows<<"null";
            rows<<"}\n";++allRows;++batchPoints;
            if(batchPoints==batchSize)flushBatch(region);
        };
        forAll(centres,cell)writePoint("native-cell-centroid",cell,-1,centres[cell]);
        for(label face=mesh.nInternalFaces();face<mesh.nFaces();++face)
        {
            const label own=mesh.faceOwner()[face];
            writePoint("native-near-boundary",own,face,0.75*centres[own]+0.25*faces[face]);
        }
        flushBatch(region);
        Info<<"Exported native material queries for "<<region<<": "<<mesh.nCells()<<" cells and "<<mesh.nFaces()-mesh.nInternalFaces()<<" boundary faces"<<nl;
    }
    metadata<<"],\"coverage\":{\"totalCells\":"<<totalCells<<",\"checkedCellCentres\":"<<totalCells
        <<",\"omittedCellCentres\":0,\"totalBoundaryFaces\":"<<totalFaces<<",\"checkedNearBoundaryPoints\":"<<totalFaces
        <<",\"omittedNearBoundaryPoints\":0,\"stride\":1}}\n";
    rows.close();metadata.close();
    if(!rows.good()||!metadata.good())FatalErrorInFunction<<"Native material row export failed"<<exit(FatalError);
    return 0;
}
