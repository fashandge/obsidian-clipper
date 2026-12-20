// Fork-local extractor for Claude conversation pages (claude.ai/chat/<id>,
// claude.ai/share/<id>).
//
// Background:
// 1. Defuddle's built-in `ClaudeExtractor` queries
//    `div[data-testid="user-message"], div[data-testid="assistant-message"], div.font-claude-response`,
//    so `canExtract()` returns true, but its message loop explicitly skips any
//    element whose `data-testid` is not `user-message`! Because Claude's 2026
//    CDS (Claude Design System) UI renders assistant turns as
//    `div[data-testid="assistant-message"]` without `.font-claude-response`,
//    defuddle silently drops EVERY Claude response (leaving only user prompts,
//    or an empty note when scrolled past the user prompt).
// 2. When Claude runs tools (web search, extended thinking), a single assistant
//    message contains multiple `[data-reply-words="true"]` / `.standard-markdown`
//    blocks separated by `[data-testid="TurnStatus"]` bars. Defuddle's singular
//    `querySelector('.standard-markdown')` would drop everything after the
//    first intro line even if it matched the container.
// 3. Claude now virtualizes off-screen turns inside `[data-rocksteady-sizer]`:
//    unmounted rows collapse into empty `<div class="shell-turn" style="height: ...px">`.
//    `extractClaudeConversationAsync` detects unmounted turns and sweeps the
//    scroll container (restoring the user's scroll position afterward) so the
//    entire conversation is captured even when scrolled to the bottom.
//
// Inline `[data-citations]` pills are converted to deduplicated Markdown
// footnotes with full source titles (resolved from hidden `aria-describedby`
// nodes before stripping UI chrome). See docs/design/fork-additions.md.

import { serializeChildren } from './dom-utils';
import {
	ConversationMessage,
	ConversationOverride,
	FootnoteCollector,
	convertMathElements,
	countWords,
	escapeHtml,
	formatConversationHtml,
	hostnameOf,
	preserveLineBreaks,
	replaceWithHtml,
	stripAttributes,
	stripCodeBlockHeaders,
	stripInvisibleControls,
} from './conversation-extractor-utils';

export type ClaudeConversationOverride = ConversationOverride;

const CLAUDE_CONVERSATION_URL_RE = /^https?:\/\/claude\.ai\/(?:chat|share)\/[\w-]+/;
const SCROLL_HYDRATION_BUDGET_MS = 2500;
const SCROLL_STEP_WAIT_MAX_FRAMES = 8;

interface CollectedTurn {
	index: number;
	role: 'user' | 'assistant';
	/** Cloned message body elements ready for cleaning & footnote extraction. */
	nodes: HTMLElement[];
}

/** True for a Claude chat or shared conversation URL. */
export function isClaudeConversationUrl(url: string): boolean {
	return CLAUDE_CONVERSATION_URL_RE.test(url);
}

/**
 * Resolve the full citation title from a Claude citation anchor before hidden
 * elements are stripped. Claude places the full page title in a sibling
 * `<span id="..." hidden aria-label="...">` linked via `aria-describedby`, and
 * falls back to `.truncate` text when no `aria-describedby` exists.
 */
function citationTitleFor(anchor: HTMLAnchorElement, root: HTMLElement, sourceDoc: Document): string {
	const descId = anchor.getAttribute('aria-describedby')?.trim();
	if (descId) {
		const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
			? CSS.escape(descId)
			: descId.replace(/["\\]/g, '\\$&');
		const descEl = root.querySelector(`[id="${escapedId}"]`) ?? sourceDoc.getElementById(descId);
		const ariaLabel = descEl?.getAttribute('aria-label')?.trim() || descEl?.textContent?.trim() || '';
		if (ariaLabel) return ariaLabel;
	}
	const truncate = anchor.querySelector('.truncate')?.textContent?.trim() ?? '';
	if (truncate) return truncate;
	return '';
}

function isRedundantDomainLabel(title: string, host: string): boolean {
	const normTitle = title.toLowerCase().replace(/^www\./, '');
	const normHost = host.toLowerCase();
	if (normTitle === normHost) return true;
	const bareHost = normHost.split('.')[0];
	return bareHost.length > 0 && normTitle === bareHost;
}

/** Convert Claude's inline `[data-citations]` source pills into footnotes. */
function convertClaudeCitations(root: HTMLElement, sourceDoc: Document, footnotes: FootnoteCollector): void {
	root.querySelectorAll('[data-citations]').forEach(container => {
		const refs: string[] = [];
		const seenInSpan = new Set<number>();
		container.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(anchor => {
			const href = (anchor.getAttribute('href') ?? '').trim();
			if (!/^https?:\/\//i.test(href)) return;
			const host = hostnameOf(href);
			const rawTitle = citationTitleFor(anchor, root, sourceDoc);
			const title = rawTitle && !isRedundantDomainLabel(rawTitle, host) ? rawTitle : '';
			const html = `<a href="${escapeHtml(href)}">${escapeHtml(host)}</a>${title ? ` — ${escapeHtml(title)}` : ''}`;
			const n = footnotes.add(href, html);
			if (!seenInSpan.has(n)) {
				seenInSpan.add(n);
				refs.push(footnotes.refHtml(n));
			}
		});
		if (refs.length > 0) {
			// Trim a single space right before the citation span so punctuation hugs the footnote.
			const prev = container.previousSibling;
			if (prev && prev.nodeType === Node.TEXT_NODE && prev.textContent) {
				prev.textContent = prev.textContent.replace(/[ \t]+$/, '');
			}
			replaceWithHtml(container, refs.join(''));
		} else {
			container.remove();
		}
	});
}

function cleanClaudeElement(root: HTMLElement, sourceDoc: Document, footnotes: FootnoteCollector): void {
	// Resolve math and citations BEFORE removing hidden / aria-hidden nodes,
	// because KaTeX annotations and citation title spans carry `hidden` or live
	// beside `aria-hidden` elements.
	convertMathElements(root);
	convertClaudeCitations(root, sourceDoc, footnotes);
	stripCodeBlockHeaders(root);

	root.querySelectorAll(
		[
			'[data-testid="TurnStatus"]',
			'[data-testid="message-actions"]',
			'[data-testid="user-message-actions"]',
			'[data-testid="paper-finch-chip"]',
			'[data-cds="Icon"]',
			'button',
			'svg',
			'[hidden]',
			'.sr-only',
			'[aria-hidden="true"]',
		].join(', ')
	).forEach(el => el.remove());

	stripAttributes(root);
}

/** Find the content blocks inside a single Claude assistant container. */
function assistantContentRoots(container: Element): Element[] {
	// Current CDS markup wraps each assistant prose segment in `[data-reply-words="true"]`,
	// interleaved with `[data-testid="TurnStatus"]` tool/thinking summaries.
	for (const selector of ['[data-reply-words="true"]', '.standard-markdown, .progressive-markdown']) {
		const all = Array.from(container.querySelectorAll(selector));
		const top = all.filter(el => !all.some(other => other !== el && other.contains(el)));
		if (top.length > 0) return top;
	}
	return [container];
}

function cloneTurnFromRow(row: Element, fallbackIndex: number): CollectedTurn | null {
	const rawIndex = row.getAttribute('data-index') ?? row.getAttribute('data-rs-index');
	const parsedIndex = rawIndex !== null ? Number.parseInt(rawIndex, 10) : Number.NaN;
	const index = Number.isFinite(parsedIndex) ? parsedIndex : fallbackIndex;

	const userEl = row.querySelector('[data-testid="user-message"]');
	if (userEl) {
		return {
			index,
			role: 'user',
			nodes: [userEl.cloneNode(true) as HTMLElement],
		};
	}

	const assistantEl = row.querySelector('[data-testid="assistant-message"], .font-claude-response');
	if (assistantEl) {
		const roots = assistantContentRoots(assistantEl);
		return {
			index,
			role: 'assistant',
			nodes: roots.map(el => el.cloneNode(true) as HTMLElement),
		};
	}

	return null;
}

/** Collect all currently mounted turns from `doc` into `turns` keyed by index. */
function harvestMountedTranscriptRows(doc: Document, turns: Map<number, CollectedTurn>): void {
	const rows = Array.from(doc.querySelectorAll('[data-testid="transcript-row"]'));
	rows.forEach((row, i) => {
		const turn = cloneTurnFromRow(row, i);
		if (turn && !turns.has(turn.index)) {
			turns.set(turn.index, turn);
		}
	});
}

/** Legacy / non-virtualized fallback when `[data-testid="transcript-row"]` isn't used. */
function collectUnvirtualizedTurns(doc: Document): CollectedTurn[] {
	const all = Array.from(
		doc.querySelectorAll('div[data-testid="user-message"], div[data-testid="assistant-message"], div.font-claude-response')
	);
	const top = all.filter(el => !all.some(other => other !== el && other.contains(el)));
	const turns: CollectedTurn[] = [];
	top.forEach((el, index) => {
		if (el.getAttribute('data-testid') === 'user-message') {
			turns.push({ index, role: 'user', nodes: [el.cloneNode(true) as HTMLElement] });
		} else {
			const roots = assistantContentRoots(el);
			turns.push({ index, role: 'assistant', nodes: roots.map(r => r.cloneNode(true) as HTMLElement) });
		}
	});
	return turns;
}

function getExpectedTurnCount(doc: Document): number {
	const article = doc.querySelector('article[data-message-count], article[aria-setsize]');
	const attr = article?.getAttribute('data-message-count') ?? article?.getAttribute('aria-setsize');
	const parsed = attr ? Number.parseInt(attr, 10) : 0;
	const shellTurns = doc.querySelectorAll('[data-rocksteady-sizer] > .shell-turn').length;
	return Math.max(Number.isFinite(parsed) ? parsed : 0, shellTurns);
}

function hasUnmountedTurns(doc: Document, collectedCount: number): boolean {
	if (doc.querySelector('[data-rocksteady-sizer] > .shell-turn:not([data-testid="transcript-row"])')) {
		return true;
	}
	const expected = getExpectedTurnCount(doc);
	return expected > 0 && collectedCount < expected;
}

function findTranscriptScroller(doc: Document): HTMLElement | null {
	const explicit = doc.querySelector<HTMLElement>('[data-autoscroll-container]');
	if (explicit && explicit.scrollHeight > explicit.clientHeight + 10) return explicit;

	const list = doc.querySelector<HTMLElement>('[data-testid="transcript-list"]');
	for (let el = list?.parentElement ?? null; el; el = el.parentElement) {
		if (el.scrollHeight > el.clientHeight + 10) return el;
	}
	return null;
}

function waitAnimationFrame(win: Window): Promise<void> {
	if (typeof win.requestAnimationFrame === 'function') {
		return new Promise(resolve => win.requestAnimationFrame(() => resolve()));
	}
	return new Promise(resolve => setTimeout(resolve, 16));
}

function extractClaudeTitle(doc: Document, messages: ConversationMessage[]): string {
	const pageTitle = stripInvisibleControls(doc.title ?? '')
		.trim()
		.replace(/\s*[-–—|]\s*Claude$/i, '')
		.trim();
	if (pageTitle && !/^Claude$/i.test(pageTitle)) {
		return pageTitle;
	}

	const headerTitle = stripInvisibleControls(
		doc.querySelector('[data-testid="chat-title-button"], [data-testid="chat-title-menu"], header .font-tiempos')?.textContent ?? ''
	).trim();
	if (headerTitle && !/^Claude$/i.test(headerTitle)) {
		return headerTitle;
	}

	const firstUser = messages.find(m => m.role === 'user')?.text ?? '';
	if (firstUser) {
		return firstUser.length > 50 ? `${firstUser.slice(0, 50).trim()}...` : firstUser;
	}
	return 'Claude Conversation';
}

function buildClaudeResult(doc: Document, turns: CollectedTurn[]): ClaudeConversationOverride | null {
	if (turns.length === 0) return null;

	const sorted = [...turns].sort((a, b) => a.index - b.index);
	const footnotes = new FootnoteCollector();
	const messages: ConversationMessage[] = [];

	for (const turn of sorted) {
		const cleanedParts = turn.nodes.map(node => {
			cleanClaudeElement(node, doc, footnotes);
			if (turn.role === 'user') preserveLineBreaks(node);
			return node;
		});
		const html = cleanedParts
			.map(part => serializeChildren(part))
			.join('\n')
			.replace(/\u200B/g, '')
			.replace(/<p[^>]*>\s*<\/p>/g, '')
			.trim();
		const text = cleanedParts.map(part => (part.textContent ?? '').trim()).join(' ').trim();
		if (!text && !/<img\b/i.test(html)) continue;

		messages.push({
			author: turn.role === 'user' ? 'You' : 'Claude',
			role: turn.role,
			html,
			text,
		});
	}

	if (messages.length === 0) return null;

	const content = formatConversationHtml(messages, footnotes);
	const title = extractClaudeTitle(doc, messages);

	return {
		content,
		title,
		site: 'Claude',
		description: `Claude conversation with ${messages.length} messages`,
		wordCount: countWords(content),
		extractedContent: { messageCount: messages.length.toString() },
	};
}

/**
 * Whether the fork-local Claude extraction should replace defuddle's output.
 * Defuddle's built-in ClaudeExtractor sets `extractorType = 'claude'` even when
 * it drops every `div[data-testid="assistant-message"]` or misses virtualized
 * turns, so we override whenever defuddle fell back to generic OR when our
 * extractor captured more messages or substantially more content.
 */
export function shouldOverrideClaudeDefuddle(
	claude: ClaudeConversationOverride,
	defuddled: { extractorType?: string; wordCount?: number; content?: string; variables?: Record<string, string> }
): boolean {
	if (!defuddled.extractorType) return true;
	const ourCount = Number.parseInt(claude.extractedContent.messageCount, 10) || 0;
	const defuddleCount = Number.parseInt(defuddled.variables?.messageCount ?? '', 10) || 0;
	if (ourCount > defuddleCount) return true;
	// Even when message counts match, defuddle's singular `.standard-markdown`
	// lookup drops blocks after tool use and keeps citation icon glyphs.
	if ((defuddled.wordCount ?? 0) === 0 && claude.wordCount > 0) return true;
	if (claude.wordCount > (defuddled.wordCount ?? 0) * 1.2) return true;
	// If our extractor produced footnotes from `[data-citations]` that defuddle
	// left inline as raw pills/glyphs, prefer our cleaner output.
	if (claude.content.includes('id="footnotes"') && !(defuddled.content ?? '').includes('id="footnotes"')) {
		return true;
	}
	return false;
}

/**
 * Synchronously extract a Claude conversation from whatever turns are currently
 * mounted in `doc`. Returns null if the URL isn't a Claude conversation or no
 * messages are found.
 */
export function extractClaudeConversation(doc: Document, url: string): ClaudeConversationOverride | null {
	if (!isClaudeConversationUrl(url)) return null;

	const mounted = new Map<number, CollectedTurn>();
	harvestMountedTranscriptRows(doc, mounted);
	const turns = mounted.size > 0 ? Array.from(mounted.values()) : collectUnvirtualizedTurns(doc);
	return buildClaudeResult(doc, turns);
}

/**
 * Async Claude extractor that also hydrates virtualized turns inside Claude's
 * `[data-rocksteady-sizer]` transcript list by sweeping the scroll container
 * and restoring the original scroll position afterward. When all turns are
 * already mounted in the DOM, no scrolling occurs.
 */
export async function extractClaudeConversationAsync(
	doc: Document,
	url: string
): Promise<ClaudeConversationOverride | null> {
	if (!isClaudeConversationUrl(url)) return null;

	const turns = new Map<number, CollectedTurn>();
	harvestMountedTranscriptRows(doc, turns);

	if (turns.size === 0 && !doc.querySelector('[data-testid="transcript-list"]')) {
		return buildClaudeResult(doc, collectUnvirtualizedTurns(doc));
	}

	if (hasUnmountedTurns(doc, turns.size)) {
		const scroller = findTranscriptScroller(doc);
		const win = doc.defaultView;
		if (scroller && win) {
			const originalScrollTop = scroller.scrollTop;
			const expected = getExpectedTurnCount(doc);
			const deadline = Date.now() + SCROLL_HYDRATION_BUDGET_MS;

			try {
				const step = Math.max(250, Math.floor(scroller.clientHeight * 0.7));
				const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
				const targets: number[] = [0];
				for (let y = step; y < maxScroll; y += step) {
					targets.push(y);
				}
				if (maxScroll > 0) targets.push(maxScroll);

				for (const top of targets) {
					if (Date.now() >= deadline) break;
					if (expected > 0 && turns.size >= expected) break;

					const beforeSize = turns.size;
					if (typeof scroller.scrollTo === 'function') {
						scroller.scrollTo({ top, behavior: 'instant' });
					}
					scroller.scrollTop = top;

					for (let frame = 0; frame < SCROLL_STEP_WAIT_MAX_FRAMES; frame++) {
						await waitAnimationFrame(win);
						harvestMountedTranscriptRows(doc, turns);
						if (frame >= 1 && (turns.size > beforeSize || !hasUnmountedTurns(doc, turns.size))) {
							break;
						}
					}
				}
			} finally {
				if (typeof scroller.scrollTo === 'function') {
					scroller.scrollTo({ top: originalScrollTop, behavior: 'instant' });
				}
				scroller.scrollTop = originalScrollTop;
			}
		}
	}

	const collected = turns.size > 0 ? Array.from(turns.values()) : collectUnvirtualizedTurns(doc);
	return buildClaudeResult(doc, collected);
}
