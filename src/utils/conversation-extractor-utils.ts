// Shared DOM/HTML helpers for fork-local AI conversation extractors
// (Claude, Gemini, etc.). Keeps output shape consistent with defuddle's
// ConversationExtractor (bold author headers, <hr> between turns, footnotes)
// without re-running defuddle over the assembled HTML.

export interface ConversationOverride {
	content: string;
	title: string;
	site: string;
	description: string;
	wordCount: number;
	extractedContent: { messageCount: string };
}

export interface ConversationMessage {
	author: string;
	role: string;
	html: string;
	text: string;
}

interface Footnote {
	url: string;
	html: string;
}

const ZERO_WIDTH_AND_BIDI_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const KEPT_ATTRIBUTES = new Set([
	'href',
	'src',
	'alt',
	'title',
	'id',
	'colspan',
	'rowspan',
	'xmlns',
	'display',
	'data-latex',
]);

export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function stripInvisibleControls(value: string): string {
	return value.replace(ZERO_WIDTH_AND_BIDI_RE, '');
}

/** Parse HTML into an inert document (no script/handler execution, no loads). */
export function parseInert(html: string): Document {
	return new DOMParser().parseFromString(html, 'text/html');
}

export function replaceWithHtml(el: Element, html: string): void {
	const nodes = Array.from(parseInert(html).body.childNodes).map(n => el.ownerDocument.importNode(n, true));
	el.replaceWith(...nodes);
}

export function countWords(html: string): number {
	return (parseInert(html).body.textContent ?? '').trim().split(/\s+/).filter(Boolean).length;
}

export function hostnameOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, '');
	} catch {
		return url;
	}
}

export class FootnoteCollector {
	readonly notes: Footnote[] = [];

	/** Returns the 1-based footnote number for `url`, adding it if new. */
	add(url: string, html: string): number {
		const existing = this.notes.findIndex(note => note.url === url);
		if (existing !== -1) return existing + 1;
		this.notes.push({ url, html });
		return this.notes.length;
	}

	refHtml(n: number): string {
		return `<sup id="fnref:${n}"><a href="#fn:${n}">${n}</a></sup>`;
	}

	sectionHtml(): string {
		if (this.notes.length === 0) return '';
		const items = this.notes.map((note, i) =>
			`<li class="footnote" id="fn:${i + 1}"><p>${note.html}&nbsp;<a href="#fnref:${i + 1}" class="footnote-backref">↩</a></p></li>`
		).join('\n');
		return `<div id="footnotes"><ol>\n${items}\n</ol></div>`;
	}
}

/** Keep real `\n` line breaks inside user prompts as `<br>` elements. */
export function preserveLineBreaks(root: HTMLElement): void {
	const doc = root.ownerDocument;
	const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const textNodes: Text[] = [];
	while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
	for (const node of textNodes) {
		const text = node.data;
		if (!text.includes('\n') || node.parentElement?.closest('pre, code')) continue;
		const fragment = doc.createDocumentFragment();
		text.replace(/^\n+|\n+$/g, '').split('\n').forEach((line, i) => {
			if (i > 0) fragment.appendChild(doc.createElement('br'));
			fragment.appendChild(doc.createTextNode(line));
		});
		node.replaceWith(fragment);
	}
}

/**
 * Convert KaTeX and `[data-math]` math widgets into `<math data-latex="...">`
 * so `createMarkdownContent` emits crisp `$...$` / `$$...$$` LaTeX.
 * Must run BEFORE removing `[aria-hidden="true"]` or stripping attributes.
 */
export function convertMathElements(root: HTMLElement): void {
	const doc = root.ownerDocument;
	const makeMath = (latex: string, isBlock: boolean): Element => {
		const math = doc.createElementNS('http://www.w3.org/1998/Math/MathML', 'math');
		math.setAttribute('xmlns', 'http://www.w3.org/1998/Math/MathML');
		math.setAttribute('display', isBlock ? 'block' : 'inline');
		math.setAttribute('data-latex', latex);
		math.textContent = latex;
		return math;
	};

	// Gemini uses `.math-inline[data-math]` / `.math-block[data-math]`.
	root.querySelectorAll('[data-math]').forEach(el => {
		const latex = (el.getAttribute('data-math') ?? '').trim();
		if (!latex) return;
		const isBlock = el.classList.contains('math-block') || el.tagName === 'DIV';
		el.replaceWith(makeMath(latex, isBlock));
	});

	// Standard KaTeX (used by Claude and other renderers).
	root.querySelectorAll('.katex-display, .katex').forEach(el => {
		if (!root.contains(el)) return;
		const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
		const latex = (annotation?.textContent ?? '').trim();
		if (!latex) return;
		const isBlock = el.classList.contains('katex-display');
		el.replaceWith(makeMath(latex, isBlock));
	});
}

/**
 * Strip UI header bars placed directly above `<pre>` code blocks (e.g. a
 * language label + Copy button toolbar). Must run BEFORE removing `button`s.
 */
export function stripCodeBlockHeaders(root: HTMLElement): void {
	root.querySelectorAll('pre').forEach(pre => {
		const prev = pre.previousElementSibling;
		if (!prev) return;
		if (prev.matches('p, h1, h2, h3, h4, h5, h6, ul, ol, table, blockquote, pre')) return;
		if (prev.querySelector('pre, table, ul, ol, p')) return;
		const hasCopyButton = Array.from(prev.querySelectorAll('button')).some(btn => {
			const label = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`.toLowerCase();
			return label.includes('copy') || label.includes('复制');
		});
		if (hasCopyButton && (prev.textContent ?? '').trim().length <= 40) {
			prev.remove();
		}
	});
}

/** Drop site styling/state attributes while keeping semantics and code classes. */
export function stripAttributes(root: HTMLElement): void {
	for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
		for (const name of el.getAttributeNames()) {
			if (KEPT_ATTRIBUTES.has(name)) continue;
			if (name === 'class' && el.matches('code')) continue;
			el.removeAttribute(name);
		}
	}
}

export function formatConversationHtml(messages: ConversationMessage[], footnotes: FootnoteCollector): string {
	const messagesHtml = messages.map(m => {
		const body = /<(p|div|ul|ol|table|h[1-6]|pre|blockquote)\b/i.test(m.html) ? m.html : `<p>${m.html}</p>`;
		return `<div class="message message-${escapeHtml(m.role)}" data-role="${escapeHtml(m.role)}">
<div class="message-header"><p class="message-author"><strong>${escapeHtml(m.author)}</strong></p></div>
<div class="message-content">${body}</div>
</div>`;
	}).join('\n<hr>\n');
	return `${messagesHtml}\n${footnotes.sectionHtml()}`.trim();
}
