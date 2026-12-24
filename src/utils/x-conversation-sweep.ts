// Fork-local sweep that gathers a whole X (Twitter) conversation.
//
// X mounts only the posts near the viewport and unmounts them again as you
// scroll, and it cuts long posts short behind an in-place "Show more" button. A
// single read of the page therefore yields the first few posts of a thread, each
// truncated, and usually no replies at all. This module scrolls from the top,
// expands long posts, and copies every conversation item into a detached
// document with the same markup, which the X extractors then read as if X had
// rendered everything at once. See docs/design/fork-additions.md.

import { isXStatusUrl, redesignStatus } from './x-post-extractor';

export interface XConversationSweep {
	/** Detached copy of the conversation, in the page's own markup. */
	doc: Document;
	/** True when the time limit was hit before the end of the conversation. */
	truncated: boolean;
}

interface SweepLimits {
	/** Stop collecting replies after this long. */
	replyBudgetMs: number;
	/** The author's own thread may run past the reply budget, but not past this. */
	threadBudgetMs: number;
	/** How long the bottom of the page must stay quiet to count as the end. */
	idleEndMs: number;
}

const DEFAULT_LIMITS: SweepLimits = { replyBudgetMs: 8000, threadBudgetMs: 30000, idleEndMs: 1500 };
const EXPAND_WAIT_MS = 600;
const POLL_MS = 50;
const RENDER_WAIT_MS = 150;
const TOP_RENDER_WAIT_MS = 2000;
const RESULT_TTL_MS = 60000;

const CLASSIC_POST = 'article[data-testid="tweet"]';
const CLASSIC_CELL = '[data-testid="cellInnerDiv"]';

interface Post {
	id: string;
	handle: string;
}

/** One entry of the conversation list: a classic cell or a redesign `<li>`. */
interface Item {
	el: HTMLElement;
	posts: Post[];
}

interface MountedItems {
	items: Item[];
	/** "Discover more" or a similar trailing section is in view. */
	reachedEnd: boolean;
}

interface Layout {
	mountedItems(doc: Document): MountedItems;
	expandButtons(doc: Document): HTMLElement[];
	listTag: 'div' | 'ul';
}

interface CollectedItem {
	key: string;
	el: HTMLElement;
	posts: Post[];
}

// Ads have no permalink, so they yield no post and are left out.
function classicPost(cell: HTMLElement): Post | null {
	const link = cell.querySelector(`${CLASSIC_POST} time`)?.closest('a');
	const match = (link?.getAttribute('href') ?? '').match(/\/(\w{1,15})\/status\/(\d+)/);
	return match ? { handle: match[1].toLowerCase(), id: match[2] } : null;
}

const classicLayout: Layout = {
	listTag: 'div',
	mountedItems(doc) {
		// The sidebar has headings and cells of its own.
		const root = doc.querySelector('[data-testid="primaryColumn"]') ?? doc;
		const items: Item[] = [];
		let pastBoundary = false;
		for (const el of Array.from(root.querySelectorAll<HTMLElement>(`${CLASSIC_CELL}, section, h2`))) {
			if (el.matches(CLASSIC_CELL)) {
				if (pastBoundary) return { items, reachedEnd: true };
				const post = classicPost(el);
				items.push({ el, posts: post ? [post] : [] });
			} else if (items.length && !el.closest(CLASSIC_POST)) {
				if (el.closest(CLASSIC_CELL)) return { items, reachedEnd: true };
				pastBoundary = true;
			}
		}
		return { items, reachedEnd: false };
	},
	expandButtons(doc) {
		// A quoted post is itself a link; its "Show more" would leave the page.
		return Array.from(
			doc.querySelectorAll<HTMLElement>(`${CLASSIC_POST} button[data-testid="tweet-text-show-more-link"]`)
		).filter(button => !button.closest('[role="link"], a'));
	},
};

const redesignLayout: Layout = {
	listTag: 'ul',
	mountedItems(doc) {
		const items: Item[] = [];
		const firstPost = Array.from(doc.querySelectorAll<HTMLElement>('article')).find(art => redesignStatus(art));
		const list = firstPost?.closest('li')?.parentElement;
		for (const el of Array.from(list?.children ?? []) as HTMLElement[]) {
			const posts = Array.from(el.querySelectorAll<HTMLElement>('article'))
				.filter(art => !art.parentElement?.closest('article'))
				.map(redesignStatus)
				.filter((post): post is Post => !!post)
				.map(post => ({ id: post.id, handle: post.handle.toLowerCase() }));
			const hasHeading = Array.from(el.querySelectorAll('h2')).some(h => !h.closest('article'));
			if (items.length && hasHeading) return { items, reachedEnd: true };
			items.push({ el, posts });
		}
		return { items, reachedEnd: false };
	},
	expandButtons(doc) {
		return Array.from(
			doc.querySelectorAll<HTMLElement>('article div[dir="auto"][lang] button[type="button"]')
		).filter(button => !button.closest('[data-slot="embedded-tweet-frame"], a'));
	},
};

function detectLayout(doc: Document): Layout | null {
	if (doc.querySelector(CLASSIC_POST)) return doc.querySelector(CLASSIC_CELL) ? classicLayout : null;
	if (doc.querySelector('article[data-tweet-id]')) return null;
	return redesignLayout.mountedItems(doc).items.length ? redesignLayout : null;
}

/** Ranks copies of the same item: expanded text and loaded images win. */
function completeness(el: HTMLElement): number {
	return (el.textContent ?? '').length + 200 * el.querySelectorAll('img').length;
}

/**
 * Merge the mounted items into `collected`, keeping conversation order. Items
 * without a post (separators, "Show replies") matter because they mark where one
 * reply chain ends; they are identified by the post they follow.
 */
function harvest(items: Item[], collected: CollectedItem[]): boolean {
	let changed = false;
	let previousPostId = '';
	let position = -1;
	for (const item of items) {
		const postId = item.posts[0]?.id;
		if (!postId && !previousPostId) continue;
		const key = postId ?? `after:${previousPostId}`;
		if (postId) previousPostId = postId;

		const known = collected.findIndex(entry => entry.key === key);
		if (known >= 0) {
			position = known;
			const entry = collected[known];
			if (postId && completeness(item.el) > completeness(entry.el)) {
				entry.el = item.el.cloneNode(true) as HTMLElement;
				entry.posts = item.posts;
				changed = true;
			}
			continue;
		}
		const el = item.el.cloneNode(!!postId) as HTMLElement;
		position = position < 0 ? collected.length : position + 1;
		collected.splice(position, 0, { key, el, posts: item.posts });
		changed = true;
	}
	return changed;
}

/** True once a post by someone else follows the author's own run of posts. */
function threadIsComplete(collected: CollectedItem[], statusId: string): boolean {
	const posts = collected.flatMap(item => item.posts);
	const focal = Math.max(0, posts.findIndex(post => post.id === statusId));
	return posts.slice(focal + 1).some(post => post.handle !== posts[focal].handle);
}

function buildDocument(source: Document, layout: Layout, collected: CollectedItem[]): Document {
	const doc = source.implementation.createHTMLDocument(source.title);
	const base = doc.createElement('base');
	base.href = source.URL;
	doc.head.appendChild(base);
	const list = doc.createElement(layout.listTag);
	for (const { el } of collected) list.appendChild(doc.importNode(el, true));
	// The redesign puts the button inside the text; drop any that didn't expand.
	list.querySelectorAll('div[dir="auto"][lang] button').forEach(button => button.remove());
	doc.body.appendChild(list);
	return doc;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function sweep(doc: Document, url: string, limits: SweepLimits): Promise<XConversationSweep | null> {
	const win = doc.defaultView;
	const layout = detectLayout(doc);
	if (!win || !layout) return null;
	// A long-form X Article is mounted whole, and defuddle has its own extractor.
	if (doc.querySelector('[data-testid="twitterArticleRichTextView"]')) return null;

	const statusId = url.match(/\/status\/(\d+)/)?.[1] ?? '';
	const collected: CollectedItem[] = [];
	const clicked = new WeakSet<HTMLElement>();
	const originalScrollY = win.scrollY;
	const start = Date.now();
	let lastProgress = start;
	let reachedEnd = false;

	const expandMounted = async () => {
		const giveUpAt = Date.now() + EXPAND_WAIT_MS;
		for (;;) {
			const buttons = layout.expandButtons(doc);
			for (const button of buttons) {
				if (clicked.has(button)) continue;
				clicked.add(button);
				button.click();
			}
			if (!buttons.length || Date.now() >= giveUpAt) return;
			await sleep(POLL_MS);
		}
	};

	try {
		if (originalScrollY > 0) {
			win.scrollTo({ top: 0, behavior: 'instant' });
			// Until the top is rendered, the mounted items are still the ones from
			// further down, a long way below the viewport.
			const giveUpAt = Date.now() + TOP_RENDER_WAIT_MS;
			do {
				await sleep(RENDER_WAIT_MS);
				const first = layout.mountedItems(doc).items[0]?.el;
				if (first && first.getBoundingClientRect().top < win.innerHeight) break;
			} while (Date.now() < giveUpAt);
		}
		for (;;) {
			await expandMounted();
			// Following a link would swap in another conversation.
			if (doc.URL !== url) break;

			const mounted = layout.mountedItems(doc);
			if (harvest(mounted.items, collected)) lastProgress = Date.now();
			if (mounted.reachedEnd) {
				reachedEnd = true;
				break;
			}

			const elapsed = Date.now() - start;
			if (elapsed >= limits.threadBudgetMs) break;
			if (elapsed >= limits.replyBudgetMs && threadIsComplete(collected, statusId)) break;

			const before = win.scrollY;
			win.scrollBy({ top: Math.max(250, Math.floor(win.innerHeight * 0.8)), behavior: 'instant' });
			await sleep(RENDER_WAIT_MS);
			if (win.scrollY !== before) {
				lastProgress = Date.now();
			} else if (Date.now() - lastProgress >= limits.idleEndMs) {
				reachedEnd = true;
				break;
			}
		}
	} finally {
		if (doc.URL === url) win.scrollTo({ top: originalScrollY, behavior: 'instant' });
	}

	if (!collected.some(item => item.posts.length)) return null;
	return { doc: buildDocument(doc, layout, collected), truncated: !reachedEnd };
}

let latest: { url: string; result: Promise<XConversationSweep | null>; finishedAt: number } | null = null;

/**
 * Collect the conversation on an X status page, or null when the page isn't one
 * this module can read. The popup may ask for the page several times while it is
 * open, so concurrent and closely spaced calls share one sweep.
 */
export function sweepXConversation(
	doc: Document,
	limits: Partial<SweepLimits> = {}
): Promise<XConversationSweep | null> {
	const url = doc.URL;
	if (!isXStatusUrl(url)) return Promise.resolve(null);
	if (latest && latest.url === url && Date.now() - latest.finishedAt < RESULT_TTL_MS) return latest.result;

	const entry = { url, result: sweep(doc, url, { ...DEFAULT_LIMITS, ...limits }), finishedAt: Infinity };
	latest = entry;
	entry.result.then(
		() => { entry.finishedAt = Date.now(); },
		() => { if (latest === entry) latest = null; }
	);
	return entry.result;
}
