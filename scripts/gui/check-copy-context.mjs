import assert from "node:assert/strict";

/** Real right-click/menu wiring only. OS clipboard actions require separate native UI verification. */
export async function checkCopyContext(page, app, capture, record) {
	await app.evaluate(({ Menu, BrowserWindow }) => {
		const win = BrowserWindow.getAllWindows()[0];
		globalThis.__copyMenuOriginal = Menu.buildFromTemplate;
		globalThis.__copyMenuCount = 0;
		globalThis.__copyContextCount = 0;
		Menu.buildFromTemplate = template => {
			const menu = globalThis.__copyMenuOriginal.call(Menu, template);
			globalThis.__copyMenu = menu;
			globalThis.__copyMenuCount++;
			return menu;
		};
		globalThis.__copyContextObserver = (_event, params) => {
			globalThis.__copyContextCount++;
			globalThis.__copyContext = {
				selectionText: params.selectionText,
				isEditable: params.isEditable,
				editFlags: { ...params.editFlags },
			};
		};
		win.webContents.on("context-menu", globalThis.__copyContextObserver);
	});

	const snapshot = () => app.evaluate(() => ({
		menuCount: globalThis.__copyMenuCount,
		contextCount: globalThis.__copyContextCount,
		context: globalThis.__copyContext,
		items: globalThis.__copyMenu?.items.map(item => ({ role: item.role, enabled: item.enabled, type: item.type })) ?? [],
	}));
	const closeMenu = async () => {
		await app.evaluate(({ BrowserWindow }) => {
			globalThis.__copyMenu?.closePopup(BrowserWindow.getAllWindows()[0]);
		});
	};
	const rightClick = async click => {
		const before = await snapshot();
		await click();
		for (let attempt = 0; attempt < 40; attempt++) {
			const current = await snapshot();
			if (current.contextCount > before.contextCount) return { before, current };
			await page.waitForTimeout(25);
		}
		assert.fail("The renderer right-click did not reach the production context-menu handler.");
	};
	const select = async (locator, start, end) => {
		await locator.scrollIntoViewIfNeeded();
		return locator.evaluate((element, { start, end }) => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			const range = document.createRange();
			range.selectNodeContents(element);
			if (start !== undefined) {
				range.setStart(element.firstChild, start);
				range.setEnd(element.firstChild, end);
			}
			const selection = getSelection();
			selection.removeAllRanges();
			selection.addRange(range);
			const rect = [...range.getClientRects()].find(rect => rect.width > 0 && rect.height > 0);
			if (!rect) throw new Error("The selected chat content has no visible rectangle.");
			return { x: rect.left + Math.min(4, rect.width / 2), y: rect.top + rect.height / 2, text: selection.toString() };
		}, { start, end });
	};
	const selectedCopyMenu = async (locator, start, end) => {
		const selection = await select(locator, start, end);
		const { before, current } = await rightClick(() => page.mouse.click(selection.x, selection.y, { button: "right" }));
		assert.equal(current.menuCount, before.menuCount + 1, JSON.stringify(current.context));
		assert.equal(current.context.isEditable, false);
		assert.equal(current.context.editFlags.canCopy, true);
		assert.ok(current.context.selectionText.trim());
		assert.deepEqual(current.items, [{ role: "copy", enabled: true, type: "normal" }]);
		assert.equal(await page.evaluate(() => getSelection().toString()), selection.text, "Opening the menu must preserve the exact selected range.");
		await closeMenu();
		return { selection, context: current.context };
	};

	try {
		await page.evaluate(async () => {
			await window.__thermalQA.trigger("agent", { kind: "user", text: "只复制选中的中文内容，保留其余对话。" });
			await window.__thermalQA.trigger("agent", { kind: "text", delta: "**Markdown copy**\n\nTemperature is $T = 25 + x$.\n\n```text\ncopy_this_code = 42\n```\n\nSecond paragraph for a selection across blocks." });
			await window.__thermalQA.trigger("agent", { kind: "settled", aborted: false });
		});
		const chinese = page.locator(".msg-user p").last();
		await chinese.waitFor();
		const part = await selectedCopyMenu(chinese, 1, 8);
		assert.equal(part.selection.text, "复制选中的中文");
		assert.equal(part.context.selectionText, part.selection.text);
		const assistant = page.locator(".msg-assistant").last();
		const code = await selectedCopyMenu(assistant.locator("pre code"));
		assert.match(code.selection.text, /copy_this_code = 42/);
		assert.equal(code.context.selectionText.trim(), code.selection.text.trim());
		record("real chat right-clicks expose enabled native Copy and preserve exact Chinese/code selections; OS clipboard copying requires separate native UI verification");

		// Select the visible formula, excluding KaTeX's clipped accessibility layer.
		const formula = await selectedCopyMenu(assistant.locator(".katex-html"));
		assert.match(formula.selection.text, /25/);
		assert.match(formula.context.selectionText, /25/);
		const blocks = await selectedCopyMenu(assistant);
		for (const text of ["Markdown copy", "copy_this_code", "Second paragraph"]) {
			assert.ok(blocks.selection.text.includes(text));
			assert.ok(blocks.context.selectionText.includes(text));
		}
		await capture("chat-copy-selection.png");
		record("rendered formula and multi-block Markdown selections remain intact when the native Copy menu opens");

		const input = page.locator("#assistant-prompt");
		await input.fill("alpha beta");
		await input.evaluate(element => { element.focus(); element.setSelectionRange(0, 5); });
		const selectedInput = await rightClick(() => input.click({ button: "right", position: { x: 18, y: 18 } }));
		assert.equal(selectedInput.current.context.isEditable, true);
		assert.equal(selectedInput.current.context.selectionText, "alpha");
		const flags = selectedInput.current.context.editFlags;
		for (const [role, flag] of [["undo", "canUndo"], ["redo", "canRedo"], ["cut", "canCut"], ["copy", "canCopy"], ["paste", "canPaste"], ["selectall", "canSelectAll"]]) {
			const item = selectedInput.current.items.find(item => item.role?.toLowerCase() === role);
			assert.ok(item, "Missing native input role: " + role);
			assert.equal(item.enabled, flags[flag], "Input role must reflect Chromium's edit flag: " + role);
		}
		assert.equal(flags.canCopy, true);
		assert.equal(flags.canCut, true);
		assert.deepEqual(await input.evaluate(element => [element.selectionStart, element.selectionEnd, element.value]), [0, 5, "alpha beta"]);
		await closeMenu();
		await input.fill("");
		const emptyInput = await rightClick(() => input.click({ button: "right", position: { x: 18, y: 18 } }));
		assert.equal(emptyInput.current.context.isEditable, true);
		assert.equal(emptyInput.current.context.selectionText, "");
		for (const role of ["copy", "cut"]) {
			assert.equal(emptyInput.current.context.editFlags[role === "copy" ? "canCopy" : "canCut"], false);
			assert.equal(emptyInput.current.items.find(item => item.role === role)?.enabled, false);
		}
		await closeMenu();
		record("composer context menus expose standard editing roles and their Copy/Cut flags match selected versus empty input without executing clipboard commands");

		await page.evaluate(() => {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			getSelection().removeAllRanges();
		});
		const bubble = page.locator(".msg-user").last();
		await bubble.scrollIntoViewIfNeeded();
		const empty = await rightClick(() => bubble.click({ button: "right", position: { x: 3, y: 3 } }));
		assert.equal(empty.current.context.selectionText, "");
		assert.equal(empty.current.context.isEditable, false);
		assert.equal(empty.current.menuCount, empty.before.menuCount, "Unselected non-editable content must not create an empty menu.");
		await page.getByRole("button", { name: "Choose project or conversation", exact: true }).click();
		const beforeTasks = await snapshot();
		await page.locator(".task-list li").first().click({ button: "right" });
		const taskMenu = page.getByRole("menu", { name: "Task actions", exact: true });
		await taskMenu.waitFor();
		await taskMenu.getByRole("menuitem", { name: "Rename", exact: true }).waitFor();
		assert.equal((await snapshot()).menuCount, beforeTasks.menuCount);
		await page.keyboard.press("Escape");
		record("unselected chat padding creates no native menu and the task list retains its own Rename/Archive context menu");
	} finally {
		await app.evaluate(({ Menu, BrowserWindow }) => {
			const win = BrowserWindow.getAllWindows()[0];
			globalThis.__copyMenu?.closePopup(win);
			win.webContents.removeListener("context-menu", globalThis.__copyContextObserver);
			Menu.buildFromTemplate = globalThis.__copyMenuOriginal;
			for (const key of ["__copyMenu", "__copyMenuCount", "__copyContext", "__copyContextCount", "__copyContextObserver", "__copyMenuOriginal"]) delete globalThis[key];
		});
	}
}
