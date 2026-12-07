/** Synthetic sampling outcomes for observable viewer export gating; no solver is invoked. */
function multiSolidFlowView(bundle) {
	const coolant={...structuredClone(bundle.patches[0]),region:"coolant",regionKind:"fluid"};
	const cover={...structuredClone(bundle.patches[0]),region:"cover",regionKind:"solid"};
	bundle.patches.push(coolant,cover);
	return {request:{runId:"flow-multi-solid-fixture",field:"T",display:"surface"},bundle,flowRegions:["coolant"],regionKinds:{plate:"solid",cover:"solid",coolant:"fluid"}};
}
async function sampleFlowSection(request,behavior) {
	if(behavior==="fail-flow")throw new Error("Synthetic flow sampling failure");
	if(behavior==="slowSlices")await new Promise(resolve=>setTimeout(resolve,1200));
	const axis={x:0,y:1,z:2}[request.axis],other=[0,1,2].filter(a=>a!==axis);
	const positionsMm=new Float32Array(9);
	for(let i=0;i<3;i++){positionsMm[i*3+axis]=request.positionMm;positionsMm[i*3+other[0]]=i*5;positionsMm[i*3+other[1]]=5;}
	const streamlines=behavior==="empty-flow"?{positionsMm:new Float32Array(),speedMps:new Float32Array(),offsets:new Uint32Array([0])}:{positionsMm,speedMps:new Float32Array([1,1,1]),offsets:new Uint32Array([0,3])};
	return {request,patch:null,rangeMps:[0,1],streamlines,sampling:{spacingMm:request.spacingMm ?? .625,minSpacingMm:.1,maxSpacingMm:2.5,autoSpacingMm:.625,legacyMaxSpacingMm:30,continuity:request.continuity ?? "standard"}};
}
module.exports={multiSolidFlowView,sampleFlowSection};
