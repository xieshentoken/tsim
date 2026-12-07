/** Presentation widths in CSS pixels; omitted values belong to older saved views. */
export const DEFAULT_FLOW_LINE_WIDTH = .5;
export const LEGACY_FLOW_LINE_WIDTH = 2;
export const FLOW_LINE_WIDTHS: readonly number[] = [.1, .25, ...Array.from({length:24}, (_,index)=>(index+1)/2)];
export function flowLineWidth(value?: number): number { return value ?? LEGACY_FLOW_LINE_WIDTH; }
export function validFlowLineWidth(value: unknown): value is number { return typeof value === "number" && FLOW_LINE_WIDTHS.includes(value); }
