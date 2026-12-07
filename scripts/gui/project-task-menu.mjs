export const projectTaskChoice = page => page.getByRole("button", { name: "Choose project or conversation", exact: true });
export const projectTaskMenu = page => page.getByRole("dialog", { name: "Projects and conversations", exact: true });

export async function createTaskFromMenu(page) {
	const menu = projectTaskMenu(page);
	await projectTaskChoice(page).click();
	await menu.getByRole("button", { name: "New conversation", exact: true }).click();
	await menu.waitFor({ state: "hidden" });
}
