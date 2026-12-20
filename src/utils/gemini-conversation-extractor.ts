// Fork-local extractor for Google Gemini conversation pages
// (gemini.google.com/app/<id>, /u/<n>/app/<id>, /share/<id>, /gem/...).
//
// Background:
// 1. Defuddle's built-in `GeminiExtractor#getTitle()` rejects `document.title`
//    whenever it contains the substring "Gemini" — so on Gemini's current web
//    UI (`"<Conversation Title> - Google Gemini"`), it throws away the real
//    title and falls back to `document.querySelector('.title-text')`, which
//    matches the first sidebar nav button ("Agent"). Every Gemini clip ends up
//    titled `Agent.md`.
// 2. Defuddle copies `.query-text` verbatim, including Gemini's screen-reader
//    heading `<h5 class="cdk-visually-hidden screen-reader-user-query-label">You said …</h5>`,
//    duplicating a truncated copy of the prompt above the real prompt.
// 3. Defuddle leaves Gemini's href-less interactive source-chip buttons
//    (`.source-inline-chip-container`) in the body, which turn into stray
//    indented lines (`Emergent+ 1`, `NVlabs`) inside lists, and drops embedded
//    YouTube `.base-video-card` attachments.
// 4. Defuddle's URL registry only matches `/app/...`, missing `/u/<n>/app/...`
//    and `/share/...`.
//
// This extractor fixes all four while preserving LaTeX math (`.math-inline` /
// `.math-block` -> `<math data-latex>`), tables, code blocks, and `browse-item`
// footnotes. See docs/design/fork-additions.md.

import { serializeChildren } from './dom-utils';
import {
	ConversationMessage,
	ConversationOverride,
	FootnoteCollector,
	convertMathElements,
	countWords,
	escapeHtml,
	formatConversationHtml,
	preserveLineBreaks,
	stripAttributes,
	stripCodeBlockHeaders,
	stripInvisibleControls,
} from './conversation-extractor-utils';

export type GeminiConversationOverride = ConversationOverride;

const GEMINI_CONVERSATION_URL_RE = /^https?:\/\/gemini\.google\.com\/(?:u\/\d+\/)?(?:app|share|gem)(?:\/|$)/;
const GEMINI_TITLE_SUFFIX_RE = /\s*[-–—|]\s*(?:Google\s+)?Gemini$/i;
const GENERIC_GEMINI_TITLE_RE = /^(?:(?:Google\s+)?Gemini|New\s+(?:chat|conversation))$/i;
const YOUTUBE_THUMB_ID_RE = /i\.ytimg\.com\/vi\/([\w-]{6,20})\//i;

const SCOPED_TITLE_SELECTORS = [
	'conversations-list a[aria-current="page"] .title-text',
	'a[aria-current="page"] .title-text',
	'conversations-list .selected .title-text',
	'deep-research-immersive-panel .title-text',
	'immersive-panel .title-text',
	'.conversation-title',
];

/** True for a Google Gemini conversation or shared conversation URL. */
export function isGeminiConversationUrl(url: string): boolean {
	return GEMINI_CONVERSATION_URL_RE.test(url);
}

function cleanTitleCandidate(raw: string | null | undefined): string {
	return stripInvisibleControls(raw ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Extract the conversation title from Gemini without hitting sidebar nav chrome
 * like "Agent" or "New chat". Falls back to `'Google Gemini'` when the page
 * carries no conversation title yet (so downstream placeholder-title detectors
 * can still recognize and name it).
 */
export function extractGeminiTitle(doc: Document): string {
	const rawPageTitle = cleanTitleCandidate(doc.title);
	const strippedPageTitle = rawPageTitle.replace(GEMINI_TITLE_SUFFIX_RE, '').trim();
	if (strippedPageTitle && !GENERIC_GEMINI_TITLE_RE.test(strippedPageTitle)) {
		return strippedPageTitle;
	}

	for (const selector of SCOPED_TITLE_SELECTORS) {
		const candidate = cleanTitleCandidate(doc.querySelector(selector)?.textContent);
		if (candidate && !GENERIC_GEMINI_TITLE_RE.test(candidate)) {
			return candidate;
		}
	}

	return 'Google Gemini';
}

function extractYouTubeVideoId(card: Element): string {
	const thumb = card.querySelector('.base-video-thumbnail');
	const style = thumb?.getAttribute('style') ?? '';
	const styleMatch = style.match(YOUTUBE_THUMB_ID_RE);
	if (styleMatch) return styleMatch[1];

	for (const img of Array.from(card.querySelectorAll('img[src]'))) {
		const srcMatch = (img.getAttribute('src') ?? '').match(YOUTUBE_THUMB_ID_RE);
		if (srcMatch) return srcMatch[1];
	}
	return '';
}

function buildVideoLinkHtml(card: Element): string | null {
	const videoId = extractYouTubeVideoId(card);
	const rawTitle = cleanTitleCandidate(
		card.querySelector('.base-video-title')?.textContent
			?? card.getAttribute('aria-label')?.replace(/^Play video:\s*/i, '').replace(/,\s*\d+:\d+\s*$/, '')
	);
	if (!videoId && !rawTitle) return null;

	const platform = cleanTitleCandidate(card.querySelector('.base-video-platform-name')?.textContent);
	const creator = cleanTitleCandidate(card.querySelector('.base-video-creator-name')?.textContent);
	const duration = cleanTitleCandidate(card.querySelector('.base-video-timestamp-badge')?.textContent);

	const metaParts = [
		[platform, creator].filter(Boolean).join(' · '),
		duration,
	].filter(Boolean);
	const metaSuffix = metaParts.length > 0 ? ` (${escapeHtml(metaParts.join(', '))})` : '';

	if (videoId) {
		const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
		const label = rawTitle || url;
		return `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>${metaSuffix}`;
	}
	return `${escapeHtml(rawTitle)}${metaSuffix}`;
}

/** Convert Gemini's `.base-video-card` carousels into clickable video links. */
function convertVideoCarousels(root: HTMLElement): void {
	const doc = root.ownerDocument;
	const carousels = Array.from(root.querySelectorAll('base-carousel, .attachment-container'));
	const handledCards = new Set<Element>();

	for (const container of carousels) {
		if (!root.contains(container)) continue;
		const cards = Array.from(container.querySelectorAll('.base-video-card')).filter(c => !handledCards.has(c));
		if (cards.length === 0) continue;

		const items = cards.map(buildVideoLinkHtml).filter((item): item is string => !!item);
		cards.forEach(c => handledCards.add(c));
		if (items.length === 0) {
			container.remove();
			continue;
		}

		const ul = doc.createElement('ul');
		for (const itemHtml of items) {
			const li = doc.createElement('li');
			const parsed = new DOMParser().parseFromString(itemHtml, 'text/html');
			li.replaceChildren(...Array.from(parsed.body.childNodes).map(n => doc.importNode(n, true)));
			ul.appendChild(li);
		}
		container.replaceWith(ul);
	}

	// Standalone video cards not wrapped in base-carousel / .attachment-container.
	for (const card of Array.from(root.querySelectorAll('.base-video-card'))) {
		if (!root.contains(card) || handledCards.has(card)) continue;
		const linkHtml = buildVideoLinkHtml(card);
		if (linkHtml) {
			const p = doc.createElement('p');
			const parsed = new DOMParser().parseFromString(linkHtml, 'text/html');
			p.replaceChildren(...Array.from(parsed.body.childNodes).map(n => doc.importNode(n, true)));
			card.replaceWith(p);
		} else {
			card.remove();
		}
	}
}

function cleanUserQuery(root: HTMLElement): void {
	root.querySelectorAll(
		'.cdk-visually-hidden, .screen-reader-user-query-label, button, svg, [hidden], .sr-only, [aria-hidden="true"]'
	).forEach(el => el.remove());
	preserveLineBreaks(root);
	stripAttributes(root);
}

function cleanModelResponse(root: HTMLElement): void {
	convertMathElements(root);
	convertVideoCarousels(root);
	stripCodeBlockHeaders(root);

	root.querySelectorAll(
		[
			'.source-inline-chip-container',
			'sources-carousel-inline',
			'source-footnote',
			'.hide-from-message-actions',
			'.cdk-visually-hidden',
			'.sr-only',
			'model-response-disclaimers',
			'.table-footer',
			'.table-actions',
			'.code-block-decoration',
			'mat-icon',
			'gem-icon',
			'button',
			'svg',
			'[hidden]',
			'[aria-hidden="true"]',
		].join(', ')
	).forEach(el => el.remove());

	stripAttributes(root);
}

function collectBrowseSources(doc: Document, footnotes: FootnoteCollector): void {
	doc.querySelectorAll('browse-item').forEach(item => {
		const link = item.querySelector<HTMLAnchorElement>('a[href]');
		if (!link) return;
		const url = (link.getAttribute('href') ?? '').trim();
		if (!/^https?:\/\//i.test(url)) return;
		const domain = cleanTitleCandidate(link.querySelector('.domain')?.textContent);
		const title = cleanTitleCandidate(link.querySelector('.title')?.textContent);
		if (!domain && !title) return;
		const label = title && domain ? `${domain}: ${title}` : (title || domain);
		footnotes.add(url, `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`);
	});
}

function extractMessagePair(
	userQuery: Element | null,
	modelResponse: Element | null,
	messages: ConversationMessage[]
): void {
	if (userQuery) {
		const querySource = userQuery.querySelector('.query-text') ?? userQuery;
		const clone = querySource.cloneNode(true) as HTMLElement;
		cleanUserQuery(clone);
		const html = serializeChildren(clone).replace(/\u200B/g, '').replace(/<p[^>]*>\s*<\/p>/g, '').trim();
		const text = (clone.textContent ?? '').trim();
		if (text || /<img\b/i.test(html)) {
			messages.push({ author: 'You', role: 'user', html, text });
		}
	}

	if (modelResponse) {
		const bodySource =
			modelResponse.querySelector('#extended-response-markdown-content')
			?? modelResponse.querySelector('.model-response-text .markdown')
			?? modelResponse.querySelector('.markdown');
		if (bodySource) {
			const clone = bodySource.cloneNode(true) as HTMLElement;
			cleanModelResponse(clone);
			const html = serializeChildren(clone).replace(/\u200B/g, '').replace(/<p[^>]*>\s*<\/p>/g, '').trim();
			const text = (clone.textContent ?? '').trim();
			if (text || /<img\b/i.test(html)) {
				messages.push({ author: 'Gemini', role: 'assistant', html, text });
			}
		}
	}
}

/**
 * Extract a Google Gemini conversation from the current DOM. Returns null when
 * the URL is not a Gemini conversation page or no conversation turns are found.
 */
export function extractGeminiConversation(doc: Document, url: string): GeminiConversationOverride | null {
	if (!isGeminiConversationUrl(url)) return null;

	const messages: ConversationMessage[] = [];
	const containers = Array.from(doc.querySelectorAll('div.conversation-container'));

	if (containers.length > 0) {
		for (const container of containers) {
			extractMessagePair(
				container.querySelector('user-query'),
				container.querySelector('model-response'),
				messages
			);
		}
	} else {
		// Fallback for shared/viewer layouts without `div.conversation-container`.
		const elements = Array.from(doc.querySelectorAll('user-query, model-response'));
		for (const el of elements) {
			if (el.matches('user-query')) {
				extractMessagePair(el, null, messages);
			} else {
				extractMessagePair(null, el, messages);
			}
		}
	}

	if (messages.length === 0) return null;

	const footnotes = new FootnoteCollector();
	collectBrowseSources(doc, footnotes);

	const content = formatConversationHtml(messages, footnotes);
	const title = extractGeminiTitle(doc);

	return {
		content,
		title,
		site: 'Gemini',
		description: `Gemini conversation with ${messages.length} messages`,
		wordCount: countWords(content),
		extractedContent: { messageCount: messages.length.toString() },
	};
}
