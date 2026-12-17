/*
 * Kerbcut — page capture.
 *
 * capturePage() is injected into the active tab by the background service
 * worker via chrome.scripting.executeScript({ func: capturePage }). It must
 * therefore be fully self-contained (no references to outer-scope helpers).
 *
 * It walks the live DOM in document order, skips scripts, styles and hidden
 * elements, gives every link a unique data-kc-id attribute on the real page
 * element, and returns a compact semantic-HTML representation of what a
 * sighted user would see, plus a map of kc-id -> original href.
 */
'use strict';

function capturePage() {
  const MAX_CHARS = 150000;

  // Elements whose entire subtree is dropped.
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME',
    'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'SOURCE', 'TRACK', 'INPUT', 'SELECT',
    'TEXTAREA', 'BUTTON', 'OPTION', 'OPTGROUP', 'DATALIST', 'PROGRESS', 'METER',
    'DIALOG', 'META', 'LINK', 'BASE', 'TITLE', 'HEAD'
  ]);

  // Structural/semantic elements emitted with their own tags.
  const KEEP_BLOCK = new Set([
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'UL', 'OL', 'LI', 'BLOCKQUOTE',
    'FIGURE', 'FIGCAPTION', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH',
    'CAPTION', 'DL', 'DT', 'DD', 'ADDRESS'
  ]);

  // Inline elements emitted with their own tags.
  const KEEP_INLINE = new Set([
    'A', 'IMG', 'STRONG', 'B', 'EM', 'I', 'CODE', 'BR', 'MARK', 'ABBR', 'TIME',
    'SUP', 'SUB', 'Q', 'CITE', 'SMALL', 'U', 'S', 'DEL', 'INS', 'KBD'
  ]);

  const links = [];
  const prefix = 'kc-' + Math.random().toString(36).slice(2, 6) + '-';
  let linkCounter = 0;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) {
    return esc(s).replace(/"/g, '&quot;');
  }

  function isHidden(el) {
    if (el.hasAttribute('hidden')) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch (e) {
      return false;
    }
    if (!cs) return false;
    if (cs.display === 'none') return true;
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    return false;
  }

  function walkChildren(el) {
    let out = '';
    for (let i = 0; i < el.childNodes.length; i++) {
      out += walk(el.childNodes[i]);
    }
    return out;
  }

  function walk(node) {
    // Text node.
    if (node.nodeType === 3) {
      return esc(node.nodeValue.replace(/\s+/g, ' '));
    }
    if (node.nodeType !== 1) return '';

    const el = node;
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return '';
    if (isHidden(el)) return '';

    if (tag === 'IMG') {
      const src = el.currentSrc || el.src || el.getAttribute('src') || '';
      if (!src || /^data:/i.test(src)) return '';
      const altAttr = el.getAttribute('alt');
      const alt = altAttr === null ? '' : altAttr;
      // data-kc-alt-missing tells the model the source had no alt attribute at all.
      return '<img src="' + escAttr(src) + '" alt="' + escAttr(alt) + '"' +
        (altAttr === null ? ' data-kc-alt-missing="true"' : '') + '>';
    }

    if (tag === 'A') {
      const inner = walkChildren(el).trim();
      const hasImg = !!el.querySelector('img');
      if (!inner && !hasImg) return ''; // empty link: nothing to read

      const hrefAttr = el.getAttribute('href');
      let href = null;
      if (hrefAttr) {
        const resolved = el.href || hrefAttr;
        // Only http(s) links are rebuilt as links; mailto:, tel:, javascript:
        // and other schemes are kept as plain text.
        if (/^https?:/i.test(resolved)) href = resolved;
      }
      if (!href) return inner ? '<span>' + inner + '</span>' : '';

      const id = prefix + (++linkCounter);
      el.setAttribute('data-kc-id', id);
      links.push({
        id: id,
        href: href,
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)
      });

      return '<a data-kc-id="' + id + '" href="' + escAttr(href) + '">' + inner + '</a>';
    }

    if (tag === 'PRE') {
      const raw = (el.textContent || '').replace(/^\n+|\s+$/g, '');
      if (!raw) return '';
      return '\n<pre>' + esc(raw) + '</pre>\n';
    }

    if (tag === 'HR') return '\n<hr>\n';

    if (KEEP_BLOCK.has(tag)) {
      const inner = walkChildren(el).trim();
      if (!inner) return '';
      const t = tag.toLowerCase();
      return '\n<' + t + '>' + inner + '</' + t + '>\n';
    }

    if (KEEP_INLINE.has(tag)) {
      if (tag === 'BR') return '<br>';
      const inner = walkChildren(el);
      if (!inner.trim()) return '';
      const t = tag.toLowerCase();
      return '<' + t + '>' + inner.trim() + '</' + t + '>';
    }

    // Everything else (div, section, article, span, header, nav, ...) is
    // transparent: keep its children. Newlines around the result keep text
    // from adjacent containers from running together.
    const inner = walkChildren(el);
    if (!inner.trim()) return '';
    return '\n' + inner + '\n';
  }

  let html = '';
  const body = document.body || document.documentElement;
  if (body) html = walkChildren(body);

  // Protect <pre> content, collapse all other whitespace, then put newlines
  // around block boundaries so the result stays readable for the model.
  const preBlocks = [];
  html = html.replace(/<pre>[\s\S]*?<\/pre>/g, function (m) {
    preBlocks.push(m);
    return '\u0000PRE' + (preBlocks.length - 1) + '\u0000';
  });
  html = html.replace(/\s+/g, ' ');
  html = html.replace(/(<\/?(?:h[1-6]|p|ul|ol|li|blockquote|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|dl|dt|dd|address|hr|pre)>)/g, '\n$1');
  html = html.replace(/ ?\n ?/g, '\n').replace(/\n{2,}/g, '\n');
  // Drop newlines that ended up inside an element (right after an opening
  // tag or right before a closing tag); keep them between sibling blocks.
  html = html.replace(/(<[a-z][a-z0-9]*[^>]*>)\n+/g, '$1');
  html = html.replace(/\n+(<\/[a-z][a-z0-9]*>)/g, '$1');
  html = html.trim();
  html = html.replace(/\u0000PRE(\d+)\u0000/g, function (_, i) {
    return '\n' + preBlocks[Number(i)] + '\n';
  });
  html = html.replace(/\n{2,}/g, '\n').trim();

  let truncated = false;
  if (html.length > MAX_CHARS) {
    truncated = true;
    const cut = html.lastIndexOf('\n', MAX_CHARS);
    html = html.slice(0, cut > 0 ? cut : MAX_CHARS) + '\n<!-- Kerbcut: capture truncated because the page was too long -->';
  }

  return {
    title: (document.title || '').trim(),
    url: location.href,
    html: html,
    links: links,
    truncated: truncated
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { capturePage: capturePage };
}
