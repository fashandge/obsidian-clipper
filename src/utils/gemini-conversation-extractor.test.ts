// @vitest-environment jsdom
import { describe, test, expect, beforeEach } from 'vitest';
import {
	extractGeminiConversation,
	extractGeminiTitle,
	isGeminiConversationUrl,
} from './gemini-conversation-extractor';

const APP_URL = 'https://gemini.google.com/app/0123456789abcdef?canvas-id=im_0123456789abcdef';

function setGeminiPage(title: string, sidebarHtml: string, conversationHtml: string): void {
	document.title = title;
	document.body.innerHTML = `
	<nav>
		<span class="title-text gds-body-s">Agent</span>
		<span class="title-text gds-body-s">New chat</span>
		<conversations-list>${sidebarHtml}</conversations-list>
	</nav>
	<main>${conversationHtml}</main>`;
}

describe('isGeminiConversationUrl', () => {
	test('matches app, multi-account, share, and gem URLs', () => {
		expect(isGeminiConversationUrl(APP_URL)).toBe(true);
		expect(isGeminiConversationUrl('https://gemini.google.com/u/1/app/abcdef0123456789')).toBe(true);
		expect(isGeminiConversationUrl('https://gemini.google.com/share/fedcba9876543210')).toBe(true);
		expect(isGeminiConversationUrl('https://gemini.google.com/gem/coding-partner/abc123')).toBe(true);
	});

	test('rejects non-Gemini URLs', () => {
		expect(isGeminiConversationUrl('https://google.com/app/123')).toBe(false);
		expect(isGeminiConversationUrl('https://gemini.google.com/extensions')).toBe(false);
	});
});

describe('extractGeminiTitle', () => {
	beforeEach(() => {
		document.body.innerHTML = '';
		document.title = '';
	});

	test('strips "- Google Gemini" suffix from document.title instead of falling back to sidebar "Agent"', () => {
		setGeminiPage('人形机器人算法现状 - Google Gemini', '', '');
		expect(extractGeminiTitle(document)).toBe('人形机器人算法现状');
	});

	test('strips invisible LTR mark and falls back to active sidebar conversation when document.title is generic', () => {
		setGeminiPage(
			'\u200EGoogle Gemini',
			'<a aria-current="page"><span class="title-text gds-emphasized-body-s">人形机器人算法现状</span></a>',
			''
		);
		expect(extractGeminiTitle(document)).toBe('人形机器人算法现状');
	});

	test('returns "Google Gemini" placeholder when neither document.title nor active sidebar has a real title', () => {
		setGeminiPage('Google Gemini', '<a href="/app/other"><span class="title-text">Other chat</span></a>', '');
		expect(extractGeminiTitle(document)).toBe('Google Gemini');
	});
});

describe('extractGeminiConversation', () => {
	beforeEach(() => {
		document.body.innerHTML = '';
		document.title = '';
	});

	test('extracts clean title, removes screen-reader You said heading and source chips, preserves math and YouTube video links', () => {
		const convHtml = `
		<div class="conversation-container">
			<user-query>
				<div class="query-text gds-body-l">
					<h5 class="cdk-visually-hidden screen-reader-user-query-label">You said 人形机器人方面这个算法…</h5>
					<p class="query-text-line">人形机器人方面最领先的机构是哪些？</p>
					<p class="query-text-line">泛化还是大问题吗？</p>
				</div>
			</user-query>
			<model-response>
				<div class="model-response-text">
					<div class="markdown">
						<p>Physical Intelligence (<span class="math-inline" data-math="\\pi"><span class="katex"><span class="katex-html" aria-hidden="true">π</span></span></span>) 领跑。<source-footnote><sup></sup></source-footnote><sources-carousel-inline><source-inline-chip></source-inline-chip></sources-carousel-inline></p>
						<div class="source-inline-chip-container hide-from-message-actions"><button aria-label="View source details">Emergent+ 1</button></div>
						<table-block><div class="table-content"><table><thead><tr><th>公司</th><th>模型</th></tr></thead><tbody><tr><td>NVIDIA</td><td>SuperSONIC</td></tr></tbody></table></div><div class="table-footer"><button>Export to Sheets</button></div></table-block>
						<p>下面的演示视频直观展示了步态。</p>
						<div class="attachment-container">
							<response-element>
								<base-carousel>
									<div class="base-video-card" aria-label="Play video: NVIDIA SuperSONIC drives a Unitree G1, 0:27">
										<div class="base-video-thumbnail" style="background-image: url(&quot;https://i.ytimg.com/vi/0fU3Tt-8F4U/maxresdefault.jpg&quot;);"></div>
										<div class="base-video-timestamp-badge"> 0:27 </div>
										<div class="base-video-title"> NVIDIA SuperSONIC drives a Unitree G1 </div>
										<div class="base-video-subtitle">
											<span class="base-video-platform-name">YouTube</span>
											<span class="base-video-creator-name">Humanoid News</span>
										</div>
									</div>
								</base-carousel>
							</response-element>
						</div>
					</div>
				</div>
			</model-response>
		</div>`;

		setGeminiPage('人形机器人算法现状 - Google Gemini', '', convHtml);

		const result = extractGeminiConversation(document, APP_URL);
		expect(result).not.toBeNull();
		expect(result!.title).toBe('人形机器人算法现状');
		expect(result!.site).toBe('Gemini');
		expect(result!.extractedContent.messageCount).toBe('2');

		const html = result!.content;
		expect(html).toContain('<strong>You</strong>');
		expect(html).toContain('<strong>Gemini</strong>');
		expect(html).toContain('人形机器人方面最领先的机构是哪些？');
		expect(html).toContain('泛化还是大问题吗？');
		// Duplicate sr-only You said heading removed
		expect(html).not.toContain('You said');
		// Source chip UI chrome removed
		expect(html).not.toContain('Emergent+ 1');
		expect(html).not.toContain('Export to Sheets');
		expect(html).not.toContain('<button');
		// Math converted to MathML with data-latex
		expect(html).toContain('data-latex="\\pi"');
		// Table preserved
		expect(html).toContain('<td>NVIDIA</td><td>SuperSONIC</td>');
		// Video card turned into YouTube link
		expect(html).toContain('href="https://www.youtube.com/watch?v=0fU3Tt-8F4U"');
		expect(html).toContain('NVIDIA SuperSONIC drives a Unitree G1');
		expect(html).toContain('YouTube · Humanoid News, 0:27');
	});

	test('keeps browse-item footnotes when present', () => {
		const convHtml = `
		<div class="conversation-container">
			<user-query><div class="query-text"><p>Question</p></div></user-query>
			<model-response><div class="model-response-text"><div class="markdown"><p>Answer</p></div></div></model-response>
		</div>
		<browse-item><a href="https://example.com/report"><span class="domain">example.com</span><span class="title">Report Title</span></a></browse-item>`;

		setGeminiPage('Research Report - Google Gemini', '', convHtml);
		const result = extractGeminiConversation(document, APP_URL);
		expect(result).not.toBeNull();
		expect(result!.content).toContain('<div id="footnotes">');
		expect(result!.content).toContain('https://example.com/report');
		expect(result!.content).toContain('example.com: Report Title');
	});

	test('returns null when no conversation turns exist', () => {
		setGeminiPage('Google Gemini', '', '<main><p>Welcome to Gemini</p></main>');
		expect(extractGeminiConversation(document, APP_URL)).toBeNull();
	});
});
