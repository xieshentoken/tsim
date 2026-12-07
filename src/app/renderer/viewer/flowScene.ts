import vtkPolyData from "@kitware/vtk.js/Common/DataModel/PolyData.js";
import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray.js";
import vtkCellArray from "@kitware/vtk.js/Common/Core/CellArray.js";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor.js";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper.js";
import vtkColorTransferFunction from "@kitware/vtk.js/Rendering/Core/ColorTransferFunction.js";
import vtkScalarBarActor from "@kitware/vtk.js/Rendering/Core/ScalarBarActor.js";
import type { vtkRenderer } from "@kitware/vtk.js/Rendering/Core/Renderer.js";
import type { FlowSliceResult } from "../../shared/flow-slices.ts";
import type { FlowContourScale } from "../../shared/contours.ts";
import { flowProjection, flowRibbon, type FlowProjection } from "./flowRibbon.ts";
import { COLORMAPS } from "../../shared/colormap.ts";

type Own = <T extends {delete():void}>(object:T)=>T;
interface LegendHelper {
	getLastSize():number[]; getBoxSizeByReference():number[]; setBoxPosition(value:number[]):void;
	updateTextureAtlas():unknown; recomputeBarSegments(sizes:unknown):void;
}

/** vtk legends are captured with the scene; two scales keep fixed, distinct sides. */
export function contourLegend(own:Own,lut:ReturnType<typeof vtkColorTransferFunction.newInstance>,label:string,text:string,cssWidth:()=>number,side?:"left"|"right") {
	const bar = own(vtkScalarBarActor.newInstance(side ? {orientation:"vertical"} : {}));
	bar.setScalarsToColors(lut);bar.setAxisLabel(label);bar.setDrawNanAnnotation(false);
	bar.setAxisTextStyle({...bar.getAxisTextStyle(),fontColor:text});bar.setTickTextStyle({...bar.getTickTextStyle(),fontColor:text});
	const autoLayout = bar.getAutoLayout();
	bar.setAutoLayout((helper:LegendHelper)=>{
		const ratio = helper.getLastSize()[0] / Math.max(cssWidth(),1);
		Object.assign(bar.getAxisTextStyle(),{fontSize:13*ratio,fontFamily:"system-ui"});
		Object.assign(bar.getTickTextStyle(),{fontSize:12*ratio,fontFamily:"system-ui"});
		autoLayout(helper);
		if (side) {
			const size = helper.getBoxSizeByReference();size[1] = 1.5;
			helper.setBoxPosition([side === "left" ? -.96 : .96-size[0],-.75]);
			helper.recomputeBarSegments(helper.updateTextureAtlas());
		}
	});
	return bar;
}

export function flowRange(results:FlowSliceResult[],fixed?:[number,number]|null):[number,number] {
	if (fixed) return fixed;
	let lo=Infinity,hi=-Infinity;
	for (const result of results) if (result.rangeMps) {lo=Math.min(lo,result.rangeMps[0]);hi=Math.max(hi,result.rangeMps[1]);}
	if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0,1];
	if (lo === hi) return [Math.max(0,lo-Math.max(Math.abs(lo)*1e-6,1e-6)),hi+Math.max(Math.abs(hi)*1e-6,1e-6)];
	return [lo,hi];
}

/** Paths are plane constrained; the supplied scalar at each vertex remains full velocity magnitude. */
export function drawFlow(renderer:vtkRenderer,own:Own,results:FlowSliceResult[],style:FlowContourScale,range:[number,number],lineWidth:number,element:HTMLElement) {
	const lut = own(vtkColorTransferFunction.newInstance());
	lut.set({discretize:!!style.bands,numberOfValues:style.bands || 256});
	for (const [t,rgb] of COLORMAPS[style.colormap].stops) lut.addRGBPoint(range[0]+(style.reverse ? 1-t : t)*(range[1]-range[0]),...rgb);
	const camera = renderer.getActiveCamera();
	const redraw:Array<(projection:FlowProjection)=>void> = [];
	for (const {streamlines:lines} of results) {
		if (lines.offsets.length < 2) continue;
		const poly = own(vtkPolyData.newInstance());
		const connectivity = own(vtkCellArray.newInstance());poly.setPolys(connectivity);
		const scalars = own(vtkDataArray.newInstance({name:"Speed magnitude (m/s)",values:new Float32Array(),numberOfComponents:1}));
		poly.getPointData().setScalars(scalars);
		redraw.push(projection=>{
			const ribbon=flowRibbon(lines,lineWidth,projection);
			poly.getPoints().setData(ribbon.positions,3);connectivity.setData(ribbon.triangles);scalars.setData(ribbon.speeds,1);poly.modified();
		});
		const mapper = own(vtkMapper.newInstance({interpolateScalarsBeforeMapping:true}));mapper.setInputData(poly);mapper.setLookupTable(lut);mapper.setScalarRange(...range);mapper.setScalarModeToUsePointData();
		const actor = own(vtkActor.newInstance());actor.setMapper(mapper);actor.getProperty().setAmbient(1);actor.getProperty().setDiffuse(0);
		// Screen-width ribbons change world bounds with zoom. Fit the source data instead.
		actor.setUseBounds(false);
		renderer.addActor(actor);
	}
	const update=()=>{const projection=flowProjection(renderer,element.clientWidth,element.clientHeight);redraw.forEach(draw=>draw(projection));};
	update();
	const subscription=camera.onModified(update);
	const observer=new ResizeObserver(()=>{update();renderer.getRenderWindow()?.render();});observer.observe(element);
	own({delete:()=>{subscription.unsubscribe();observer.disconnect();}});
	return lut;
}

/** Include the entire sampled fluid plane when fitting, even if stagnation leaves no paths near its boundary. */
export function includeFlowBounds(results:FlowSliceResult[],visible:readonly number[]):[number,number,number,number,number,number] {
	const bounds:[number,number,number,number,number,number] = [visible[0],visible[1],visible[2],visible[3],visible[4],visible[5]];
	for (const {patch,streamlines} of results) for (const positions of [patch?.positionsMm,streamlines.positionsMm]) if (positions) for (let i=0;i<positions.length;i+=3) for (let a=0;a<3;a++) {
		bounds[2*a]=Math.min(bounds[2*a],positions[i+a]);bounds[2*a+1]=Math.max(bounds[2*a+1],positions[i+a]);
	}
	return bounds;
}
