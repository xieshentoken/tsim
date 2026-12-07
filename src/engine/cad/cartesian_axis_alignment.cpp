// Apply verified-source, bounded, separable monotone native grid-plane maps.
// Enclosure bounds and source CAD remain fixed. Classify materials afterwards.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include "OSspecific.H"
#include "SHA1.H"
#include <algorithm>
#include <array>
#include <cmath>
#include <fstream>
#include <iomanip>
#include <sstream>
#include <vector>
#include <fcntl.h>
#include <unistd.h>

using namespace Foam;
int main(int argc,char* argv[])
{
    argList::addOption("map","file","Three axes: axis anchorCount, followed by original/mapped mm pairs");
    argList::addOption("max-axis-shift-mm","length","Mandatory per-axis displacement bound");
    #include "setRootCase.H"
    #include "createTime.H"
    const fileName marker=runTime.path()/"candidate-axis-alignment.json";
    if(isFile(marker)) FatalErrorInFunction<<"Axis alignment already attempted; use a fresh candidate"<<exit(FatalError);
    const scalar limit=args.getOrDefault<scalar>("max-axis-shift-mm",-1);
    if(!std::isfinite(limit) || !(limit>0)) FatalErrorInFunction<<"A positive finite displacement bound is required"<<exit(FatalError);
    std::ifstream file(args.get<fileName>("map").c_str());
    if(!file.good()) FatalErrorInFunction<<"Cannot open source alignment map"<<exit(FatalError);
    std::ostringstream buffer;buffer<<file.rdbuf();const std::string text=buffer.str();std::istringstream input(text);
    std::array<std::vector<double>,3> from,to;
    std::array<double,3> minSlope,maxSlope;
    for(label expected=0;expected<3;++expected)
    {
        label axis,count;
        if(!(input>>axis>>count) || axis!=expected || count<2 || count>1000000) FatalErrorInFunction<<"Invalid alignment axis or anchor count"<<exit(FatalError);
        minSlope[axis]=GREAT;maxSlope[axis]=0;
        for(label i=0;i<count;++i)
        {
            double a,b;
            if(!(input>>a>>b) || !std::isfinite(a) || !std::isfinite(b) || std::abs(b-a)>limit+1e-7) FatalErrorInFunction<<"Invalid or out-of-bound source plane map"<<exit(FatalError);
            if(i)
            {
                if(a<=from[axis].back() || b<=to[axis].back()) FatalErrorInFunction<<"Plane maps must be strictly monotone"<<exit(FatalError);
                const double slope=(b-to[axis].back())/(a-from[axis].back());
                if(slope<.5-1e-10 || slope>1.5+1e-10) FatalErrorInFunction<<"Plane map exceeds declared stretch bounds"<<exit(FatalError);
                minSlope[axis]=std::min(minSlope[axis],slope);maxSlope[axis]=std::max(maxSlope[axis],slope);
            }
            from[axis].push_back(a);to[axis].push_back(b);
        }
        if(std::abs(from[axis].front()-to[axis].front())>1e-8 || std::abs(from[axis].back()-to[axis].back())>1e-8) FatalErrorInFunction<<"Enclosure planes must remain fixed"<<exit(FatalError);
    }
    std::string trailing;
    if(input>>trailing) FatalErrorInFunction<<"Unexpected data after native plane maps"<<exit(FatalError);
    polyMesh mesh(IOobject(polyMesh::defaultRegion,runTime.constant(),runTime,IOobject::MUST_READ));
    pointField points(mesh.points());
    double maximum=0,maximumAxis=0;
    for(point& p:points)
    {
        const point original=p;
        for(label axis=0;axis<3;++axis)
        {
            const double coordinate=1000*p[axis];
            if(coordinate<from[axis].front()-1e-6 || coordinate>from[axis].back()+1e-6) FatalErrorInFunction<<"Native point lies outside the documented enclosure map"<<exit(FatalError);
            const auto found=std::upper_bound(from[axis].begin(),from[axis].end(),coordinate);
            const size_t j=std::min(from[axis].size()-1,std::max(size_t(1),size_t(found-from[axis].begin())));
            const double mapped=to[axis][j-1]+(coordinate-from[axis][j-1])*(to[axis][j]-to[axis][j-1])/(from[axis][j]-from[axis][j-1]);
            maximumAxis=std::max(maximumAxis,std::abs(mapped-coordinate));
            p[axis]=mapped/1000;
        }
        maximum=std::max(maximum,1000*mag(p-original));
    }
    const int fd=::open(marker.c_str(),O_WRONLY|O_CREAT|O_EXCL,0600);
    if(fd<0) FatalErrorInFunction<<"Cannot exclusively reserve axis alignment"<<exit(FatalError);
    const char pending[]="{\"schemaVersion\":1,\"status\":\"applying\",\"geometryAccepted\":false}\n";
    const bool written=::write(fd,pending,sizeof(pending)-1)==sizeof(pending)-1;
    const bool durable=::fsync(fd)==0;::close(fd);
    if(!written || !durable) FatalErrorInFunction<<"Cannot persist alignment reservation"<<exit(FatalError);
    mesh.movePoints(points);mesh.clearGeom();
    for(const scalar volume:mesh.cellVolumes()) if(!std::isfinite(volume) || !(volume>0)) FatalErrorInFunction<<"Alignment produced a nonpositive cell volume; no mesh written"<<exit(FatalError);
    mesh.setInstance(runTime.constant());
    if(!mesh.write()) FatalErrorInFunction<<"Cannot write aligned native mesh"<<exit(FatalError);
    SHA1 mapDigest;mapDigest.append(text);
    std::ofstream report(marker.c_str());
    report<<std::setprecision(17)<<"{\"schemaVersion\":1,\"status\":\"applied\",\"geometryAccepted\":false,\"enclosureBoundsPreserved\":true,\"materialReclassificationRequired\":true,\"nativeCells\":"<<mesh.nCells()
        <<",\"mapSha1\":\""<<mapDigest.digest().str()<<"\",\"maxAxisShiftMm\":"<<maximumAxis<<",\"maxEuclideanShiftMm\":"<<maximum<<",\"axes\":[";
    for(label axis=0;axis<3;++axis)
    {
        if(axis) report<<',';
        report<<"{\"axis\":"<<axis<<",\"anchors\":"<<from[axis].size()<<",\"minStretch\":"<<minSlope[axis]<<",\"maxStretch\":"<<maxSlope[axis]<<'}';
    }
    report<<"]}\n";report.close();
    if(!report.good()) FatalErrorInFunction<<"Cannot finalize native axis evidence"<<exit(FatalError);
    Info<<"Source-plane alignment applied; maximum axis/Euclidean shift mm "<<maximumAxis<<" "<<maximum<<"; material classification and strict checks remain required"<<nl;
    return 0;
}
