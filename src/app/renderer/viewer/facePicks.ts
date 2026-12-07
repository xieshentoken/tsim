/** Picked faces of a geometry preview and the chat message that hands them to the assistant. */
export interface PickedFace {
	bodyIndex: number;
	faceIndex: number;
	part: string;
}

export const faceKey = (f: { bodyIndex: number; faceIndex: number }) => `${f.bodyIndex}:${f.faceIndex}`;

/** The chat message that hands picked faces to the assistant. */
export function facePickMessage(file: string, name: string, faces: PickedFace[], note: string): string {
	const list = faces.map((f) => `{ bodyIndex: ${f.bodyIndex}, faceIndex: ${f.faceIndex} } (${f.part})`).join(", ");
	return `In the 3D viewer I picked ${faces.length} face${faces.length === 1 ? "" : "s"} of ${file} for a face group named "${name}"${note.trim() ? ` (${note.trim()})` : ""}. Please save them with save_face_group using picks ${list}, and tell me what they are.`;
}
