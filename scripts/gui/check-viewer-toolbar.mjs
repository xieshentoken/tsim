import assert from "node:assert/strict";
import { join } from "node:path";

/** Exercise result pane widths independently of the desktop window and side panels. */
export async function checkViewerToolbar(page, evidence) {
	const viewer = page.locator(".viewer");
	const toolbar = viewer.getByRole("group", { name:"Viewer controls" });
	const original = await viewer.evaluate(el => el.style.maxWidth);
	try {
		for (const width of [885, 660, 480, 360]) {
			await viewer.evaluate((el, value) => { el.style.maxWidth = value + "px"; }, width);
			await page.waitForFunction(value => document.querySelector(".viewer").clientWidth === value, width);
			const layout = await toolbar.evaluate(el => {
				const buttons = Array.from(el.querySelectorAll("button"));
				return {
					width:el.clientWidth, content:el.scrollWidth,
					buttons:buttons.map(button => {
						const { top, height, left, right } = button.getBoundingClientRect();
						return { top, height, left, right, radius:getComputedStyle(button).borderRadius };
					}),
				};
			});
			assert.equal(layout.buttons.length, 13, "all result controls are present");
			const first = layout.buttons[0];
			layout.buttons.forEach((button, index) => {
				assert.equal(button.top, first.top, "controls share one row at " + width);
				assert.equal(button.height, first.height);
				assert.equal(button.radius, "6px");
				if (index) assert.ok(button.left >= layout.buttons[index - 1].right, "no overlaps");
			});
			if (width === 360) {
				for (const name of ["Displayed field", "Edit contours"]) {
					const control = toolbar.getByLabel(name, { exact:true });
					await control.focus();
					const visible = await control.evaluate(el => {
						const bounds = el.getBoundingClientRect();
						const bar = el.closest(".viewer-display").getBoundingClientRect();
						return bounds.left >= bar.left && bounds.right <= bar.right;
					});
					assert.ok(visible, name + " is keyboard reachable on the narrow toolbar");
				}
			} else {
				assert.equal(layout.content, layout.width, "no horizontal scrolling at " + width);
			}
			if (width === 885) await viewer.screenshot({ path:join(evidence, "viewer-toolbar-885.png") });
			if (width === 480) {
				await toolbar.getByRole("button", { name:"Objects", exact:true }).click();
				await page.locator("#viewer-object-menu:popover-open").getByRole("checkbox").first().waitFor();
				await page.keyboard.press("Escape");
				await toolbar.getByRole("combobox", { name:"Colour map", exact:true }).click();
				await page.getByRole("listbox").waitFor();
				await page.keyboard.press("Escape");
			}
		}
	} finally {
		await viewer.evaluate((el, value) => { el.style.maxWidth = value; }, original);
	}
	console.log("ok one toolbar row with equal control heights and radii at 885/660/480/360 px; every control fits at 480 px and above");
}
