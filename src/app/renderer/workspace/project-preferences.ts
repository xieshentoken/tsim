const chatProjectKeys = ["thermal.chat.draft.v1.", "thermal.chat.position.v1.", "thermal.chat.bookmarks.v1."];

export function removeProjectPreferences(project: string, storage = localStorage): void {
	const taskPrefixes = chatProjectKeys.map(prefix => `${prefix}${project}:`);
	const section = `thermal.project-section.v1.${project}`;
	for (let index = storage.length - 1; index >= 0; index--) {
		const key = storage.key(index);
		if (key && (key === section || taskPrefixes.some(prefix => key.startsWith(prefix)))) storage.removeItem(key);
	}
}
