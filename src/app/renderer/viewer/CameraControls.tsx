import { Icon } from "../ui/Icon.tsx";

export function CameraControls({disabled,parallel,pan,onZoom,onProjection,onPan,onRestore}: {
	disabled:boolean; parallel:boolean; pan:boolean; onZoom:(factor:number)=>void; onProjection:(parallel:boolean)=>void; onPan:(enabled:boolean)=>void; onRestore:()=>void;
}) {
	return <>
		<div className="viewer-control-group" role="group" aria-label="View zoom">
			<button aria-label="Zoom in" title="Zoom in" disabled={disabled} onClick={()=>onZoom(1.2)}><Icon name="plus" size={15} /></button>
			<button aria-label="Zoom out" title="Zoom out" disabled={disabled} onClick={()=>onZoom(1/1.2)}><Icon name="minus" size={15} /></button>
		</div>
		<div className="viewer-control-group" role="group" aria-label="Camera projection">
			<button aria-label="Perspective projection" aria-pressed={!parallel} title="Perspective projection" disabled={disabled} onClick={()=>onProjection(false)}><Icon name="perspective" size={17} /></button>
			<button aria-label="Orthographic projection" aria-pressed={parallel} title="Orthographic projection" disabled={disabled} onClick={()=>onProjection(true)}><Icon name="orthographic" size={17} /></button>
		</div>
		<div className="viewer-control-group" role="group" aria-label="View navigation">
			<button aria-label="Pan model" aria-pressed={pan} title="Pan model · Drag to move, click again to rotate" disabled={disabled} onClick={()=>onPan(!pan)}><Icon name="pan" size={17} /></button>
			<button aria-label="Restore view" title="Restore view · Return to the default camera" disabled={disabled} onClick={onRestore}><Icon name="reset" size={17} /></button>
		</div>
	</>;
}
