// Actual mappedPatchBase::distribute addressing, not its optional AMI object.
// Read-only mesh access. Outputs only a bounded diagnostic outside the case.
#include "argList.H"
#include "Time.H"
#include "polyMesh.H"
#include "mappedPatchBase.H"
#include "treeDataFace.H"
#include "indexedOctree.H"
#include "Random.H"
#include <fstream>
#include <sstream>
#include <iomanip>
#include <map>
#include <memory>
#include <unordered_map>
#include <vector>
#include <algorithm>
using namespace Foam;
std::map<std::string,std::vector<label>> requestedSamples;

std::string polygonKey(const polyPatch& patch,label local)
{
    const auto& f=patch[local];const auto& points=patch.points();
    std::vector<std::string> vertices;
    for(const label pi:f)
    {
        std::ostringstream out;out<<std::setprecision(17);
        for(label d=0;d<3;++d)out<<(points[pi][d]==0?0:points[pi][d])<<',';
        vertices.push_back(out.str());
    }
    std::string best;
    for(label start=0;start<f.size();++start)for(const label direction:{-1,1})
    {
        std::string key;
        for(label j=0;j<f.size();++j)key+=vertices[(start+direction*j+f.size()*f.size())%f.size()]+";";
        if(best.empty()||key<best)best=key;
    }
    return best;
}

void measure(const polyMesh& mesh,const polyPatch& src,const polyPatch& dst,std::ostream& output)
{
    const auto& mapping=refCast<const mappedPatchBase>(src);
    const auto& reverse=refCast<const mappedPatchBase>(dst);
    if(mapping.mode()!=mappedPatchBase::NEARESTPATCHFACE||reverse.mode()!=mappedPatchBase::NEARESTPATCHFACE)
        FatalErrorInFunction<<"Expected real nearestPatchFace mode"<<exit(FatalError);
    List<label> forward(dst.size()),backward(src.size());
    forAll(forward,i)forward[i]=i;
    forAll(backward,i)backward[i]=i;
    mapping.distribute(forward);reverse.distribute(backward);
    const auto samples=mapping.samplePoints();
    std::unordered_map<std::string,std::vector<label>> reverseGeometry;
    forAll(dst,i)reverseGeometry[polygonKey(dst,i)].push_back(i);
    label duplicates=0;for(const auto& entry:reverseGeometry)if(entry.second.size()>1)duplicates+=entry.second.size();
    label missingGeometry=0,wrongMap=0,outOfRange=0,roundtrip=0,normalFailures=0,notOnOwnFace=0;
    scalar maxNormalResidual=0,maxCentreDistance=0,maxSampleDistance=0,maxExpectedDistance=0;
    labelList useCount(dst.size(),0);std::vector<label> inspect;
    forAll(src,i)
    {
        const auto found=reverseGeometry.find(polygonKey(src,i));
        const label mapped=forward[i];
        if(mapped<0||mapped>=dst.size()){++outOfRange;continue;}
        ++useCount[mapped];if(backward[mapped]!=i)++roundtrip;
        const scalar actualDistance=dst[mapped].nearestPoint(samples()[i],dst.points()).distance();
        maxSampleDistance=max(maxSampleDistance,mag(actualDistance));
        if(found==reverseGeometry.end()||found->second.size()!=1){++missingGeometry;continue;}
        const label exact=found->second[0];
        if(mapped!=exact){++wrongMap;if(inspect.size()<100)inspect.push_back(i);}
        maxCentreDistance=max(maxCentreDistance,mag(src.faceCentres()[i]-dst.faceCentres()[exact]));
        const scalar residual=mag(src.faceAreas()[i]+dst.faceAreas()[exact])/mag(src.faceAreas()[i]);
        maxNormalResidual=max(maxNormalResidual,residual);if(residual>1e-9)++normalFailures;
        const scalar expectedDistance=mag(dst[exact].nearestPoint(samples()[i],dst.points()).distance());
        maxExpectedDistance=max(maxExpectedDistance,expectedDistance);
        if(mag(src[i].nearestPoint(samples()[i],src.points()).distance())>1e-12)++notOnOwnFace;
    }
    const auto requested=requestedSamples.find(std::string(mesh.name())+"/"+std::string(src.name()));
    if(requested!=requestedSamples.end())for(const label i:requested->second)
    {if(i<0||i>=src.size())FatalErrorInFunction<<"Invalid bounded native sample"<<exit(FatalError);inspect.push_back(i);}
    for(label i=0;i<src.size()&&inspect.size()<420;i+=max(label(1),src.size()/256))inspect.push_back(i);
    Random random(123456);
    treeBoundBox box(treeBoundBox(dst.points(),dst.meshPoints()).extend(random,1e-4,ROOTVSMALL));
    indexedOctree<treeDataFace> tree(treeDataFace(dst.boundaryMesh().mesh(),dst.range()),box,8,10,3.0);
    label ties=0,kernelMismatch=0;scalar maxNearestDistance=0;std::vector<std::string> witnesses,explicitSamples;
    for(const label i:inspect)
    {
        const point sample=samples()[i];const auto nearest=tree.findNearest(sample,box.magSqr());
        if(!nearest.hit()){++kernelMismatch;continue;}
        const scalar distance=mag(dst[nearest.index()].nearestPoint(sample,dst.points()).distance());
        maxNearestDistance=max(maxNearestDistance,distance);
        const auto candidates=tree.findSphere(sample,sqr(distance+1e-12));
        label equallyNear=0;bool mappedIsNearest=false;
        for(const label target:candidates)
        {
            const scalar d=mag(dst[target].nearestPoint(sample,dst.points()).distance());
            if(mag(d-distance)<=1e-12){++equallyNear;if(target==forward[i])mappedIsNearest=true;}
        }
        if(equallyNear>1)++ties;if(!mappedIsNearest)++kernelMismatch;
        if((equallyNear>1||!mappedIsNearest)&&witnesses.size()<12)
        {std::ostringstream w;w<<"{\"face\":"<<i<<",\"mapped\":"<<forward[i]<<",\"treeNearest\":"<<nearest.index()<<",\"ties\":"<<equallyNear<<"}";witnesses.push_back(w.str());}
        if(requested!=requestedSamples.end()&&std::find(requested->second.begin(),requested->second.end(),i)!=requested->second.end())
        {std::ostringstream w;w<<std::setprecision(17)<<"{\"face\":"<<i<<",\"mapped\":"<<forward[i]<<",\"treeNearest\":"<<nearest.index()<<",\"equallyNear\":"<<equallyNear<<",\"nearestDistanceMm\":"<<1000*distance<<"}";explicitSamples.push_back(w.str());}
    }
    label unused=0,multiple=0,maxMultiplicity=0;for(const label n:useCount){if(!n)++unused;if(n>1)++multiple;maxMultiplicity=max(maxMultiplicity,n);}
    output<<"{\"region\":\""<<mesh.name()<<"\",\"patch\":\""<<src.name()<<"\",\"sampleRegion\":\""<<mapping.sampleRegion()<<"\",\"samplePatch\":\""<<mapping.samplePatch()<<"\",\"faces\":"<<src.size()
      <<",\"targetFaces\":"<<dst.size()<<",\"duplicateTargetPolygons\":"<<duplicates<<",\"missingUniqueReciprocalPolygon\":"<<missingGeometry<<",\"wrongExactPolygonMap\":"<<wrongMap<<",\"outOfRange\":"<<outOfRange<<",\"roundtripFailures\":"<<roundtrip
      <<",\"normalFailures\":"<<normalFailures<<",\"maxOppositeAreaVectorResidual\":"<<maxNormalResidual<<",\"maxReciprocalCentreDistanceMm\":"<<1000*maxCentreDistance<<",\"maxMappedSampleDistanceMm\":"<<1000*maxSampleDistance
      <<",\"maxExpectedPolygonDistanceMm\":"<<1000*maxExpectedDistance<<",\"sampleNotOnOwnCentreFanPolygon\":"<<notOnOwnFace<<",\"unusedTargets\":"<<unused<<",\"multiplyUsedTargets\":"<<multiple<<",\"maxTargetMultiplicity\":"<<maxMultiplicity
      <<",\"independentKernelSampleCount\":"<<inspect.size()<<",\"independentKernelMismatch\":"<<kernelMismatch<<",\"tiedSamples\":"<<ties<<",\"tieToleranceMm\":1e-9,\"maxIndependentNearestDistanceMm\":"<<1000*maxNearestDistance<<",\"witnesses\":[";
    for(size_t i=0;i<witnesses.size();++i){if(i)output<<',';output<<witnesses[i];}output<<"],\"explicitSamples\":[";
    for(size_t i=0;i<explicitSamples.size();++i){if(i)output<<',';output<<explicitSamples[i];}output<<"]}";
}

int main(int argc,char *argv[])
{
    argList::addOption("pairs","file","At most two region patch region patch rows");
    argList::addOption("output","file","Separate JSON measurement output");
    argList::addOption("inspect","file","At most64 additional region patch local-face rows");
    #include "setRootCase.H"
    #include "createTime.H"
    if(args.found("inspect"))
    {
        std::ifstream input(args.get<fileName>("inspect").c_str());std::string region,patch;label face,count=0;
        while(input>>region>>patch>>face){if(++count>64)FatalErrorInFunction<<"Explicit sample budget exceeded"<<exit(FatalError);requestedSamples[region+"/"+patch].push_back(face);}
        if(!input.eof())FatalErrorInFunction<<"Invalid explicit face sample inventory"<<exit(FatalError);
    }
    std::ifstream pairs(args.get<fileName>("pairs").c_str());
    std::ofstream output(args.get<fileName>("output").c_str());output<<std::setprecision(17)<<"[";
    std::map<std::string,std::unique_ptr<polyMesh>> meshes;
    auto load=[&](const std::string& name)->polyMesh&{auto& mesh=meshes[name];if(!mesh)mesh.reset(new polyMesh(IOobject(word(name),runTime.constant(),runTime,IOobject::MUST_READ)));return *mesh;};
    std::string a,pa,b,pb;label count=0;
    while(pairs>>a>>pa>>b>>pb)
    {
        if(++count>2)FatalErrorInFunction<<"At most two bounded patch pairs"<<exit(FatalError);
        auto& ma=load(a);auto& mb=load(b);const label ia=ma.boundaryMesh().findPatchID(pa),ib=mb.boundaryMesh().findPatchID(pb);
        if(ia<0||ib<0)FatalErrorInFunction<<"Missing named native patch"<<exit(FatalError);
        if(count>1)output<<',';measure(ma,ma.boundaryMesh()[ia],mb.boundaryMesh()[ib],output);output<<',';measure(mb,mb.boundaryMesh()[ib],ma.boundaryMesh()[ia],output);
    }
    output<<"]\n";output.close();if(!pairs.eof()||!count||!output.good())FatalErrorInFunction<<"Measurement I/O failed"<<exit(FatalError);
    return 0;
}
