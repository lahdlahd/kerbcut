/*
 * Kerbcut — page capture.
 *
 * capturePage() is injected into the active tab by the background service
 * worker via chrome.scripting.executeScript({ func: capturePage }). It must
 * therefore be fully self-contained (no references to outer-scope helpers).
 *
 * It walks the live DOM in document order, skips scripts, styles and hidden
 * elements, gives every link a unique data-kc-id attribute on the real page
 * element, and returns a compact semantic-HTML representation of the page
 * plus a map of kc-id -> original href.
 *
 * Trimmed capture (slice 3):
 *  - Links are classified as "content", "menu" (navigation/footer link
 *    lists, deduplicated by href) or "a11y" (accessibility links such as
 *    skip links, always kept).
 *  - Navigation/footer link lists are dropped from the HTML sent to the
 *    model; they stay in the link map so the rebuilt page can list them
 *    under a collapsed "Site menu" heading.
 *  - Long hrefs lose tracking parameters and are capped; alt text is capped.
 *  - The payload is capped at MAX_PAYLOAD_CHARS.
 *  - stats reports the size before and after trimming (characters and
 *    rough tokens, chars / 4).
 */
'use strict';

function capturePage() {
  const MAX_PAYLOAD_CHARS = 48000;
  const MAX_HREF_CHARS = 180;
  const MAX_ALT_CHARS = 200;
  const TOKENS_PER_CHAR = 0.25; // rough estimate: ~4 characters per token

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

  // URL query parameters that are pure tracking noise.
  const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|igshid|yclid|ref_src|ref_url|spm|s_cid)$/i;

  // Link text / href that marks an accessibility link. These are never
  // dropped as menu chrome and are always kept in the rebuilt main content.
  const A11Y_LINK_RE = /(skip to|skip navigation|skip content|skip main|skip menu|skip link|accessibility|access key|screen reader|text size|high contrast|a11y)/i;

  // Standalone promotional / marketing text blocks. These are dropped from
  // the payload (recorded as promo lines instead) so the rebuilt main page
  // leads with what the user came for.
  const PROMO_TAGS = new Set(['P', 'LI', 'H3', 'H4', 'H5', 'H6']);
  const PROMO_RE = new RegExp([
    "don'?t miss",
    "last-minute deals?",
    "deal of the day",
    "\\d+% off",
    "free shipping",
    "promo code",
    "coupon",
    "limited time",
    "act now",
    "sponsored",
    "sign ?up",
    "newsletter",
    "subscrib",
    "get the app",
    "download the app",
    "follow us",
    "join (our|the|\\d)",
    "\\b\\d+(?:[.,]\\d+)?[km]\\+?\\s+(?:original\\s+)?(?:recipes|followers|likes|members|subscribers|ratings|reviews|downloads|people)\\b"
  ].join('|'), 'i');

  const links = [];
  const promos = [];
  const promoSeen = new Set();
  const idByElement = new Map();
  const kindById = new Map();
  const menuSeenHrefs = new Set();
  const prefix = 'kc-' + Math.random().toString(36).slice(2, 6) + '-';
  let linkCounter = 0;

  // Pass state: pass 1 collects ids/links and includes menu blocks (the
  // "before" capture); pass 2 reuses the ids and drops menu blocks (the
  // "after" payload).
  let collect = true;
  let includeMenu = true;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) {
    return esc(s).replace(/"/g, '&quot;');
  }

  function cleanHref(href) {
    let out = href;
    try {
      const u = new URL(href);
      const toDelete = [];
      u.searchParams.forEach(function (_v, k) {
        if (TRACKING_PARAM.test(k)) toDelete.push(k);
      });
      toDelete.forEach(function (k) { u.searchParams.delete(k); });
      if (toDelete.length) out = u.toString();
    } catch (e) { /* keep as-is */ }
    if (out.length > MAX_HREF_CHARS) out = out.slice(0, MAX_HREF_CHARS);
    return out;
  }

  function cleanAlt(s) {
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > MAX_ALT_CHARS ? s.slice(0, MAX_ALT_CHARS - 1) + '…' : s;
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

  function linkTextOf(el) {
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isA11yLink(el, href) {
    return A11Y_LINK_RE.test(linkTextOf(el)) || A11Y_LINK_RE.test(el.getAttribute('aria-label') || '') ||
      (href ? A11Y_LINK_RE.test(href) : false);
  }

  // A list whose text is almost entirely link text (and has many links) is
  // a navigation/menu list rather than content.
  function isLinkDenseList(el) {
    const anchors = el.querySelectorAll('a');
    if (anchors.length < 5) return false;
    let linkText = 0;
    for (let i = 0; i < anchors.length; i++) {
      linkText += linkTextOf(anchors[i]).length;
    }
    const totalText = (el.textContent || '').replace(/\s+/g, ' ').trim().length;
    if (totalText === 0) return false;
    return linkText / totalText >= 0.8;
  }

  function isChromeBlock(el) {
    const tag = el.tagName;
    if (tag === 'NAV' || tag === 'FOOTER') return true;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (role === 'navigation' || role === 'contentinfo') return true;
    if (tag === 'UL' || tag === 'OL') return isLinkDenseList(el);
    return false;
  }

  function recordLink(el, href, kind) {
    if (idByElement.has(el)) return idByElement.get(el);
    const id = prefix + (++linkCounter);
    el.setAttribute('data-kc-id', id);
    idByElement.set(el, id);
    kindById.set(id, kind);
    links.push({
      id: id,
      href: href,
      text: linkTextOf(el).slice(0, 200),
      kind: kind
    });
    return id;
  }

  // Collect anchors inside a menu/chrome block. Returns the list of entries
  // recorded for this block (duplicates of already-seen menu hrefs are
  // skipped so repeated nav/footer lists are only kept once).
  function collectMenu(el) {
    const entries = [];
    const anchors = el.querySelectorAll('a');
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      if (isHidden(a)) continue;
      const hrefAttr = a.getAttribute('href');
      if (!hrefAttr) continue;
      const resolved = a.href || hrefAttr;
      if (!/^https?:/i.test(resolved)) continue;
      const text = linkTextOf(a);
      if (!text && !a.querySelector('img')) continue;

      if (isA11yLink(a, resolved)) {
        const id = recordLink(a, resolved, 'a11y');
        entries.push({ id: id, href: resolved, text: text || resolved });
        continue;
      }
      if (menuSeenHrefs.has(resolved)) continue;
      menuSeenHrefs.add(resolved);
      const id = recordLink(a, resolved, 'menu');
      entries.push({ id: id, href: resolved, text: text || resolved });
    }
    return entries;
  }

  // A short, link-free-of-structure text block whose wording is promotional.
  function isPromoBlock(el) {
    const text = linkTextOf(el);
    if (!text || text.length > 300) return false;
    if (el.querySelector('p, ul, ol, table, div, section, article')) return false;
    return PROMO_RE.test(text);
  }

  // Record a promo line: its text goes to the promo list, and any link inside
  // behaves like a menu link (shown under the collapsed "Site menu" group).
  function recordPromo(el) {
    const text = linkTextOf(el);
    if (!text || promoSeen.has(text)) return;
    promoSeen.add(text);
    const anchors = el.querySelectorAll('a');
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i];
      if (isHidden(a)) continue;
      const hrefAttr = a.getAttribute('href');
      if (!hrefAttr) continue;
      const resolved = a.href || hrefAttr;
      if (!/^https?:/i.test(resolved)) continue;
      if (isA11yLink(a, resolved)) {
        recordLink(a, resolved, 'a11y');
        continue;
      }
      if (menuSeenHrefs.has(resolved)) continue;
      menuSeenHrefs.add(resolved);
      recordLink(a, resolved, 'menu');
    }
    promos.push({ text: text.slice(0, 200) });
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

    if (isChromeBlock(el)) {
      const entries = collect ? collectMenu(el) : [];
      if (!includeMenu) return '';
      if (!entries.length) return '';
      let out = '\n<ul>\n';
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        out += '<li><a data-kc-id="' + e.id + '"' + (e.kind === 'a11y' ? ' data-kc-a11y="true"' : '') +
          ' href="' + escAttr(cleanHref(e.href)) + '">' + esc(e.text) + '</a></li>\n';
      }
      out += '</ul>\n';
      return out;
    }

    // Promo / marketing lines: kept out of the payload, listed later under
    // the collapsed "Site menu" group on the rebuilt page.
    if (PROMO_TAGS.has(tag) && isPromoBlock(el)) {
      if (collect) recordPromo(el);
      if (!includeMenu) return '';
      const text = linkTextOf(el);
      return text ? '\n<p>' + esc(text) + '</p>\n' : '';
    }

    if (tag === 'IMG') {
      const src = el.currentSrc || el.src || el.getAttribute('src') || '';
      if (!src || /^data:/i.test(src)) return '';
      const altAttr = el.getAttribute('alt');
      const alt = altAttr === null ? '' : cleanAlt(altAttr);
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

      let id = null;
      let kind = 'content';
      if (collect) {
        kind = isA11yLink(el, href) ? 'a11y' : 'content';
        id = recordLink(el, href, kind);
      } else {
        id = idByElement.get(el) || null;
        kind = id ? (kindById.get(id) || 'content') : 'content';
      }
      if (!id) return inner;

      return '<a data-kc-id="' + id + '"' + (kind === 'a11y' ? ' data-kc-a11y="true"' : '') +
        ' href="' + escAttr(cleanHref(href)) + '">' + inner + '</a>';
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

    // Everything else (div, section, article, span, header, ...) is
    // transparent: keep its children.
    const inner = walkChildren(el);
    if (!inner.trim()) return '';
    return '\n' + inner + '\n';
  }

  function normalize(raw) {
    // Protect <pre> content, collapse all other whitespace, then put newlines
    // around block boundaries so the result stays readable for the model.
    const preBlocks = [];
    let html = raw.replace(/<pre>[\s\S]*?<\/pre>/g, function (m) {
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
    return html;
  }

  function buildPass(withMenu, isCollect) {
    collect = isCollect;
    includeMenu = withMenu;
    let raw = '';
    const body = document.body || document.documentElement;
    if (body) raw = walkChildren(body);
    return normalize(raw);
  }

  // Pass 1: complete capture with menu blocks (and ids/links collected).
  const fullHtml = buildPass(true, true);
  // Pass 2: trimmed payload without menu blocks.
  let payload = buildPass(false, false);

  let truncated = false;
  if (payload.length > MAX_PAYLOAD_CHARS) {
    truncated = true;
    const cut = payload.lastIndexOf('\n', MAX_PAYLOAD_CHARS);
    payload = payload.slice(0, cut > 0 ? cut : MAX_PAYLOAD_CHARS) +
      '\n<!-- Kerbcut: capture truncated because the page was too long -->';
  }

  const charsBefore = fullHtml.length;
  const charsAfter = payload.length;
  const stats = {
    charsBefore: charsBefore,
    tokensBefore: Math.ceil(charsBefore * TOKENS_PER_CHAR),
    charsAfter: charsAfter,
    tokensAfter: Math.ceil(charsAfter * TOKENS_PER_CHAR),
    menuLinks: links.filter(function (l) { return l.kind === 'menu'; }).length,
    a11yLinks: links.filter(function (l) { return l.kind === 'a11y'; }).length,
    promoLines: promos.length,
    truncated: truncated
  };

  return {
    title: (document.title || '').trim(),
    url: location.href,
    html: payload,
    links: links,
    promos: promos,
    truncated: truncated,
    stats: stats
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { capturePage: capturePage };
}
