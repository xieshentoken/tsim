export interface ProjectDeletePreview {
	project: string;
	name: string;
	projectDirectory: string;
	externalReturns: string[];
	preservedReturns: string[];
	token: string;
}
