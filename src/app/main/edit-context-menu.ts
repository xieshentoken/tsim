import { Menu, type BrowserWindow, type ContextMenuParams, type MenuItemConstructorOptions } from "electron";

/** Keep copying in Electron's native selection/clipboard path, including rich text. */
export function editMenuTemplate(params: Pick<ContextMenuParams, "isEditable" | "selectionText" | "editFlags">): MenuItemConstructorOptions[] {
	const flags = params.editFlags;
	if (!params.isEditable) return params.selectionText.length ? [{ role: "copy", enabled: flags.canCopy }] : [];
	return [
		{ role: "undo", enabled: flags.canUndo },
		{ role: "redo", enabled: flags.canRedo },
		{ type: "separator" },
		{ role: "cut", enabled: flags.canCut },
		{ role: "copy", enabled: flags.canCopy },
		{ role: "paste", enabled: flags.canPaste },
		{ type: "separator" },
		{ role: "selectAll", enabled: flags.canSelectAll },
	];
}

export function installEditContextMenu(window: BrowserWindow): void {
	window.webContents.on("context-menu", (event, params) => {
		const template = editMenuTemplate(params);
		if (!template.length || window.isDestroyed()) return;
		event.preventDefault();
		Menu.buildFromTemplate(template).popup({ window, frame: params.frame ?? undefined });
	});
}
