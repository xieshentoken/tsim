type PageAction = "diagnose" | "inspect" | "attach" | "ready" | "send" | "read";

export type AttachmentPageInput = {
	url: string;
	fileName: string;
	id: string;
	requestText?: string;
};

// This fixed Playwright script only uses the selected tab's visible composer and turns.
export function attachmentPageCode(action: PageAction, input: AttachmentPageInput) {
	const { url, fileName, id, requestText } = input;
	const marker = `THERMALSIM-P81-${id}`;
	const prompt = input.requestText ?? [
		`ThermalSim synthetic attachment verification ${marker}.`,
		`Use the Python code environment to find the newly attached ${fileName}.`,
		"Read that exact file to EOF in binary chunks, count every byte and compute SHA-256 with hashlib.",
		"Do not infer the result from metadata or earlier messages. Do not modify or return any file.",
		`After executing the code, reply on one line: ${marker} BYTES=<count> SHA256=<lowercase hex digest>.`,
	].join(" ");
	return String.raw`async (page) => {
		const { action, url, fileName, marker, prompt, previousText } = ${JSON.stringify({ action, url, fileName, marker, prompt,
			previousText: requestText ? `ThermalSim STEP handoff ${id}.` : "ThermalSim synthetic attachment verification THERMALSIM-P81-",
		})};
		const assertTarget = () => {
			const tabs = page.context().pages();
			if (tabs.length !== 1 || tabs[0] !== page || page.url() !== url) throw new Error("P81_TARGET");
		};
		assertTarget();
		if (action === 'diagnose') {
			const result = await page.locator('main textarea, main [contenteditable="true"], main [role="textbox"]').evaluateAll(elements => {
				const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible';
				const attributes = element => ({
					tag: element.tagName.toLowerCase(),
					role: element.getAttribute('role'),
					label: element.getAttribute('aria-label'),
					contentEditable: element.getAttribute('contenteditable'),
					id: element.id || null,
					testId: element.getAttribute('data-testid'),
				});
				return elements.filter(visible).slice(0, 6).map(element => {
					const form = element.closest('form');
					const nearby = form ?? element.closest('[data-testid]')?.parentElement;
					return {
						editor: attributes(element),
						form: form ? attributes(form) : null,
						buttons: nearby ? Array.from(nearby.querySelectorAll('button')).filter(visible).slice(0, 10).map(attributes) : [],
					};
				});
			});
			const turns = await page.locator('article, [data-message-author-role], [data-testid^="conversation-turn-"], [role="article"], [role="listitem"]').evaluateAll(elements =>
				elements.slice(-12).map(element => ({
					tag: element.tagName.toLowerCase(), role: element.getAttribute('role'),
					author: element.getAttribute('data-message-author-role'), turn: element.getAttribute('data-turn'),
					testId: element.getAttribute('data-testid'), hasMessageId: element.hasAttribute('data-message-id'),
				})));
			const headings = await page.locator('h3, h4, [role="heading"]').evaluateAll(elements => {
				return elements.flatMap(element => {
					const text = element.textContent?.trim();
					if (!/^(?:你\s*[說说]|You said|ChatGPT\s*(?:[說说]|said))\s*[:：]?$/i.test(text ?? '')) return [];
					const ancestors = [];
					for (let ancestor = element, level = 0; ancestor && level <= 4; ancestor = ancestor.parentElement, ++level) {
						ancestors.push({
							tag: ancestor.tagName.toLowerCase(), role: ancestor.getAttribute('role'), id: ancestor.id || null,
							dataKeys: ancestor.getAttributeNames().filter(key => key.startsWith('data-')).slice(0, 15),
							author: ancestor.getAttribute('data-message-author-role'), turn: ancestor.getAttribute('data-turn'),
							testId: ancestor.getAttribute('data-testid'), hasMessageId: ancestor.hasAttribute('data-message-id'),
						});
					}
					return [{ heading: text, ancestors }];
				}).slice(-6);
			});
			const landmarks = await page.locator('main, [role="main"], [role="log"]').evaluateAll(elements =>
				elements.slice(0, 8).map(element => ({
					tag: element.tagName.toLowerCase(), role: element.getAttribute('role'), id: element.id || null,
					dataKeys: element.getAttributeNames().filter(key => key.startsWith('data-')).slice(0, 15),
				})));
			const frames = [];
			for (const frame of page.frames().slice(0, 8)) {
				const parsed = new URL(frame.url());
				const address = parsed.origin === new URL(url).origin ? parsed.origin + parsed.pathname : parsed.origin;
				if (parsed.origin !== new URL(url).origin) {
					frames.push({ address, headingCount: null, headings: [] });
					continue;
				}
				const selector = frame.getByRole('heading', { includeHidden: true });
				const headingCount = await selector.count();
				const matched = frame.getByRole('heading', { includeHidden: true, name: /^(?:你\s*[說说]|You said|ChatGPT\s*(?:[說说]|said))\s*[:：]?$/i });
				const accessibilityHeadings = await matched.evaluateAll(elements => elements.slice(-6).map(element => {
					const ancestors = [];
					for (let node = element, level = 0; node && level <= 4; node = node.parentElement ?? node.getRootNode().host ?? null, ++level) {
						ancestors.push({ tag: node.tagName.toLowerCase(), role: node.getAttribute('role'), id: node.id || null,
							dataKeys: node.getAttributeNames().filter(key => key.startsWith('data-')).slice(0, 15),
							author: node.getAttribute('data-message-author-role'), turn: node.getAttribute('data-turn'),
							testId: node.getAttribute('data-testid'), hasMessageId: node.hasAttribute('data-message-id') });
					}
					return ancestors;
				}));
				const mainHeadings = await frame.locator('main h1, main h2, main h3, main h4, main h5, main h6, main [role="heading"]').evaluateAll(elements =>
					elements.slice(0, 8).map(element => {
						const ancestors = [];
						for (let node = element, level = 0; node && level <= 4; node = node.parentElement ?? node.getRootNode().host ?? null, ++level) {
							ancestors.push({ tag: node.tagName.toLowerCase(), role: node.getAttribute('role'), id: node.id || null,
								dataKeys: node.getAttributeNames().filter(key => key.startsWith('data-')).slice(0, 15),
								author: node.getAttribute('data-message-author-role'), turn: node.getAttribute('data-turn'),
								testId: node.getAttribute('data-testid'), hasMessageId: node.hasAttribute('data-message-id') });
						}
						return { text: element.textContent?.trim().slice(0, 100) ?? '', label: element.getAttribute('aria-label'), ancestors };
					}));
				frames.push({ address, headingCount, headings: accessibilityHeadings, mainHeadings });
			}
			const frameElements = await page.locator('iframe').evaluateAll(elements => elements.slice(0, 8).map(element => {
				const src = new URL(element.getAttribute('src') || 'about:blank', location.href);
				return { tag: element.tagName.toLowerCase(), title: element.getAttribute('title'),
					address: src.origin === location.origin ? src.origin + src.pathname : src.origin };
			}));
			assertTarget();
			return { composers: result, turns, headings, landmarks, frames, frameElements };
		}
		const messages = page.locator('main [data-message-author-role]');
		const appShellHeadings = page.locator('main h4[data-conversation-role]');
		const probePrefix = previousText;
		const findTurnPair = (headings, { prompt, marker, fileName, probePrefix, checkPrevious }) => {
			const turns = headings.map(heading => ({
				role: /^(?:你\s*[說说]|You said)\s*[:：]/i.test(heading.textContent?.trim() ?? '') ? 'user' :
					/^ChatGPT\s*(?:[說说]|said)\s*[:：]/i.test(heading.textContent?.trim() ?? '') ? 'assistant' : '',
				heading,
			}));
			const textUntilNext = index => {
				const { heading } = turns[index];
				const next = turns[index + 1]?.heading;
				const wrapper = heading.closest('[data-talvt-turn-state]');
				if (!wrapper) return null;
				const range = document.createRange();
				range.setStartAfter(heading);
				if (next && wrapper.contains(next)) range.setEndBefore(next);
				else range.setEnd(wrapper, wrapper.childNodes.length);
				return range.cloneContents();
			};
			const candidates = turns.flatMap((turn, index) => {
				if (turn.role !== 'user') return [];
				const part = textUntilNext(index);
				if (!part || !part.textContent?.includes(checkPrevious ? probePrefix : prompt)) return [];
				return [{ index, part }];
			});
			if (checkPrevious) return candidates.length > 0;
			if (candidates.length > 1) return { duplicate: true };
			const match = candidates[0];
			if (!match || turns[match.index + 1]?.role !== 'assistant') return null;
			if (!Array.from(match.part.querySelectorAll('span, [title], [aria-label]')).some(node =>
				node.textContent?.trim() === fileName || node.getAttribute('title') === fileName || node.getAttribute('aria-label') === fileName)) return null;
			const reply = textUntilNext(match.index + 1);
			if (!reply) return null;
			const evidence = Array.from(reply.querySelectorAll('p, code, pre, div, span')).flatMap(node => {
				const line = node.textContent?.trim();
				return line?.startsWith(marker + ' BYTES=') && !node.children.length ? [line] : [];
			});
			return { kind: 'pairedHeadings', userIndex: match.index, replyIndex: match.index + 1, evidence };
		};
		const previousProbe = messages.and(page.locator('[data-message-author-role="user"]')).filter({ hasText: probePrefix });
		const stop = page.getByTestId('stop-button').or(page.getByRole('button', { name: /^(Stop generating|Stop response|停止|停止生成|停止回覆|停止回答)$/i }));
		if (action === 'read') {
			const proof = await appShellHeadings.count() ? await appShellHeadings.evaluateAll(findTurnPair,
				{ prompt, marker, fileName, probePrefix, checkPrevious: false }) : await messages.evaluateAll((turns, { prompt, marker, fileName }) => {
				const matches = turns.filter(turn => turn.getAttribute('data-message-author-role') === 'user' && turn.innerText.includes(prompt));
				if (matches.length > 1) return { duplicate: true };
				if (matches.length !== 1) return null;
				const user = matches[0];
				const answer = turns[turns.indexOf(user) + 1];
				if (answer?.getAttribute('data-message-author-role') !== 'assistant') return null;
			const article = user.closest('article, [data-testid^="conversation-turn-"]');
			if (!article || !Array.from(article.querySelectorAll('span, [title], [aria-label]')).some(node =>
				node.textContent?.trim() === fileName || node.getAttribute('title') === fileName || node.getAttribute('aria-label') === fileName)) return null;
				const evidence = answer.innerText.split('\n').map(line => line.trim()).filter(line => line.startsWith(marker + ' BYTES='));
				return { userId: user.getAttribute('data-message-id'), replyId: answer.getAttribute('data-message-id'), evidence };
			}, { prompt, marker, fileName });
			assertTarget();
			if (proof?.duplicate) throw new Error('P81_DUPLICATE');
			return proof && proof.evidence.length === 1 && !await stop.isVisible() ? proof : null;
		}
		const editor = page.locator('#prompt-textarea[contenteditable="true"], textarea#prompt-textarea').or(
			page.getByRole('textbox', { name: /^(Ask ChatGPT|询问 ChatGPT|詢問 ChatGPT)$/i }).and(page.locator('[contenteditable="true"], textarea')));
		await editor.waitFor({ state: 'visible', timeout: 4000 });
		const form = page.locator('form').filter({ has: editor });
		const remove = form.getByRole('button', { name: /^(Remove\b.*|移除.*|删除.*|刪除.*)$/i });
		const card = form.getByText(fileName, { exact: true });
		const submit = form.locator('[data-testid="send-button"], #composer-submit-button').or(
			form.getByRole('button', { name: /^(Send|Send message|发送|发送消息|傳送|傳送訊息)$/i }));
		const assertComposer = async (attachmentCount, expectedText = '') => {
			assertTarget();
			const submitted = await appShellHeadings.count() ? await appShellHeadings.evaluateAll(findTurnPair,
				{ prompt, marker, fileName, probePrefix, checkPrevious: true }) : await previousProbe.count();
			if (await form.count() !== 1 || await stop.isVisible() || submitted) throw new Error('P81_COMPOSER');
			const matches = await editor.evaluate((element, expected) => {
				const normalizeNewlines = value => value.replace(/\r\n?/g, '\n');
				if (element instanceof HTMLTextAreaElement) return normalizeNewlines(element.value) === normalizeNewlines(expected);
				const lines = [''];
				let afterBlock = false;
				let supported = true;
				const isPlaceholder = node => node.nodeType === Node.ELEMENT_NODE && node.tagName === 'BR';
				const visit = node => {
					if (node.nodeType === Node.TEXT_NODE) {
						if (afterBlock) lines.push('');
						afterBlock = false;
						lines[lines.length - 1] += node.textContent;
						return;
					}
					if (node.nodeType !== Node.ELEMENT_NODE || node.getAttribute('contenteditable') === 'false') {
						supported = false;
						return;
					}
					if (node.tagName === 'BR') {
						lines.push('');
						afterBlock = false;
						return;
					}
					const block = node.tagName === 'P' || node.tagName === 'DIV';
					if (!block && !/^(?:SPAN|STRONG|EM|B|I|U|S|CODE)$/.test(node.tagName)) {
						supported = false;
						return;
					}
					if (block) {
						if (afterBlock || lines.at(-1)) lines.push('');
						afterBlock = false;
					}
					if (!(block && node.childNodes.length === 1 && isPlaceholder(node.firstChild))) {
						for (const child of node.childNodes) visit(child);
					}
					if (block) afterBlock = true;
				};
				if (!(element.childNodes.length === 1 && isPlaceholder(element.firstChild))) {
					for (const child of element.childNodes) visit(child);
				}
				// An empty block still contributes a line. Its placeholder BR only keeps the block editable.
				return supported && normalizeNewlines(lines.join('\n')) === normalizeNewlines(expected);
			}, expectedText);
			const selected = await form.locator('input[type="file"]').evaluateAll(inputs => inputs.flatMap(input => Array.from(input.files ?? [], file => file.name)));
			if (!matches) throw new Error('P81_DRAFT_TEXT');
			if (await remove.count() !== attachmentCount || await card.count() !== attachmentCount) throw new Error('P81_DRAFT_CARD');
			if (selected.some(name => attachmentCount === 0 || name !== fileName)) throw new Error('P81_DRAFT_SELECTION');
			assertTarget();
		};
		if (action === 'inspect') {
			await assertComposer(0);
			return { ready: true };
		}
		if (action === 'attach') {
			await assertComposer(0);
			const composerPlus = form.getByTestId('composer-plus-btn').or(form.getByRole('button', { name: /^(Add files and more|Add photos and files|添加文件等内容|新增檔案及更多內容|新增檔案等內容)$/i }));
			await composerPlus.click({ timeout: 4000 });
			const uploadName = /^(Add photos (?:&|and) files(?: Upload from computer)?|Upload files|添加照片和文件(?: 从计算机上传)?|添加照片和檔案|上傳檔案|上传文件|新增相片和檔案|新增相片及檔案)$/i;
			const upload = page.getByRole('menuitem', { name: uploadName }).or(page.getByRole('button', { name: uploadName }));
			await assertComposer(0);
			await upload.click({ timeout: 4000 });
			return null;
		}
		if (action === 'ready') {
			return { ready: await card.count() === 1 && await submit.count() === 1 && await submit.isEnabled() };
		}
		await assertComposer(1);
		if (await submit.count() !== 1 || !await submit.isEnabled()) throw new Error('P81_UPLOAD_PENDING');
		// Insert literal spaces and indentation even on composers that normally collapse whitespace.
		const editable = await editor.elementHandle({ timeout: 4000 });
		const style = await editable.evaluate(element => {
			if (element instanceof HTMLTextAreaElement || ['pre', 'pre-wrap', 'break-spaces'].includes(getComputedStyle(element).whiteSpace)) return null;
			const style = [element.style.getPropertyValue('white-space'), element.style.getPropertyPriority('white-space')];
			element.style.setProperty('white-space', 'pre-wrap', 'important');
			return style;
		});
		try { await editor.fill(prompt, { timeout: 4000 }); }
		finally {
			try {
				if (style) await editable.evaluate((element, [value, priority]) => {
					if (value) element.style.setProperty('white-space', value, priority);
					else element.style.removeProperty('white-space');
				}, style);
			} finally { await editable.dispose(); }
		}
		await assertComposer(1, prompt);
		await submit.click({ timeout: 4000 });
		return { submitted: true };
	}`;
}
