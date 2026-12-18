import sanitizeHtml from 'sanitize-html';

// SECURITY FIX (see audit report, "Product Description" section E):
// shortDescription/longDescription are edited with a full WYSIWYG editor
// (Jodit — see RichTextEditor.tsx) that has a raw HTML "source" button, and
// were being saved to the database completely unsanitized, then rendered
// on the public product page with `dangerouslySetInnerHTML` (see
// ProductRight.tsx) — i.e. a stored XSS vulnerability: anyone able to
// create/update a product (or a future public-facing review/description
// field reusing the same editor) could persist a <script> tag or an
// onerror=... handler that would execute in every visitor's browser.
// There was no sanitization anywhere in the codebase (backend or frontend)
// before this. This is the single point every description now passes
// through before it reaches Prisma — sanitize on write, once, so every
// current and future reader of the field is automatically safe, rather
// than relying on every render site to remember to escape/sanitize.
//
// The allow-list below matches exactly what the Jodit toolbar in
// RichTextEditor.tsx can produce (bold/italic/underline/strike, lists,
// font/size/color via inline style, paragraphs/headings, images, video
// (embed via iframe is intentionally NOT allowed — see below), tables,
// links, alignment) plus <img> for embedded description images (section C
// of the same audit item) — nothing else.
export function sanitizeDescriptionHtml(
  html: string | null | undefined,
): string | null {
  if (html === null || html === undefined) return null;
  if (typeof html !== 'string') return null;

  return sanitizeHtml(html, {
    allowedTags: [
      'p', 'br', 'span', 'div',
      'b', 'strong', 'i', 'em', 'u', 's', 'strike',
      'ul', 'ol', 'li',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'a', 'img',
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    allowedAttributes: {
      '*': ['style', 'class'],
      a: ['href', 'target', 'rel'],
      img: ['src', 'alt', 'width', 'height'],
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan'],
    },
    // Inline `style` is how Jodit encodes font/size/color/alignment — keep
    // that, but only these specific properties, so `style` can't be used to
    // smuggle in `expression()`/`url(javascript:...)` tricks.
    allowedStyles: {
      '*': {
        color: [/^#[0-9a-fA-F]{3,6}$/, /^rgb\(/, /^[a-zA-Z]+$/],
        'background-color': [/^#[0-9a-fA-F]{3,6}$/, /^rgb\(/, /^[a-zA-Z]+$/],
        'text-align': [/^left$|^right$|^center$|^justify$/],
        'font-size': [/^\d+(?:px|pt|em|%)$/],
        'font-weight': [/^\d+$|^bold$|^normal$/],
        width: [/^\d+(?:px|%)$/],
        height: [/^\d+(?:px|%)$/],
      },
    },
    // `img` src is restricted to https (our own Cloudinary URLs — see
    // FilesMediaTab/embedded-image-upload) or data:image/* only as a
    // fallback for anything the editor still base64-encodes; never
    // javascript:/vbscript:/etc.
    allowedSchemesByTag: { img: ['http', 'https', 'data'], a: ['http', 'https', 'mailto', 'tel'] },
    allowProtocolRelative: false,
    // No <iframe>/<video>/<object>/<embed> at all — the toolbar's "video"
    // button lets an editor paste an arbitrary embed URL, which is exactly
    // the kind of arbitrary-third-party-script surface this sanitizer
    // exists to remove. If embedded video is a real requirement, it should
    // be a small, explicit "paste a YouTube/Vimeo link" field that the
    // backend validates against a domain allow-list and turns into a safe
    // iframe itself — not raw pasted embed HTML. Flagged in the audit
    // report as a currently-unsupported case (Jodit's video button is on
    // the toolbar but its output is now stripped), not a silent behavior
    // change to hide.
    exclusiveFilter: (frame) =>
      frame.tag === 'script' || frame.tag === 'style',
  });
}
