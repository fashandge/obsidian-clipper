// @vitest-environment jsdom
import { describe, test, expect, beforeEach } from 'vitest';
import {
	extractClaudeConversation,
	extractClaudeConversationAsync,
	isClaudeConversationUrl,
	shouldOverrideClaudeDefuddle,
} from './claude-conversation-extractor';

const CHAT_URL = 'https://claude.ai/chat/00000000-0000-0000-0000-000000000001';

function userRow(index: number, total: number, bodyHtml: string): string {
	return `
	<div class="shell-turn" data-testid="transcript-row" data-index="${index}" data-rs-index="${index}">
		<article data-transcript-row="true" data-perf-row="human" data-message-count="${total}" data-message-position="${index + 1}">
			<h3 class="sr-only">You said: preview</h3>
			<div data-cds="UserMessage">
				<div data-testid="user-message">${bodyHtml}</div>
				<div data-testid="user-message-actions"><button aria-label="Copy"></button></div>
			</div>
		</article>
	</div>`;
}

function assistantRow(index: number, total: number, innerHtml: string): string {
	return `
	<div class="shell-turn" data-testid="transcript-row" data-index="${index}" data-rs-index="${index}">
		<article data-transcript-row="true" data-perf-row="assistant" data-message-count="${total}" data-message-position="${index + 1}">
			<div data-cds="AssistantMessage" data-testid="assistant-message">
				<h3 class="sr-only">Claude responded: preview</h3>
				<div class="flex flex-col gap-5">${innerHtml}</div>
				<div data-testid="message-actions">
					<button aria-label="Copy"><span data-cds="Icon">\uE056</span></button>
					<button aria-label="Retry"><span data-cds="Icon">\uE0F8</span></button>
				</div>
			</div>
			<div data-testid="paper-finch-chip"><button>Create a doc</button></div>
		</article>
	</div>`;
}

function setClaudePage(title: string, sizerHtml: string): void {
	document.title = title;
	document.body.innerHTML = `
	<nav data-testid="sidebar"><a href="/chat/other">Other chat</a></nav>
	<div data-autoscroll-container="true">
		<div data-testid="transcript-list">
			<div data-rocksteady-sizer="">${sizerHtml}</div>
		</div>
	</div>`;
}

describe('isClaudeConversationUrl', () => {
	test('matches chat and share URLs', () => {
		expect(isClaudeConversationUrl(CHAT_URL)).toBe(true);
		expect(isClaudeConversationUrl('https://claude.ai/share/abc-123-def')).toBe(true);
	});

	test('rejects non-conversation URLs', () => {
		expect(isClaudeConversationUrl('https://claude.ai/')).toBe(false);
		expect(isClaudeConversationUrl('https://claude.ai/new')).toBe(false);
		expect(isClaudeConversationUrl('https://example.com/chat/123')).toBe(false);
	});
});

describe('extractClaudeConversation', () => {
	beforeEach(() => {
		document.body.innerHTML = '';
		document.title = '';
	});

	test('extracts user + multi-block CDS assistant response, strips TurnStatus and converts citations to footnotes', () => {
		const assistantBody = `
			<div data-testid="TurnStatus">正在梳理人形机器人算法的主要研究机构与进展。</div>
			<div data-reply-words="true">
				<div class="standard-markdown"><p>我先查一下英伟达这两天的发布。</p></div>
			</div>
			<div data-testid="TurnStatus">Searched the web, read 2 pages<button><span data-cds="Icon">\uE003</span></button></div>
			<div data-reply-words="true">
				<div class="standard-markdown">
					<p>你说的是英伟达发布的 <strong>SuperSONIC</strong>。</p>
					<ul>
						<li>PI 发布了 π1。 <span data-not-prose="" data-citations=""><span><a href="https://blog.pebblous.ai/post-1"><span class="truncate">PI π1 Stretches Robot Task Horizon</span><span> +2<span data-cds="Icon">\uE015</span></span></a></span></span></li>
						<li>Figure 公开数据最多。 <span data-not-prose="" data-citations=""><span><a href="https://embodiedwire.com/compare" aria-describedby="desc-1"><span class="truncate">embodiedwire</span><span><span data-cds="Icon">\uE015</span></span></a><span id="desc-1" hidden="" aria-label="Robot foundation models compared"></span></span></span></li>
						<li>重复引用同一来源。 <span data-not-prose="" data-citations=""><span><a href="https://embodiedwire.com/compare" aria-describedby="desc-2"><span class="truncate">embodiedwire</span></a><span id="desc-2" hidden="" aria-label="Robot foundation models compared"></span></span></span></li>
					</ul>
					<table><thead><tr><th>任务</th><th>成功率</th></tr></thead><tbody><tr><td>导航</td><td>97%</td></tr></tbody></table>
				</div>
			</div>`;

		setClaudePage(
			'人形机器人算法进展 - Claude',
			userRow(0, 2, '<p class="whitespace-pre-wrap">第一行问题<br>第二行问题</p>') +
			assistantRow(1, 2, assistantBody)
		);

		const result = extractClaudeConversation(document, CHAT_URL);
		expect(result).not.toBeNull();
		expect(result!.title).toBe('人形机器人算法进展');
		expect(result!.site).toBe('Claude');
		expect(result!.extractedContent.messageCount).toBe('2');

		const html = result!.content;
		expect(html).toContain('<strong>You</strong>');
		expect(html).toContain('<strong>Claude</strong>');
		expect(html).toContain('第一行问题<br>第二行问题');
		// Both prose blocks preserved
		expect(html).toContain('我先查一下英伟达这两天的发布。');
		expect(html).toContain('<strong>SuperSONIC</strong>');
		expect(html).toContain('<td>导航</td><td>97%</td>');

		// Citations deduplicated into numbered footnotes with aria-label full titles
		expect(html).toContain('PI 发布了 π1。<sup id="fnref:1"><a href="#fn:1">1</a></sup>');
		expect(html).toContain('Figure 公开数据最多。<sup id="fnref:2"><a href="#fn:2">2</a></sup>');
		expect(html).toContain('重复引用同一来源。<sup id="fnref:2"><a href="#fn:2">2</a></sup>');
		expect(html).toContain('<a href="https://blog.pebblous.ai/post-1">blog.pebblous.ai</a> — PI π1 Stretches Robot Task Horizon');
		expect(html).toContain('<a href="https://embodiedwire.com/compare">embodiedwire.com</a> — Robot foundation models compared');

		// UI chrome & icon glyphs removed
		expect(html).not.toContain('正在梳理人形机器人算法');
		expect(html).not.toContain('Searched the web');
		expect(html).not.toContain('Create a doc');
		expect(html).not.toContain('Other chat');
		expect(html).not.toContain('\uE015');
		expect(html).not.toContain('\uE003');
		expect(html).not.toContain('<button');
	});

	test('handles legacy .font-claude-response markup without transcript-row wrappers', () => {
		document.title = 'Legacy Chat - Claude';
		document.body.innerHTML = `
			<div data-testid="user-message"><p>Hello Claude</p></div>
			<div class="font-claude-response">
				<div class="standard-markdown"><p>Hello human!</p></div>
			</div>`;

		const result = extractClaudeConversation(document, CHAT_URL);
		expect(result).not.toBeNull();
		expect(result!.title).toBe('Legacy Chat');
		expect(result!.extractedContent.messageCount).toBe('2');
		expect(result!.content).toContain('Hello Claude');
		expect(result!.content).toContain('Hello human!');
	});

	test('converts KaTeX math to MathML and strips code block header bars', () => {
		const assistantBody = `
			<div data-reply-words="true"><div class="standard-markdown">
				<p>Formula: <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">E = mc^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">E=mc2</span></span></p>
				<div class="code-wrapper">
					<div><span>python</span><button aria-label="Copy code">Copy</button></div>
					<pre><code class="language-python">print("hi")</code></pre>
				</div>
			</div></div>`;

		setClaudePage(
			'Math and Code - Claude',
			userRow(0, 2, '<p>Show formula and code</p>') + assistantRow(1, 2, assistantBody)
		);

		const result = extractClaudeConversation(document, CHAT_URL);
		expect(result).not.toBeNull();
		expect(result!.content).toContain('data-latex="E = mc^2"');
		expect(result!.content).toContain('<code class="language-python">print("hi")</code>');
		expect(result!.content).not.toContain('>python<');
		expect(result!.content).not.toContain('Copy');
	});

	test('extractClaudeConversationAsync hydrates virtualized off-screen turns and restores scrollTop', async () => {
		// Start scrolled at bottom: row 0 is an unmounted placeholder, row 1 is mounted.
		setClaudePage(
			'Virtualized Chat - Claude',
			'<div class="shell-turn" style="height: 112px;"></div>' +
			assistantRow(1, 2, '<div data-reply-words="true"><div class="standard-markdown"><p>Assistant answer</p></div></div>')
		);

		const scroller = document.querySelector<HTMLElement>('[data-autoscroll-container="true"]')!;
		const sizer = document.querySelector<HTMLElement>('[data-rocksteady-sizer]')!;
		let currentScrollTop = 1200;

		Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });
		Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
		Object.defineProperty(scroller, 'scrollTop', {
			get: () => currentScrollTop,
			set: (v: number) => {
				currentScrollTop = v;
				// Simulate Claude's virtualizer mounting row 0 and unmounting row 1 at top.
				if (v <= 100) {
					sizer.innerHTML =
						userRow(0, 2, '<p>User prompt at top</p>') +
						'<div class="shell-turn" style="height: 1200px;"></div>';
				}
			},
			configurable: true,
		});
		scroller.scrollTo = ((opts?: ScrollToOptions | number) => {
			if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
				scroller.scrollTop = opts.top;
			}
		}) as typeof scroller.scrollTo;

		const result = await extractClaudeConversationAsync(document, CHAT_URL);
		expect(result).not.toBeNull();
		expect(result!.extractedContent.messageCount).toBe('2');
		expect(result!.content).toContain('User prompt at top');
		expect(result!.content).toContain('Assistant answer');
		// Order preserved: user prompt before assistant answer
		expect(result!.content.indexOf('User prompt at top')).toBeLessThan(result!.content.indexOf('Assistant answer'));
		// Original scroll position restored
		expect(currentScrollTop).toBe(1200);
	});
});

describe('shouldOverrideClaudeDefuddle', () => {
	test('overrides when defuddle skipped assistant messages or fell back to generic', () => {
		const extracted = {
			content: '<div class="message">You</div><hr><div class="message">Claude</div>',
			title: 'Test',
			site: 'Claude',
			description: 'Claude conversation with 2 messages',
			wordCount: 500,
			extractedContent: { messageCount: '2' },
		};

		expect(shouldOverrideClaudeDefuddle(extracted, {})).toBe(true);
		expect(shouldOverrideClaudeDefuddle(extracted, {
			extractorType: 'claude',
			wordCount: 105,
			variables: { messageCount: '1' },
		})).toBe(true);
		expect(shouldOverrideClaudeDefuddle(extracted, {
			extractorType: 'claude',
			wordCount: 0,
			variables: { messageCount: '0' },
		})).toBe(true);
		expect(shouldOverrideClaudeDefuddle(extracted, {
			extractorType: 'claude',
			wordCount: 495,
			content: '<p>already complete</p>',
			variables: { messageCount: '2' },
		})).toBe(false);
	});
});
