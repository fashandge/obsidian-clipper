// @vitest-environment jsdom
import { describe, test, expect, beforeEach, vi } from 'vitest';
import Defuddle from 'defuddle';
import { extractXPost } from './x-post-extractor';

const AUTHOR = 'mainauthor';
const MAIN_ID = '2135821781680509089';
const statusUrl = (id: string) => `https://x.com/${AUTHOR}/status/${id}`;
const LIMITS = { replyBudgetMs: 8000, threadBudgetMs: 20000, idleEndMs: 100 };

interface FakePost { id: string; handle: string; text: string; full?: string; ad?: boolean }

let sweepXConversation: typeof import('./x-conversation-sweep').sweepXConversation;
let scrollY = 0;

function postCell(post: FakePost, expanded: boolean): string {
	const time = post.ad ? '' : `<a href="/${post.handle}/status/${post.id}"><time datetime="2026-12-23T16:00:00.000Z">4h</time></a>`;
	const more = post.full && !expanded ? '<button data-testid="tweet-text-show-more-link">Show more</button>' : '';
	return `<div data-testid="cellInnerDiv"><article data-testid="tweet" data-post="${post.id}">
		<div data-testid="User-Name"><a href="/${post.handle}">${post.handle} name</a><a href="/${post.handle}">@${post.handle}</a>${time}</div>
		<div data-testid="tweetText"><span>${expanded && post.full ? post.full : post.text}</span></div>${more}
	</article></div>`;
}

const GAP = '<div data-testid="cellInnerDiv"></div>';

/** A page that mounts only `windowSize` cells around the scroll position. */
function virtualizedPage(cells: (FakePost | string)[], windowSize = 4): void {
	const expanded = new Set<string>();
	const cellHeight = 200;
	document.body.innerHTML = '<div data-testid="primaryColumn"><section><div id="list"></div></section></div>';
	const list = document.getElementById('list')!;
	const maxScroll = Math.max(0, cells.length * cellHeight - 600);
	const render = () => {
		const first = Math.floor(scrollY / cellHeight);
		list.innerHTML = cells.slice(first, first + windowSize)
			.map(cell => typeof cell === 'string' ? cell : postCell(cell, expanded.has(cell.id))).join('');
		list.querySelectorAll('button').forEach(button => button.addEventListener('click', () => {
			expanded.add(button.closest('article')!.getAttribute('data-post')!);
			render();
		}));
	};
	const scrollTo = (top: number) => { scrollY = Math.min(maxScroll, Math.max(0, top)); render(); };
	window.scrollTo = ((opts: ScrollToOptions) => scrollTo(opts.top ?? 0)) as typeof window.scrollTo;
	window.scrollBy = ((opts: ScrollToOptions) => scrollTo(scrollY + (opts.top ?? 0))) as typeof window.scrollBy;
	render();
}

const main: FakePost = { id: MAIN_ID, handle: AUTHOR, text: 'Opening post' };
const threadPost = (n: number): FakePost => ({ id: `${2135821781680509100 + n * 1000}`, handle: AUTHOR, text: `Part ${n} cut`, full: `Part ${n} cut no longer, full text` });
const reply = (n: number): FakePost => ({ id: `${2135831002790650000 + n * 1000}`, handle: `replier${n}`, text: `Reply number ${n}.` });

describe('sweepXConversation', () => {
	beforeEach(async () => {
		vi.resetModules();
		({ sweepXConversation } = await import('./x-conversation-sweep'));
		scrollY = 0;
		Object.defineProperty(window, 'scrollY', { get: () => scrollY, configurable: true });
		Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
		Object.defineProperty(document, 'URL', { value: statusUrl(MAIN_ID), configurable: true });
	});

	test('collects unmounted posts in order, expands long ones, and restores the scroll position', async () => {
		virtualizedPage([main, ...[1, 2, 3, 4, 5, 6].map(threadPost), GAP, reply(1), GAP, reply(2)]);
		window.scrollTo({ top: 900 });
		const swept = (await sweepXConversation(document, LIMITS))!;
		expect(swept.truncated).toBe(false);
		expect(scrollY).toBe(900);

		const { content } = extractXPost(swept.doc, document.URL)!;
		const expected = ['Opening post', ...[1, 2, 3, 4, 5, 6].map(n => `Part ${n} cut no longer, full text`), '<h2>Replies</h2>', 'Reply number 1.', 'Reply number 2.'];
		const positions = expected.map(text => content.indexOf(text));
		expect(positions).not.toContain(-1);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});

	test('gives defuddle a copy it reads as separate reply chains, without ads', async () => {
		const ad: FakePost = { id: 'ad', handle: 'advertiser', text: 'Buy this', ad: true };
		virtualizedPage([main, threadPost(1), GAP, ad, GAP, reply(1), GAP, reply(2)]);
		const swept = (await sweepXConversation(document, LIMITS))!;
		const { content } = new Defuddle(swept.doc, { url: document.URL }).parse();
		expect(content).toContain('Part 1 cut no longer, full text');
		expect(content).toContain(`https://x.com/replier1/status/${reply(1).id}`);
		expect(content).not.toContain('Buy this');
		expect(content.match(/<blockquote>/g)).toHaveLength(2);
		expect(content).not.toMatch(/<blockquote>(?:(?!<\/blockquote>)[\s\S])*<blockquote>/);
	});

	test('stops at the "Discover more" section', async () => {
		virtualizedPage([main, GAP, reply(1), '<div data-testid="cellInnerDiv"><h2>Discover more</h2></div>', reply(2)], 5);
		const swept = (await sweepXConversation(document, LIMITS))!;
		expect(swept.truncated).toBe(false);
		expect(swept.doc.body.textContent).toContain('Reply number 1.');
		expect(swept.doc.body.textContent).not.toContain('Reply number 2.');
	});

	test('past the reply budget it still finishes the thread, then reports truncation', async () => {
		const replies = Array.from({ length: 30 }, (_, i) => reply(i + 1));
		virtualizedPage([main, ...[1, 2, 3, 4, 5, 6].map(threadPost), ...replies]);
		const swept = (await sweepXConversation(document, { ...LIMITS, replyBudgetMs: 0 }))!;
		expect(swept.truncated).toBe(true);
		expect(swept.doc.body.textContent).toContain('Part 6 cut no longer, full text');
		expect(swept.doc.body.textContent).not.toContain('Reply number 30.');
	});

	test('concurrent calls share one sweep', async () => {
		virtualizedPage([main, reply(1)]);
		const [a, b] = await Promise.all([sweepXConversation(document, LIMITS), sweepXConversation(document, LIMITS)]);
		expect(a).toBe(b);
	});

	test('expands and copies the redesign markup', async () => {
		const redesign = (id: string, handle: string, text: string) => `<article><a href="/${handle}">${handle} name</a>
			<a href="/${handle}/status/${id}">4h</a><div dir="auto" lang="en"><span>${text}</span></div></article>`;
		document.body.innerHTML = `<ul>
			<li>${redesign(MAIN_ID, AUTHOR, 'Opening post')}</li>
			<li>${redesign(threadPost(1).id, AUTHOR, 'Part 1 cut <button type="button">Show more</button>')}</li>
			<li>${redesign(reply(1).id, 'replier1', 'Reply number 1.')}</li>
			<li><h2>Discover more</h2>${redesign('2133324631121518950', 'stranger', 'unrelated')}</li></ul>`;
		document.querySelector('button')!.addEventListener('click', e => {
			(e.target as HTMLElement).parentElement!.innerHTML = '<span>Part 1 full text</span>';
		});
		const swept = (await sweepXConversation(document, LIMITS))!;
		const { content } = extractXPost(swept.doc, document.URL)!;
		expect(content).toContain('<p>Part 1 full text</p>');
		expect(content).toContain('Reply number 1.');
		expect(content).not.toContain('unrelated');
	});

	test('returns null away from X status pages', async () => {
		Object.defineProperty(document, 'URL', { value: 'https://example.com/', configurable: true });
		expect(await sweepXConversation(document)).toBeNull();
	});
});
