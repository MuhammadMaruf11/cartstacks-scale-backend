// Offline harness ONLY: `sanitize-html` is not installable here. Minimal stand-in (strips <script> blocks) so settings.service.ts loads;
// HTML sanitising itself is NOT tested by the Task 06 specs.
const sanitizeHtml: any = (html: string) => String(html).replace(/<script[\s\S]*?<\/script>/gi, '');
sanitizeHtml.defaults = { allowedTags: [], allowedAttributes: {} };
export default sanitizeHtml;
