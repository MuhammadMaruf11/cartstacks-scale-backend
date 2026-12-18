import sanitizeHtml from 'sanitize-html';

// Server-side allow-list for newsletter email HTML. The frontend editor is NOT trusted: everything that is
// stored or sent passes through here. Email-safe subset: text formatting, lists, links, https images and
// simple layout tables. No scripts, styles blocks, iframes, forms, event handlers, classes or ids.

const COLOR = [/^#[0-9a-f]{3,8}$/i, /^rgba?\(\s*\d{1,3}\s*(,\s*[\d.]+\s*){2,3}\)$/i, /^[a-z]{3,20}$/i];
const LEN = /^\d{1,4}(\.\d+)?(px|pt|em|rem|%)?$/;
const BOX = /^(-?\d{1,3}(\.\d+)?(px|pt|em|rem|%)?|auto)(\s+(-?\d{1,3}(\.\d+)?(px|pt|em|rem|%)?|auto)){0,3}$/;
const BORDER = /^\d{1,2}px\s+(solid|dashed|dotted)\s+(#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\([\d\s,.]+\))$/i;

const ALLOWED_STYLES = {
  color: COLOR,
  'background-color': COLOR,
  'text-align': [/^(left|right|center|justify)$/],
  'font-size': [LEN],
  'font-weight': [/^(normal|bold|[1-9]00)$/],
  'font-style': [/^(normal|italic)$/],
  'text-decoration': [/^(none|underline|line-through)$/],
  'line-height': [LEN],
  'font-family': [/^[\w\s,'"-]{1,100}$/],
  margin: [BOX],
  'margin-top': [BOX],
  'margin-bottom': [BOX],
  padding: [BOX],
  'padding-top': [BOX],
  'padding-bottom': [BOX],
  'padding-left': [BOX],
  'padding-right': [BOX],
  width: [LEN, /^auto$/],
  'max-width': [LEN],
  height: [LEN, /^auto$/],
  border: [BORDER],
  'border-collapse': [/^(collapse|separate)$/],
  'vertical-align': [/^(top|middle|bottom)$/],
  'list-style-type': [/^(disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|none)$/],
};

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'p', 'br', 'hr', 'span', 'div', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'small', 'sub', 'sup',
    'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
    'a', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    '*': ['style', 'align'],
    a: ['href', 'target', 'rel', 'title'],
    img: ['src', 'alt', 'width', 'height', 'title'],
    table: ['width', 'border', 'cellpadding', 'cellspacing', 'align', 'bgcolor'],
    td: ['colspan', 'rowspan', 'width', 'height', 'valign', 'bgcolor'],
    th: ['colspan', 'rowspan', 'width', 'height', 'valign', 'bgcolor'],
    ol: ['start', 'type'],
  },
  allowedStyles: { '*': ALLOWED_STYLES as never },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['https'] }, // externally loaded images must be HTTPS; no data: images (poor email support, bloats the DB)
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: { ...attribs, rel: 'noopener noreferrer nofollow', ...(attribs.href ? { target: '_blank' } : {}) },
    }),
  },
};

let lastIn: string | null = null;
let lastOut = '';

/** Sanitises email HTML. Memoises the last input so a 10k-recipient send parses the body once. */
export function sanitizeEmailHtml(html: string): string {
  if (html === lastIn) return lastOut;
  const out = sanitizeHtml(String(html ?? ''), OPTIONS).trim();
  lastIn = html;
  lastOut = out;
  return out;
}

/** Plain-text rendering (WhatsApp / SMS bodies and the email text alternative). */
let lastTextIn: string | null = null;
let lastTextOut = '';
export function htmlToPlainText(html: string): string {
  if (html === lastTextIn) return lastTextOut;
  const out = renderPlainText(html);
  lastTextIn = html;
  lastTextOut = out;
  return out;
}

function renderPlainText(html: string): string {
  const withBreaks = String(html ?? '').replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n');
  const text = sanitizeHtml(withBreaks, { allowedTags: [], allowedAttributes: {} });
  return text
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * Pure (no dependencies): puts the destination of every http(s) link after its text, so the plain-text alternative of
 * an email keeps the links ("Shop now (https://example.com/shop)"). Without this the text part loses every URL,
 * because stripping tags keeps only the link text. Runs on already-sanitised HTML; other schemes keep just the text.
 */
export function inlineLinkUrls(html: string): string {
  return String(html ?? '').replace(
    /<a\b[^>]*?\shref\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a\s*>/gi,
    (_m, href: string, inner: string) => {
      const url = href.replace(/&amp;/g, '&').trim();
      if (!/^https?:\/\//i.test(url)) return inner;
      const label = inner.replace(/<[^>]*>/g, '').trim();
      if (!label || label === url) return url;
      return `${inner} (${url})`;
    },
  );
}

/** Plain-text alternative of an EMAIL body: like htmlToPlainText, but link destinations are kept. */
let lastEmailTextIn: string | null = null;
let lastEmailTextOut = '';
export function htmlToEmailText(html: string): string {
  if (html === lastEmailTextIn) return lastEmailTextOut;
  const out = renderPlainText(inlineLinkUrls(html));
  lastEmailTextIn = html;
  lastEmailTextOut = out;
  return out;
}

/** True when the HTML has no visible text and no image (e.g. an editor's empty "<p><br></p>"). */
export function isBlankEmailHtml(html: string): boolean {
  const clean = sanitizeEmailHtml(html);
  return htmlToPlainText(clean).length === 0 && !/<img\b/i.test(clean);
}

const escAttr = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Marketing emails MUST carry a working unsubscribe link. It is appended AFTER sanitisation (the sanitiser would
 * rightly strip nothing here, but the footer is our own trusted markup) to both the HTML and the plain-text part.
 * `address` is the optional sender postal address (NEWSLETTER_FOOTER_ADDRESS), escaped like any other text.
 */
export function appendUnsubscribeFooter(
  html: string,
  text: string,
  url: string,
  address?: string,
): { html: string; text: string } {
  const addr = address ? `<br>${escAttr(address)}` : '';
  const footer =
    `<hr style="border:none;border-top:1px solid #e5e5e5;margin:24px 0 12px">` +
    `<p style="font-size:12px;line-height:1.5;color:#6b7280;text-align:center;margin:0">` +
    `You are receiving this email because you subscribed to marketing emails from CartStacks Scale. ` +
    `<a href="${escAttr(url)}" style="color:#6b7280;text-decoration:underline">Unsubscribe</a>${addr}</p>`;
  const t =
    `${text}\n\n--\nYou are receiving this email because you subscribed to marketing emails from CartStacks Scale.\n` +
    `Unsubscribe: ${url}${address ? `\n${address}` : ''}`;
  return { html: html + footer, text: t };
}
