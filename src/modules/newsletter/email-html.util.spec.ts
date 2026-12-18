import { htmlToEmailText, htmlToPlainText, inlineLinkUrls, isBlankEmailHtml, sanitizeEmailHtml } from './email-html.util';

describe('sanitizeEmailHtml (images, links, tables)', () => {
  it('keeps https images but drops http, protocol-relative and data: images', () => {
    expect(sanitizeEmailHtml('<img src="https://cdn.x.com/a.png" alt="a">').includes('src="https://cdn.x.com/a.png"')).toBe(true);
    expect(sanitizeEmailHtml('<img src="http://cdn.x.com/a.png">').includes('src=')).toBe(false);
    expect(sanitizeEmailHtml('<img src="//cdn.x.com/a.png">').includes('src=')).toBe(false);
    expect(sanitizeEmailHtml('<img src="data:image/png;base64,AAAA">').includes('src=')).toBe(false);
  });
  it('rejects unsafe link schemes, keeps mailto/tel/https', () => {
    expect(sanitizeEmailHtml('<a href="vbscript:x">a</a><a href="data:text/html,x">b</a>').includes('href')).toBe(false);
    expect(sanitizeEmailHtml('<a href="mailto:a@b.com">a</a><a href="tel:+8801">b</a>').includes('mailto:a@b.com')).toBe(true);
  });
  it('keeps normal editor tables and list styles', () => {
    const out = sanitizeEmailHtml('<table style="border-collapse:collapse;width:100%"><tr><td style="border:1px solid #ddd;width:50%">x</td></tr></table><ul style="list-style-type:disc"><li>a</li></ul>');
    expect(out.includes('<table')).toBe(true);
    expect(out.includes('border:1px solid #ddd')).toBe(true);
    expect(out.includes('list-style-type:disc')).toBe(true);
  });
  it('is idempotent (re-sanitising old or new content gives the same result)', () => {
    const once = sanitizeEmailHtml('<p style="color:red">Hi <a href="https://x.com">x</a><script>1</script></p>');
    expect(sanitizeEmailHtml(once)).toBe(once);
  });
});

describe('sanitizeEmailHtml', () => {
  it('removes scripts, event handlers and javascript: links', () => {
    const out = sanitizeEmailHtml('<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:alert(1)">l</a></p>');
    expect(out.includes('script')).toBe(false);
    expect(out.includes('onclick')).toBe(false);
    expect(out.includes('javascript')).toBe(false);
  });
  it('keeps safe formatting and hardens links', () => {
    const out = sanitizeEmailHtml('<h2>T</h2><p><strong>b</strong> <a href="https://x.com">x</a></p><ul><li>1</li></ul>');
    expect(out.includes('<h2>T</h2>')).toBe(true);
    expect(out.includes('rel="noopener noreferrer nofollow"')).toBe(true);
    expect(out.includes('<li>1</li>')).toBe(true);
  });
  it('drops unsafe styles, iframes and data: images', () => {
    const out = sanitizeEmailHtml('<p style="color:red;background:url(javascript:x);position:fixed">a</p><iframe src="https://e.com"></iframe><img src="data:image/png;base64,AAAA">');
    expect(out.includes('color:red')).toBe(true);
    expect(out.includes('url(')).toBe(false);
    expect(out.includes('position')).toBe(false);
    expect(out.includes('iframe')).toBe(false);
    expect(out.includes('data:')).toBe(false);
  });
  it('renders plain text and detects blank editor output', () => {
    expect(htmlToPlainText('<p>Hello&nbsp;<b>you</b></p><p>Bye</p>')).toBe('Hello you\nBye');
    expect(htmlToPlainText('<p>A&nbsp;<b> B</b></p><p>C  D</p>')).toBe('A B\nC D');
    expect(isBlankEmailHtml('<p><br></p>')).toBe(true);
    expect(isBlankEmailHtml('<p>x</p>')).toBe(false);
  });
});

describe('plain-text alternative keeps link destinations', () => {
  it('appends the https URL after the link text', () => {
    expect(inlineLinkUrls('<p><a href="https://x.com/shop?a=1&amp;b=2" target="_blank">Shop now</a></p>')).toBe('<p>Shop now (https://x.com/shop?a=1&b=2)</p>');
  });
  it('does not repeat a URL that is already the link text, and drops non-http schemes', () => {
    expect(inlineLinkUrls('<a href="https://x.com">https://x.com</a>')).toBe('https://x.com');
    expect(inlineLinkUrls('<a href="mailto:a@b.com">mail us</a>')).toBe('mail us');
  });
  it('htmlToEmailText renders the same text as htmlToPlainText plus the link URLs', () => {
    expect(htmlToEmailText('<p>Hello&nbsp;<b>you</b></p><p>Bye</p>')).toBe(htmlToPlainText('<p>Hello&nbsp;<b>you</b></p><p>Bye</p>'));
    expect(htmlToEmailText('<p>See <a href="https://x.com/a">our offer</a></p>')).toBe('See our offer (https://x.com/a)');
  });
});

describe('what the Jodit composer produces survives sanitisation (preview == stored == sent)', () => {
  const jodit =
    '<h2 style="text-align: center;">Winter sale</h2>' +
    '<p style="text-align: justify;">Save <strong>20%</strong> on <em>everything</em>, <u>today</u> only. ' +
    '<span style="font-size: 18px; color: rgb(220, 38, 38); font-family: Arial, Helvetica, sans-serif;">Big</span> ' +
    '<a href="https://shop.example/sale?a=1&amp;b=2" target="_blank" rel="noopener">Shop now</a></p>' +
    '<ul><li>One</li><li>Two</li></ul>' +
    '<table style="width: 100%; border-collapse: collapse;"><tbody><tr><td style="width: 50%; border: 1px solid #ddd; padding: 8px;">A</td><td style="width: 50%;">B</td></tr></tbody></table>' +
    '<p><img src="https://res.cloudinary.com/demo/image/upload/a.jpg" alt="Sale" style="width: 300px;" width="300"></p>';
  it('keeps headings, alignment, bold/italic/underline, colours, sizes, lists, tables, https images and safe links', () => {
    const out = sanitizeEmailHtml(jodit);
    for (const needle of ['<h2', 'text-align:center', '<strong>20%</strong>', '<em>everything</em>', '<u>today</u>', 'font-size:18px', 'color:rgb(220, 38, 38)', '<ul>', '<table', 'border:1px solid #ddd', 'src="https://res.cloudinary.com/demo/image/upload/a.jpg"', 'href="https://shop.example/sale?a=1&amp;b=2"'])
      expect(out.replace(/: /g, ':').includes(needle.replace(/: /g, ':'))).toBe(true);
  });
  it('is idempotent on real editor output, and the plain-text part keeps the link', () => {
    const once = sanitizeEmailHtml(jodit);
    expect(sanitizeEmailHtml(once)).toBe(once);
    expect(htmlToEmailText(once)).toContain('Shop now (https://shop.example/sale?a=1&b=2)');
  });
});
