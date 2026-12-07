import assert from "node:assert/strict";

/** Exercise the real message renderer through isolated synthetic agent events. */
export async function checkMarkdown(page, capture) {
	await page.evaluate(() => window.__thermalQA.trigger("markdown"));
	if (await page.getByRole("button",{name:"Jump to latest",exact:false}).count()) await page.getByRole("button",{name:"Jump to latest",exact:false}).click();
	await page.locator(".msg-user").last().locator("strong").waitFor();
	assert.equal(await page.locator(".msg-user").last().locator("strong").count(),1);
	assert.equal(await page.locator(".msg-user").last().locator(".katex").count(),1);
	const message=page.locator(".msg-assistant").last();
	await message.getByRole("heading",{name:"Thermal resistance",exact:true}).waitFor();
	assert.ok(await message.locator(".katex").count()>=6);
	assert.equal(await message.locator(".katex-display").count(),3);
	assert.equal(await message.locator(".katex-error").count(),1);
	assert.equal(await message.locator("math").count()>=6,true);
	assert.equal(await message.locator(".markdown-table table").count(),1);
	assert.equal(await message.locator("blockquote").count(),1);
	assert.equal(await message.locator("ol li").count(),2);
	assert.match(await message.locator("pre code").filter({hasText:"not math"}).textContent(),/\\\(not math\\\) and \$not_math\$/);
	assert.equal(await message.locator("pre code").filter({hasText:"indented code"}).textContent(),'literal = "\\(indented code\\)"\n');
	assert.equal(await message.locator("pre .katex").count(),0);
	assert.equal(await message.locator("img,script").count(),0);
	assert.equal(await page.evaluate(()=>window.markdownExecuted),undefined);
	assert.equal(await message.getByRole("link",{name:"unsafe",exact:true}).getAttribute("href"),"");
	assert.equal(await message.getByRole("link",{name:"Reference",exact:true}).getAttribute("target"),"_blank");
	await page.evaluate(()=>document.fonts.ready);
	assert.equal(await page.evaluate(()=>document.fonts.check('16px KaTeX_Main')),true);
	const wide=message.locator(".katex-display").last();
	assert.equal(await wide.evaluate(e=>e.scrollWidth>e.clientWidth),true);
	assert.ok(await page.locator(".chat-log").evaluate(e=>e.scrollWidth<=e.clientWidth+1));
	await message.getByRole("heading",{name:"Thermal resistance",exact:true}).scrollIntoViewIfNeeded();
	await capture("markdown-formulas.png");
	await wide.scrollIntoViewIfNeeded();
	await capture("markdown-math.png");
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"user",text:"Stream an incomplete formula"}));
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"text",delta:"Partial $\\frac{1}{"}));
	if (await page.getByRole("button",{name:"Jump to latest",exact:false}).count()) await page.getByRole("button",{name:"Jump to latest",exact:false}).click();
	const partial = page.getByText("Partial $\\frac{1}{", { exact: true });
	await partial.waitFor();
	assert.equal(await partial.count(),1);
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"text",delta:"2}$ complete."}));
	const completed = page.locator(".msg-assistant").last().filter({ hasText: " complete." });
	await completed.locator(".katex").waitFor();
	assert.equal(await page.locator(".msg-assistant").last().locator(".katex").count(),1);
	await page.evaluate(()=>window.__thermalQA.trigger("agent",{kind:"settled",aborted:false}));
}
