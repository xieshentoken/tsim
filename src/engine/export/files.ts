/** Relative package paths with either a trusted source file or generated content. */
export interface ExportFile {
	path: string;
	source?: string;
	content?: string | Uint8Array;
	executable?: boolean;
}
