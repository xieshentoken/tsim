/*
 * Diagnostic serial connected-component pressure adaptation for OpenFOAM v2512.
 * Copyright (C) 2026 ThermalSim contributors.
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * adjustFlux follows the GPL OpenFOAM adjustPhi algorithm, independently for
 * each native face-connected fluid component. No geometric sealing is inferred.
 */
#ifndef reviewGridComponentPressure_H
#define reviewGridComponentPressure_H
#include "regionSplit.H"
#include "inletOutletFvPatchFields.H"
#include <fstream>
#include <iomanip>

class reviewGridComponentPressure
{
    const Foam::fvMesh& mesh_;
    Foam::regionSplit component_;
    Foam::labelList refs_;
    Foam::boolList needReference_, closed_;
    Foam::scalarField initialMass_, referencePressure_;
    std::ofstream massLog_;

public:
    reviewGridComponentPressure
    (
        const Foam::fvMesh& mesh,
        const Foam::volScalarField& rho,
        const Foam::volScalarField& p,
        const Foam::volScalarField& pRgh,
        const Foam::label configuredCell,
        const Foam::scalar configuredPressure
    )
    : mesh_(mesh), component_(mesh, false),
      refs_(component_.nRegions(), -1), needReference_(component_.nRegions(), true),
      closed_(component_.nRegions(), false), initialMass_(component_.nRegions(), 0),
      referencePressure_(component_.nRegions(), 0)
    {
        using namespace Foam;
        if (Pstream::parRun())
            FatalErrorInFunction << "Review-grid component solver currently supports serial execution only" << exit(FatalError);
        labelList counts(component_.nRegions(), 0);
        forAll(component_, celli)
        {
            const label c=component_[celli];
            ++counts[c];
            if (refs_[c]<0) {refs_[c]=celli; referencePressure_[c]=p[celli];}
            initialMass_[c]+=rho[celli]*mesh.V()[celli];
        }
        if (configuredCell>=0)
        {
            if (configuredCell>=mesh.nCells()) FatalErrorInFunction<<"Invalid configured pRefCell"<<exit(FatalError);
            const label c=component_[configuredCell];
            refs_[c]=configuredCell;referencePressure_[c]=configuredPressure;
        }
        forAll(pRgh.boundaryField(), patchi)
        {
            if (pRgh.boundaryField()[patchi].fixesValue())
                for (const label celli:mesh.boundary()[patchi].faceCells()) needReference_[component_[celli]]=false;
        }
        const fileName folder=mesh.time().path()/"reviewGridComponents";
        mkDir(folder);
        std::ofstream metadata((folder/(mesh.name()+".json")).c_str());
        metadata<<std::setprecision(17)<<"{\"schemaVersion\":1,\"method\":\"native-regionSplit-serial\",\"region\":\""<<mesh.name()
            <<"\",\"geometricSealingCertified\":false,\"components\":[";
        forAll(refs_, c)
        {
            if(c) metadata<<',';
            metadata<<"{\"component\":"<<c<<",\"cells\":"<<counts[c]<<",\"referenceCell\":"<<refs_[c]
                <<",\"needsPressureReference\":"<<(needReference_[c]?"true":"false")<<",\"initialMassKg\":"<<initialMass_[c]<<'}';
        }
        metadata<<"]}\n";metadata.close();
        if(!metadata.good()) FatalErrorInFunction<<"Cannot write component provenance"<<exit(FatalError);
        massLog_.open((folder/(mesh.name()+"-mass.csv")).c_str());
        massLog_<<std::setprecision(17)<<"iteration,component,closedFlux,initialMassKg,thermoMassKg,transportMassKg,relativeThermoMassError\n";
        Info<<"reviewGrid: "<<mesh.name()<<" has "<<refs_.size()<<" native components; per-component gauges and closed-flux mass constraints enabled (geometry unaccepted)"<<nl;
    }

    void adjustFlux(Foam::surfaceScalarField& phi, const Foam::volVectorField& U)
    {
        using namespace Foam;
        scalarField massIn(refs_.size(),0),fixedOut(refs_.size(),0),adjustableOut(refs_.size(),0),total(refs_.size(),VSMALL),correction(refs_.size(),1);
        forAll(phi.primitiveField(), facei) total[component_[mesh_.faceOwner()[facei]]]+=mag(phi[facei]);
        auto& boundary=phi.boundaryFieldRef();
        forAll(boundary, patchi)
        {
            const auto& velocity=U.boundaryField()[patchi];const auto& flux=boundary[patchi];
            if(flux.coupled()) continue;
            const bool fixed=velocity.fixesValue()&&!isA<inletOutletFvPatchVectorField>(velocity);
            const auto& cells=mesh_.boundary()[patchi].faceCells();
            forAll(flux, facei)
            {
                const label c=component_[cells[facei]];total[c]+=mag(flux[facei]);
                if(flux[facei]<0) massIn[c]-=flux[facei];
                else if(fixed) fixedOut[c]+=flux[facei];
                else adjustableOut[c]+=flux[facei];
            }
        }
        forAll(refs_,c)
        {
            closed_[c]=false;
            if(!needReference_[c]) continue;
            if(mag(adjustableOut[c])>VSMALL && mag(adjustableOut[c])/total[c]>SMALL)
                correction[c]=(massIn[c]-fixedOut[c])/adjustableOut[c];
            else if(mag(fixedOut[c]-massIn[c])/total[c]>1e-8)
                FatalErrorInFunction<<"Component "<<c<<" has uncorrectable boundary flux: in "<<massIn[c]<<", fixed out "<<fixedOut[c]<<", adjustable out "<<adjustableOut[c]<<exit(FatalError);
            closed_[c]=mag(massIn[c])/total[c]<SMALL && mag(fixedOut[c])/total[c]<SMALL && mag(adjustableOut[c])/total[c]<SMALL;
        }
        forAll(boundary, patchi)
        {
            const auto& velocity=U.boundaryField()[patchi];auto& flux=boundary[patchi];
            if(flux.coupled() || (velocity.fixesValue()&&!isA<inletOutletFvPatchVectorField>(velocity))) continue;
            const auto& cells=mesh_.boundary()[patchi].faceCells();
            forAll(flux, facei) if(flux[facei]>0) flux[facei]*=correction[component_[cells[facei]]];
        }
    }

    void setReferences(Foam::fvScalarMatrix& equation,const Foam::volScalarField& pRgh) const
    {
        forAll(refs_,c) if(needReference_[c]) equation.setReference(refs_[c],pRgh[refs_[c]],true);
    }

    void correctMass(Foam::volScalarField& p,Foam::volScalarField& pRgh,const Foam::volScalarField& rho,
                     const Foam::volScalarField& psi,const Foam::volScalarField& gh) const
    {
        using namespace Foam;
        scalarField psiIntegral(refs_.size(),0),psiPIntegral(refs_.size(),0),shift(refs_.size(),0);
        forAll(component_,celli)
        {
            const label c=component_[celli];
            if(psi[celli]<0) FatalErrorInFunction<<"Negative compressibility in component "<<c<<exit(FatalError);
            psiIntegral[c]+=psi[celli]*mesh_.V()[celli];
            psiPIntegral[c]+=psi[celli]*p[celli]*mesh_.V()[celli];
        }
        forAll(refs_,c) if(closed_[c])
        {
            // A tiny gas pocket is still compressible: use VSMALL rather than
            // applying the upstream whole-domain SMALL to a tiny sub-volume.
            shift[c]=psiIntegral[c]>VSMALL ? (initialMass_[c]-psiPIntegral[c])/psiIntegral[c]
                                          : referencePressure_[c]-p[refs_[c]];
        }
        forAll(component_,celli) p[celli]+=shift[component_[celli]];
        forAll(p.boundaryField(),patchi)
        {
            auto& boundary=p.boundaryFieldRef()[patchi];
            const auto& cells=mesh_.boundary()[patchi].faceCells();
            forAll(boundary,facei) boundary[facei]+=shift[component_[cells[facei]]];
        }
        updateRgh(p,pRgh,rho,gh);
    }

    void updateRgh(const Foam::volScalarField& p,Foam::volScalarField& pRgh,
                   const Foam::volScalarField& rho,const Foam::volScalarField& gh) const
    {
        // The official solver rebuilds p_rgh only in a closed volume. A whole
        // field assignment would overwrite fixed-pressure open boundaries.
        forAll(component_,celli) if(closed_[component_[celli]]) pRgh[celli]=p[celli]-rho[celli]*gh[celli];
        forAll(pRgh.boundaryField(),patchi)
        {
            auto& boundary=pRgh.boundaryFieldRef()[patchi];
            const auto& cells=mesh_.boundary()[patchi].faceCells();
            forAll(boundary,facei) if(closed_[component_[cells[facei]]])
                boundary[facei]=p.boundaryField()[patchi][facei]-rho.boundaryField()[patchi][facei]*gh.boundaryField()[patchi][facei];
        }
    }

    void reportMass(const Foam::volScalarField& thermoRho,const Foam::volScalarField& transportRho)
    {
        using namespace Foam;
        scalarField mass(refs_.size(),0),transport(refs_.size(),0);
        forAll(component_,celli)
        {
            const label c=component_[celli];mass[c]+=thermoRho[celli]*mesh_.V()[celli];transport[c]+=transportRho[celli]*mesh_.V()[celli];
        }
        scalar maximum=0;
        forAll(refs_,c)
        {
            const scalar relative=(mass[c]-initialMass_[c])/max(mag(initialMass_[c]),VSMALL);
            if(closed_[c]) maximum=max(maximum,mag(relative));
            massLog_<<mesh_.time().value()<<','<<c<<','<<closed_[c]<<','<<initialMass_[c]<<','<<mass[c]<<','<<transport[c]<<','<<relative<<'\n';
        }
        massLog_.flush();
        if(!massLog_.good()) FatalErrorInFunction<<"Cannot write per-component mass audit"<<exit(FatalError);
        Info<<"reviewGrid: max closed-component thermodynamic relative mass error "<<maximum<<nl;
    }
};
#endif
