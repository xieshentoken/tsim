const optionsFor = control => control.page().getByRole("listbox").getByRole("option");

export async function chooseOption(control, choice) {
	await control.click();
	const options = optionsFor(control);
	const option = typeof choice === "string" ? options.and(control.page().locator(`[data-value=${JSON.stringify(choice)}]`))
		: choice.label !== undefined ? control.page().getByRole("listbox").getByRole("option", { name: choice.label, exact: true })
			: options.nth(choice.index);
	await option.click();
	await control.page().getByRole("listbox").waitFor({ state: "hidden" });
}

export async function optionsIn(control) {
	await control.click();
	const options = optionsFor(control);
	await options.first().waitFor();
	const items = await options.evaluateAll(items => items.map(item => ({
		value: item.dataset.value, label: item.textContent.trim(),
	})));
	await control.page().keyboard.press("Escape");
	await control.page().getByRole("listbox").waitFor({ state: "hidden" });
	return items;
}
