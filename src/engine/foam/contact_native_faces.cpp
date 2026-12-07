// Read-only bounded native geometry export for source contact investigations.
// Uses the installed OpenFOAM geometry conventions even for warped/split faces.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include <fstream>
#include <iomanip>
#include <map>
#include <set>
using namespace Foam;

int main(int argc, char *argv[])
{
    argList::addOption("selection", "file", "At most 4096 region face-label rows");
    argList::addOption("output", "file", "Separate NDJSON native geometry output");
    #include "setRootCase.H"
    #include "createTime.H"
    std::ifstream selection(args.get<fileName>("selection").c_str());
    std::map<std::string, std::set<label>> selected;
    std::string region;
    label facei, count=0;
    while(selection >> region >> facei)
    {
        if (++count > 4096 || facei < 0 || word::validate(region) != region)
            FatalErrorInFunction << "Invalid bounded face selection" << exit(FatalError);
        selected[region].insert(facei);
    }
    if (!selection.eof() || !count)
        FatalErrorInFunction << "Cannot read face selection" << exit(FatalError);
    std::ofstream output(args.get<fileName>("output").c_str());
    output << std::setprecision(17);
    auto vectorJson = [&](const vector& value, scalar scale)
    { output << '[' << scale*value.x() << ',' << scale*value.y() << ',' << scale*value.z() << ']'; };
    for (const auto& entry : selected)
    {
        polyMesh mesh(IOobject(word(entry.first), runTime.constant(), runTime, IOobject::MUST_READ));
        const auto& centres=mesh.cellCentres();
        const auto& volumes=mesh.cellVolumes();
        for (const label fi : entry.second)
        {
            if (fi < mesh.nInternalFaces() || fi >= mesh.nFaces())
                FatalErrorInFunction << "Expected a selected native boundary face" << exit(FatalError);
            const label own=mesh.faceOwner()[fi];
            output << "{\"region\":\"" << entry.first << "\",\"face\":" << fi << ",\"ownerCell\":" << own << ",\"cellCentreMm\":";
            vectorJson(centres[own], 1000);
            output << ",\"cellVolumeMm3\":" << 1e9*volumes[own] << ",\"centreMm\":";
            vectorJson(mesh.faceCentres()[fi],1000);
            output << ",\"areaVectorMm2\":";
            vectorJson(mesh.faceAreas()[fi],1e6);
            output << ",\"pointsMm\":[";
            const auto& face=mesh.faces()[fi];
            forAll(face, pi) { if(pi)output << ','; vectorJson(mesh.points()[face[pi]],1000); }
            output << "],\"pointsM\":[";
            forAll(face, pi) { if(pi)output << ','; vectorJson(mesh.points()[face[pi]],1); }
            output << "]}\n";
        }
    }
    output.close();
    if(!output.good())FatalErrorInFunction << "Native geometry export failed" << exit(FatalError);
    return 0;
}
