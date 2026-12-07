import assert from "node:assert/strict";

const railFor=page=>page.getByRole("navigation",{name:"Conversation timeline",exact:true});
const cardFor=page=>page.getByRole("dialog",{name:"History preview",exact:true});
const settled=page=>page.waitForFunction(()=>document.querySelector('.history-preview')?.matches(':popover-open') && getComputedStyle(document.querySelector('.history-preview')).opacity==='1');

export async function checkHistoryRail(page,capture,record) {
 await page.evaluate(()=>window.__thermalQA.trigger("seed-history-rail"));await page.reload();
 const rail=railFor(page),card=cardFor(page),ticks=rail.getByRole("button");await rail.waitFor();
 await page.mouse.move(700,500);
 const box=await rail.boundingBox(),log=await page.locator('.chat-log').boundingBox();
 assert.equal(await ticks.count(),16);
 assert.equal(box.height,160);
 assert.ok(Math.abs(box.y+box.height/2-(log.y+log.height/2))<2);
 assert.equal(await rail.locator('[title]').count(),0,'No native tooltip should compete with the turn preview');
 assert.equal(await ticks.first().locator('span').evaluate(e=>e.getBoundingClientRect().width),6);
 await capture('history-rail-idle.png');
 await ticks.nth(6).hover();await settled(page);
 await card.getByText(/^Response 6\./).waitFor();
 assert.match(await card.locator('strong').textContent(),/Thermal question 6/);
 assert.equal(await card.locator('a').count(),0);
 assert.doesNotMatch(await card.innerText(),/Tool output|\*\*/);
 await page.waitForFunction(()=>document.querySelectorAll('.history-rail button span')[6].getBoundingClientRect().width>25);
 const widths=await ticks.locator('span').evaluateAll(xs=>xs.map(e=>e.getBoundingClientRect().width));
 assert.ok(widths[6]>widths[5] && widths[5]>widths[4] && widths[4]>widths[2]);
 await capture('history-rail-hover.png');
 const firstTop=(await card.boundingBox()).y;
 await ticks.nth(10).hover();await card.getByText(/^Response 10\./).waitFor();
 await page.waitForFunction(top=>document.querySelector('.history-preview').getBoundingClientRect().top>top+20,firstTop);
 await card.locator('.history-preview-answer').hover();
 await card.getByRole('button',{name:'Bookmark question',exact:true}).click();
 assert.equal(await card.getByRole('button',{name:'Remove bookmark',exact:true}).getAttribute('aria-pressed'),'true');
 assert.equal(await rail.locator('[data-bookmarked]').count(),1);
 await page.mouse.move(700,500);await card.waitFor({state:'hidden'});
 await page.reload();await rail.waitFor();assert.equal(await rail.locator('[data-bookmarked]').count(),1);
 await ticks.nth(10).hover();await settled(page);
 await card.getByRole('button',{name:'Remove bookmark',exact:true}).click();
 await card.getByRole('button',{name:/^Jump to question:/}).click();
 await card.waitFor({state:'hidden'});
 const question=page.locator('[data-chat-index="30"]');
 await page.waitForFunction(()=>Math.abs(document.querySelector('[data-chat-index="30"]').getBoundingClientRect().top-document.querySelector('.chat-log').getBoundingClientRect().top)<2);
 assert.match(await question.textContent(),/Thermal question 10/);
 await rail.focus();await page.keyboard.press('Home');await settled(page);
 await card.getByText(/^Response 0\./).waitFor();
 await page.keyboard.press('ArrowDown');await card.getByText(/^Response 1\./).waitFor();
 await page.keyboard.press('Tab');assert.equal(await card.locator('.history-preview-jump').evaluate(e=>e===document.activeElement),true);
 await page.keyboard.press('Escape');await card.waitFor({state:'hidden'});
 assert.equal(await rail.evaluate(e=>e===document.activeElement),true);
 await page.mouse.move(700,500);await ticks.last().hover();await card.getByText('No assistant reply yet.',{exact:true}).waitFor();
 await page.emulateMedia({reducedMotion:'reduce'});
 assert.equal(await ticks.first().locator('span').evaluate(e=>getComputedStyle(e).transitionDuration),'0s');
 assert.equal(await card.evaluate(e=>getComputedStyle(e).transitionDuration),'0s');
 await page.mouse.move(700,500);await card.waitFor({state:'hidden'});
 await page.emulateMedia({reducedMotion:'no-preference'});
 await page.setViewportSize({width:800,height:760});await page.getByRole('button',{name:'Show assistant',exact:true}).click();
 await ticks.nth(4).hover();await settled(page);
 const narrow=await page.locator('.chat-log').boundingBox(),preview=await card.boundingBox();
 assert.ok(preview.x>=narrow.x && preview.x+preview.width<=narrow.x+narrow.width);
 assert.ok(preview.y>=narrow.y && preview.y+preview.height<=narrow.y+narrow.height);
 await capture('history-rail-compact.png');
 await page.mouse.move(700,500);await card.waitFor({state:'hidden'});await page.setViewportSize({width:1440,height:868});
 record('conversation rail matches the reference: centered compact marks, proximity expansion, moving question/answer card, hover bridge, bookmark, click/keyboard jump, dismissal, narrow layout and reduced motion');
}

export async function checkLongHistoryRail(page,capture,record) {
 const rail=railFor(page),card=cardFor(page);
 assert.ok(await rail.getByRole('button').count()<=60);
 await rail.getByRole('button').last().hover();await settled(page);
 assert.equal(await card.locator('strong').textContent(),'Question 0599');
 await page.mouse.move(700,500);await card.waitFor({state:'hidden'});
 await rail.focus();await page.keyboard.press('Home');await page.keyboard.press('ArrowDown');await settled(page);
 assert.equal(await card.locator('strong').textContent(),'Question 0001');
 await page.keyboard.press('Enter');await card.waitFor({state:'hidden'});await page.locator('.chat-log').getByText('Question 0001',{exact:true}).waitFor();
 assert.ok(await page.locator('[data-chat-index]').count()<=100);
 await capture('history-rail-long-jump.png');
 await page.getByRole('button',{name:'Jump to latest',exact:false}).click();await page.locator('.chat-log').getByText('Question 0599',{exact:true}).waitFor();
 record('600-turn rail includes the newest turn and reaches unsampled turns by keyboard while message rendering remains bounded');
}
