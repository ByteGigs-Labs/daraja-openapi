// Builds the docs site into site/: the landing page, one page per guide, one
// page per API operation (generated from the spec), one page per SDK, a search
// index, and a redirect for old single-page reference links. Every internal
// link is checked at the end; a broken one fails the build.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import hljs from "highlight.js";
import { Marked } from "marked";
import { parse } from "yaml";

const OUT = "site";
const SPEC_PATH = "spec/daraja.openapi.yaml";
const REPO = "https://github.com/ByteGigs-Labs/daraja-openapi";
const spec = parse(readFileSync(SPEC_PATH, "utf8"));

// --- helpers -------------------------------------------------------------------

const escape = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const slugify = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const decodeEntities = (text) =>
  text.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]);

const highlight = (code, lang) => {
  const language = hljs.getLanguage(lang) ? lang : "plaintext";
  return hljs.highlight(code, { language }).value;
};

const formatDate = (value) =>
  new Date(value).toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Nairobi" });

/** Renders Markdown, collecting h2/h3 headings for "On this page". */
function renderMarkdown(source) {
  const toc = [];
  const seen = new Map();
  const marked = new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        if (depth === 1) return ""; // the page title comes from the layout
        // Plain text from the tokens, never by stripping tags out of HTML.
        const text = decodeEntities(this.parser.parseInline(tokens, this.parser.textRenderer));
        let id = slugify(text) || "section";
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        if (n) id = `${id}-${n}`;
        if (depth <= 3) toc.push({ depth, id, text });
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${html}</h${depth}>\n`;
      },
      code({ text, lang }) {
        return `<pre class="code"><code class="language-${escape(lang || "text")}">${highlight(text, lang || "plaintext")}</code></pre>\n`;
      },
      // Raw HTML in Markdown is shown as text: content can't add scripts or
      // markup to the site. Only the build's own tab-set markers pass.
      html({ text }) {
        return /^\s*<!--tabset:\d+-->\s*$/.test(text) ? text : escape(text);
      },
      table(token) {
        const head = token.header.map((cell) => `<th scope="col">${this.parser.parseInline(cell.tokens)}</th>`).join("");
        const body = token.rows
          .map((row) => `<tr>${row.map((cell) => `<td>${this.parser.parseInline(cell.tokens)}</td>`).join("")}</tr>`)
          .join("");
        return `<div class="table-scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>\n`;
      },
    },
  });

  // ":::tabs / @tab Name / ``` ... ``` / :::" becomes a keyboard-accessible tab set.
  let group = 0;
  const rendered = [];
  const withTabs = source.replace(/^:::tabs\n([\s\S]*?)^:::\s*$/gm, (_, inner) => {
    group += 1;
    const tabs = inner.split(/^@tab /m).filter((part) => part.trim());
    const buttons = tabs
      .map((part, i) => {
        const name = part.split("\n")[0].trim();
        return `<button role="tab" id="t${group}-${i}" aria-controls="p${group}-${i}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" data-lang="${escape(name)}">${escape(name)}</button>`;
      })
      .join("");
    const panels = tabs
      .map((part, i) => {
        const body = part.split("\n").slice(1).join("\n");
        return `<div role="tabpanel" id="p${group}-${i}" aria-labelledby="t${group}-${i}" tabindex="0"${i === 0 ? "" : " hidden"}>${marked.parse(body)}</div>`;
      })
      .join("");
    // Rendered tab sets wait outside the Markdown pass, so a blank line in a
    // sample can't end the HTML block and turn the rest into paragraphs.
    rendered.push(`<div class="tabset"><div role="tablist" aria-label="Language">${buttons}</div>${panels}</div>`);
    return `\n<!--tabset:${rendered.length - 1}-->\n`;
  });

  const html = marked.parse(withTabs).replace(/<!--tabset:(\d+)-->/g, (_, i) => rendered[Number(i)]);
  const title = (source.match(/^# (.+)$/m) ?? [])[1] ?? "";
  return { html, toc, title };
}

const inline = (text) => (text ? new Marked().parseInline(String(text)) : "");

// --- the spec ------------------------------------------------------------------

const deref = (node) => {
  let current = node;
  const seen = new Set();
  while (current && current.$ref) {
    if (seen.has(current.$ref)) break;
    seen.add(current.$ref);
    current = current.$ref.replace(/^#\//, "").split("/").reduce((obj, key) => obj?.[key], spec);
  }
  return current ?? {};
};

function typeLabel(schema) {
  const s = deref(schema);
  if (s.oneOf) return s.oneOf.map(typeLabel).join(" or ");
  if (s.type === "array") return `array of ${typeLabel(s.items)}`;
  if (Array.isArray(s.type)) return s.type.join(" or ");
  if (s.type) return s.format ? `${s.type} (${s.format})` : s.type;
  return s.properties ? "object" : "any";
}

function constraints(schema) {
  const s = deref(schema);
  const out = [];
  if (s.enum) out.push(s.enum.length === 1 ? `Always \`${s.enum[0]}\`` : `One of ${s.enum.map((v) => `\`${v}\``).join(", ")}`);
  if (s.minLength != null && s.maxLength != null) out.push(`${s.minLength}–${s.maxLength} characters`);
  else if (s.maxLength != null) out.push(`Up to ${s.maxLength} characters`);
  else if (s.minLength != null && s.minLength > 1) out.push(`At least ${s.minLength} characters`);
  if (s.minimum != null) out.push(`At least ${s.minimum}`);
  if (s.maximum != null) out.push(`At most ${s.maximum}`);
  if (s.pattern) out.push(`Matches \`${s.pattern}\``);
  return out;
}

/** Rows of a field table: nested objects become dotted names, lists get []. */
function fieldRows(schema, prefix = "", depth = 0) {
  const s = deref(schema);
  const rows = [];
  const required = new Set(s.required ?? []);
  for (const [name, prop] of Object.entries(s.properties ?? {})) {
    const resolved = deref(prop);
    const description = [prop.description ?? resolved.description, ...constraints(prop).map((c) => `${c}.`)]
      .filter(Boolean)
      .join(" ");
    rows.push({ name: prefix + name, type: typeLabel(prop), required: required.has(name), description });
    if (depth >= 3) continue;
    if (resolved.properties) rows.push(...fieldRows(resolved, `${prefix}${name}.`, depth + 1));
    const listOf = resolved.type === "array" ? deref(resolved.items) : null;
    if (listOf?.properties) rows.push(...fieldRows(listOf, `${prefix}${name}[].`, depth + 1));
    for (const option of resolved.oneOf ?? []) {
      const o = deref(option);
      const nested = o.type === "array" ? deref(o.items) : o;
      if (nested.properties) {
        rows.push(...fieldRows(nested, `${prefix}${name}[].`, depth + 1));
        break;
      }
    }
  }
  return rows;
}

const fieldTable = (schema) => {
  const rows = fieldRows(schema);
  if (!rows.length) return "";
  const body = rows
    .map(
      (r) =>
        `<tr><td><code>${escape(r.name)}</code></td><td>${escape(r.type)}${r.required ? '<span class="req">Required</span>' : ""}</td><td>${inline(r.description)}</td></tr>`,
    )
    .join("");
  return `<div class="table-scroll"><table class="fields"><thead><tr><th scope="col">Field</th><th scope="col">Type</th><th scope="col">Description</th></tr></thead><tbody>${body}</tbody></table></div>`;
};

const json = (value) => `<pre class="code"><code class="language-json">${highlight(JSON.stringify(value, null, 2), "json")}</code></pre>`;
const bash = (text) => `<pre class="code"><code class="language-bash">${highlight(text, "bash")}</code></pre>`;

const SLUGS = {
  generateAccessToken: "access-token",
  stkPush: "stk-push",
  stkPushQuery: "stk-push-query",
  c2bRegisterUrl: "c2b-register-url",
  c2bSimulate: "c2b-simulate",
  b2cPayment: "b2c-payment",
  b2bPayment: "b2b-payment",
  reversal: "reversal",
  transactionStatus: "transaction-status",
  accountBalance: "account-balance",
  dynamicQr: "dynamic-qr",
};

// The method each SDK uses; null where the generated client is the way in.
const METHODS = {
  generateAccessToken: ["accessToken()", "access_token()", "accessToken()", "accessToken()", "accessToken()"],
  stkPush: ["stkPush()", "stk_push()", "stkPush()", "stkPush()", "stkPush()"],
  stkPushQuery: ["stkQuery(), waitForStkResult()", "stk_query(), wait_for_stk_result()", "stkQuery(), waitForStkResult()", "stkQuery(), waitForStkResult()", "stkQuery(), waitForStkResult()"],
  c2bRegisterUrl: ["c2bRegisterUrls()", "c2b_register_urls()", "c2bRegisterUrls()", "c2bRegisterUrls()", "c2bRegisterURLs()"],
  c2bSimulate: ["c2bSimulate()", "c2b_simulate()", "c2bSimulate()", "c2bSimulate()", null],
  b2cPayment: ["b2cPayment()", "b2c_payment()", "b2cPayment()", "b2cPayment()", "b2cPayment()"],
  b2bPayment: ["b2bPayment()", "b2b_payment()", "b2bPayment()", "b2bPayment()", null],
  reversal: ["reversal()", "reversal()", "reversal()", "reversal()", null],
  transactionStatus: ["transactionStatus()", "transaction_status()", "transactionStatus()", "transactionStatus()", "transactionStatus()"],
  accountBalance: ["accountBalance()", "account_balance()", "accountBalance()", "accountBalance()", "accountBalance()"],
  dynamicQr: ["dynamicQr()", "dynamic_qr()", "dynamicQr()", "dynamicQr()", "dynamicQR()"],
};
const LANGS = ["TypeScript", "Python", "PHP", "Kotlin", "Swift"];

function operationPage(method, path, op) {
  const toc = [];
  const heading = (level, id, title) => {
    toc.push({ depth: level, id, text: title });
    return `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${escape(title)}</h${level}>`;
  };
  // A section is a heading, then the explanation beside its examples. In the
  // two-column layout the examples sit on the right; stacked, they follow.
  const row = (headingHtml, text, code = []) =>
    `<section class="op-row">${headingHtml}<div class="op-grid"><div class="op-text">${text.join("\n")}</div>${
      code.length ? `<div class="op-code">${code.join("\n")}</div>` : ""
    }</div></section>`;
  const label = (text) => `<p class="code-label">${escape(text)}</p>`;
  const parts = [];

  const verified = op["x-daraja-verified"];
  parts.push(
    `<div class="endpoint"><span class="method">${method.toUpperCase()}</span><code>${escape(path)}</code></div>`,
    `<p class="verified ${verified ? "yes" : "no"}">${verified ? `Checked against the Safaricom sandbox on ${formatDate(verified)}` : "Not yet checked against the sandbox"}${op["x-daraja-sandbox-only"] ? ". Sandbox only: not available in production" : ""}</p>`,
  );
  if (op.description) parts.push(new Marked().parse(op.description));

  const methods = METHODS[op.operationId] ?? [];
  parts.push(
    row(heading(2, "in-the-sdks", "In the SDKs"), [
      `<div class="table-scroll"><table><thead><tr><th scope="col">SDK</th><th scope="col">Method</th></tr></thead><tbody>${LANGS.map(
        (lang, i) =>
          `<tr><td><a href="../../sdks/${lang.toLowerCase()}/">${lang}</a></td><td>${methods[i] ? `<code>${escape(methods[i])}</code>` : `Through the generated client: <code>daraja.raw.${escape(op.operationId)}()</code>`}</td></tr>`,
      ).join("")}</tbody></table></div>`,
    ]),
  );

  // Request
  const servers = `<div class="table-scroll"><table><thead><tr><th scope="col">Environment</th><th scope="col">URL</th></tr></thead><tbody>${spec.servers
    .map((s) => `<tr><td>${escape(s.description ?? "")}</td><td><code>${escape(s.url + path)}</code></td></tr>`)
    .join("")}</tbody></table></div>`;
  if (op.operationId === "generateAccessToken") {
    parts.push(
      row(
        heading(2, "request", "Request"),
        [servers, `<p>Authenticate with HTTP Basic: your consumer key and secret. The query string must be <code>grant_type=client_credentials</code>.</p>`],
        [label("Example"), bash(`curl -u "$DARAJA_CONSUMER_KEY:$DARAJA_CONSUMER_SECRET" \\\n  "https://sandbox.safaricom.co.ke${path}?grant_type=client_credentials"`)],
      ),
    );
  } else {
    const body = op.requestBody?.content?.["application/json"];
    const code = [];
    if (body?.example) {
      code.push(
        label("Example request"),
        bash(
          `curl -X POST "https://sandbox.safaricom.co.ke${path}" \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body.example, null, 2).replace(/'/g, "'\\''")}'`,
        ),
      );
    }
    parts.push(
      row(
        heading(2, "request", "Request"),
        [servers, `<p>Send the access token as <code>Authorization: Bearer &lt;token&gt;</code>, and the body as JSON.</p>`, body ? fieldTable(body.schema) : ""],
        code,
      ),
    );
  }

  // Response
  const ok = deref(op.responses["200"]);
  const okBody = ok.content?.["application/json"];
  const text = [];
  if (ok.description) text.push(new Marked().parse(ok.description));
  if (okBody?.schema) text.push(fieldTable(okBody.schema));
  const errors = Object.entries(op.responses).filter(([code]) => code !== "200");
  if (errors.length) {
    text.push(
      heading(3, "errors", "Errors"),
      `<div class="table-scroll"><table><thead><tr><th scope="col">Status</th><th scope="col">Meaning</th></tr></thead><tbody>${errors
        .map(([code, response]) => {
          const r = deref(response);
          const first = String(r.description ?? "").split(/\n\s*\n/)[0];
          return `<tr><td><code>${code}</code></td><td>${inline(first)}</td></tr>`;
        })
        .join("")}</tbody></table></div>`,
      `<p>See <a href="../../guide/errors/">errors and rate limits</a> for what to do with each.</p>`,
    );
  }
  parts.push(row(heading(2, "response", "Response"), text, okBody?.example ? [label("Example response"), json(okBody.example)] : []));

  // Callbacks
  const callbacks = Object.entries(op.callbacks ?? {});
  if (callbacks.length) {
    parts.push(
      row(heading(2, "callbacks", callbacks.length > 1 ? "Callbacks" : "Callback"), [
        `<p>Daraja calls these on your server. They are not signed: confirm with Daraja before you act on one. See <a href="../../guide/callbacks/">handling callbacks</a>.</p>`,
      ]),
    );
    for (const [name, raw] of callbacks) {
      const callback = deref(raw);
      for (const [expression, item] of Object.entries(callback)) {
        const post = item.post ?? {};
        const id = `callback-${slugify(name)}`;
        const cbText = [`<p class="sent-to">Sent to <code>${escape(expression.replace(/^\{\$request\.body#\//, "").replace(/\}$/, ""))}</code> from your request.</p>`];
        if (post.description) cbText.push(new Marked().parse(post.description));
        const content = post.requestBody?.content?.["application/json"];
        if (content?.schema) cbText.push(fieldTable(content.schema));
        const cbCode = [];
        if (content?.example) cbCode.push(label("Example body"), json(content.example));
        const reply = post.responses?.["200"]?.content?.["application/json"];
        if (reply?.schema) {
          cbText.push(`<p>Your answer:</p>`, fieldTable(reply.schema));
          if (reply.example) cbCode.push(label("Example answer"), json(reply.example));
        }
        parts.push(row(heading(3, id, post.summary ?? name), cbText, cbCode));
      }
    }
  }
  return { html: parts.join("\n"), toc, title: op.summary, reference: true };
}

// --- the pages, in reading order ---------------------------------------------------

const guide = (slug, file) => ({ path: `guide/${slug}/`, source: () => renderMarkdown(readFileSync(`docs/content/${file}`, "utf8")) });

/** A package README as a page: its H1 becomes the page title, its licence section goes. */
function readmePage(slug, file, title) {
  return {
    path: `sdks/${slug}/`,
    source: () => {
      let text = readFileSync(file, "utf8");
      text = text.replace(/^# .+$/m, `# ${title}`);
      text = text.replace(/^## License[\s\S]*$/m, "");
      text = text.replace(/\]\((\.\.\/)+([^)]+)\)/g, (_, __, target) => `](${REPO}/blob/main/${target})`);
      text = text.replace(/\]\((?!https?:|#|\.\.?\/)([^)]+)\)/g, (_, target) => `](${REPO}/blob/main/${dirname(file)}/${target})`);
      return renderMarkdown(text);
    },
  };
}

const reference = [];
for (const tag of spec.tags) {
  const pages = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (op?.operationId && (op.tags ?? []).includes(tag.name)) {
        pages.push({ path: `reference/${SLUGS[op.operationId]}/`, operationId: op.operationId, source: () => operationPage(method, path, op) });
      }
    }
  }
  reference.push({ title: tag.name, pages });
}

const NAV = [
  { title: "Get started", pages: [guide("introduction", "introduction.md"), guide("quick-start", "quick-start.md"), guide("credentials", "credentials.md")] },
  {
    title: "Guides",
    pages: [
      guide("callbacks", "callbacks.md"),
      guide("testing", "testing.md"),
      guide("payouts", "payouts.md"),
      guide("errors", "errors.md"),
      guide("security", "security.md"),
      guide("verification", "verification.md"),
    ],
  },
  { title: "API reference", groups: reference },
  {
    title: "SDKs",
    pages: [
      { path: "sdks/typescript/", source: () => renderMarkdown(readFileSync("docs/content/sdk-typescript.md", "utf8")) },
      readmePage("python", "packages/python/README.md", "Python"),
      readmePage("php", "packages/php/README.md", "PHP"),
      readmePage("kotlin", "packages/kotlin/README.md", "Kotlin"),
      readmePage("swift", "packages/swift/README.md", "Swift"),
    ],
  },
  { title: "Project", pages: [guide("contributing", "contributing.md")] },
];

// Render everything first, so the sidebar and prev/next know every title.
const flat = [];
for (const section of NAV) {
  const groups = section.groups ?? [{ title: null, pages: section.pages }];
  for (const group of groups) {
    for (const page of group.pages) {
      const rendered = page.source();
      Object.assign(page, rendered, { section: section.title, group: group.title });
      flat.push(page);
    }
  }
}

// --- layout -------------------------------------------------------------------------

const rel = (from, to) => {
  const r = posix.relative(from || ".", to || ".");
  return (r === "" ? "." : r) + "/";
};

const icon = {
  chevron: '<svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  moon: '<svg viewBox="0 0 20 20" aria-hidden="true"><path class="i-moon" d="M15.5 12.5A6.5 6.5 0 0 1 7.5 4.5a6.5 6.5 0 1 0 8 8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><g class="i-sun" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="10" cy="10" r="3.2"/><path d="M10 2.5v1.8M10 15.7v1.8M2.5 10h1.8M15.7 10h1.8M4.7 4.7l1.3 1.3M14 14l1.3 1.3M4.7 15.3L6 14M14 6l1.3-1.3"/></g></svg>',
  sidebar: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 4v12" stroke="currentColor" stroke-width="1.5"/><path d="M14 8l-2 2 2 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  stacked: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="3.5" width="14" height="5.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="3" y="11" width="14" height="5.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  split: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.75" y="3.5" width="6.5" height="13" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="10.75" y="3.5" width="6.5" height="13" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  expand: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 8l4-4 4 4M6 12l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

/** Sections and API groups fold open and shut; the one holding this page starts open. */
function sidebar(current) {
  const link = (page) =>
    `<li><a href="${rel(current.path, page.path)}"${page === current ? ' aria-current="page"' : ""}>${escape(page.title)}</a></li>`;
  return NAV.map((section) => {
    const groups = section.groups ?? [{ title: null, pages: section.pages }];
    const holds = groups.some((g) => g.pages.includes(current));
    const inner = groups
      .map((g) => {
        if (!g.title) return g.pages.map(link).join("");
        const open = g.pages.includes(current);
        return `<li><details class="nav-group" data-key="${escape(slugify(section.title + "-" + g.title))}"${open ? " open" : ""}><summary>${icon.chevron}<span>${escape(g.title)}</span></summary><ul>${g.pages.map(link).join("")}</ul></details></li>`;
      })
      .join("");
    // Guides start open; the long API reference starts shut unless you are in it.
    const open = holds || section.title !== "API reference";
    return `<details class="nav-section" data-key="${escape(slugify(section.title))}"${open ? " open" : ""}><summary>${icon.chevron}<span>${escape(section.title)}</span></summary><ul>${inner}</ul></details>`;
  }).join("");
}

function layout(page, index) {
  const root = rel(page.path, "");
  const prev = flat[index - 1];
  const next = flat[index + 1];
  const toc = page.toc.length
    ? `<nav class="toc" aria-label="On this page"><p>On this page</p><ul>${page.toc
        .map((h) => `<li class="d${h.depth}"><a href="#${h.id}">${escape(h.text)}</a></li>`)
        .join("")}</ul></nav>`
    : "";
  const crumbs = [page.section, page.group].filter(Boolean).map(escape).join(" / ");
  const pager = `<nav class="pager" aria-label="Previous and next">${
    prev ? `<a class="prev" href="${rel(page.path, prev.path)}" rel="prev"><span>Previous</span>${escape(prev.title)}</a>` : "<span></span>"
  }${next ? `<a class="next" href="${rel(page.path, next.path)}" rel="next"><span>Next</span>${escape(next.title)}</a>` : "<span></span>"}</nav>`;
  const source = page.operationId
    ? `${REPO}/blob/main/${SPEC_PATH}`
    : page.path.startsWith("sdks/") && page.path !== "sdks/typescript/"
      ? `${REPO}/blob/main/packages/${page.path.split("/")[1]}/README.md`
      : `${REPO}/blob/main/docs/content/${page.path === "sdks/typescript/" ? "sdk-typescript" : page.path.split("/")[1]}.md`;
  const themeButton = (cls) =>
    `<button class="tool theme-toggle ${cls}" type="button" aria-label="Switch to dark mode" title="Switch to dark mode">${icon.moon}</button>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(page.title)} · daraja-openapi</title>
<meta name="description" content="${escape(page.title)}: daraja-openapi documentation for Safaricom's Daraja (M-PESA) API.">
<script>
  // Applied before paint so a saved theme or layout never flashes.
  (function (d) {
    try {
      var s = localStorage;
      var t = s.getItem("daraja.theme");
      d.dataset.theme = t || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      d.dataset.layout = s.getItem("daraja.layout") || "split";
      if (s.getItem("daraja.sidebar") === "hidden") d.dataset.sidebar = "hidden";
    } catch (e) {}
  })(document.documentElement);
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600;12..96,800&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="${root}assets/docs.css">
</head>
<body data-root="${root}"${page.reference ? ' class="is-reference"' : ""}>
<a class="skip" href="#content">Skip to content</a>
<header class="mobile-bar">
  <button class="menu" type="button" aria-controls="sidebar" aria-expanded="false">Menu</button>
  <a class="brand" href="${root}">daraja<span>-openapi</span></a>
  ${themeButton("")}
</header>
<div class="shell">
  <aside class="sidebar" id="sidebar" aria-label="Documentation">
    <div class="side-head">
      <a class="brand" href="${root}">daraja<span>-openapi</span></a>
      <span class="version">v${escape(spec.info.version)}</span>
    </div>
    <div class="search">
      <label class="sr-only" for="search">Search the docs</label>
      <input id="search" type="search" placeholder="Search  /" autocomplete="off" aria-controls="search-results">
      <ul id="search-results" class="search-results" hidden></ul>
    </div>
    <div class="nav-tools">
      <button class="expand-all" type="button">${icon.expand}<span>Expand all</span></button>
    </div>
    <nav class="side-nav">${sidebar(page)}</nav>
    <div class="side-foot">
      <a href="${REPO}">GitHub</a>
      <div class="tools" role="group" aria-label="View">
        ${themeButton("")}
        <button class="tool hide-sidebar" type="button" aria-label="Hide sidebar" title="Hide sidebar">${icon.sidebar}</button>
        <span class="layout-toggle" role="group" aria-label="Layout">
          <button class="tool" type="button" data-layout="stacked" aria-pressed="false" aria-label="Stacked layout" title="Stacked: examples below the text">${icon.stacked}</button>
          <button class="tool" type="button" data-layout="split" aria-pressed="false" aria-label="Two-column layout" title="Two columns: examples beside the text">${icon.split}</button>
        </span>
      </div>
    </div>
  </aside>
  <button class="tool show-sidebar" type="button" aria-label="Show sidebar" title="Show sidebar" aria-controls="sidebar">${icon.sidebar}</button>
  <main id="content" class="content">
    <div class="page-head">
      <p class="crumbs">${crumbs}</p>
      <nav class="page-links" aria-label="Site"><a href="${root}guide/quick-start/">Quick start</a><a href="${root}reference/stk-push/">API reference</a></nav>
    </div>
    <h1>${escape(page.title)}</h1>
    ${page.html}
    ${pager}
    <p class="edit"><a href="${source}">View the source of this page</a></p>
    <footer class="footer"><p>Built by ByteGigs Labs. Apache 2.0. M-PESA, Daraja and Safaricom are trademarks of Safaricom PLC; this project is independent and not endorsed by Safaricom.</p></footer>
  </main>
  ${toc}
</div>
<script src="${root}assets/docs.js" defer></script>
</body>
</html>
`;
}

// --- write the site --------------------------------------------------------------------

rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/assets`, { recursive: true });
copyFileSync("docs/assets/docs.css", `${OUT}/assets/docs.css`);
copyFileSync("docs/assets/docs.js", `${OUT}/assets/docs.js`);
copyFileSync(SPEC_PATH, `${OUT}/daraja.openapi.yaml`);
writeFileSync(`${OUT}/.nojekyll`, "");

flat.forEach((page, i) => {
  mkdirSync(join(OUT, page.path), { recursive: true });
  writeFileSync(join(OUT, page.path, "index.html"), layout(page, i));
});

// Section landing paths ("guide/", "reference/", "sdks/") go to their first page.
for (const [dir, target] of [["guide", "guide/introduction/"], ["reference", "reference/access-token/"], ["sdks", "sdks/typescript/"]]) {
  mkdirSync(join(OUT, dir), { recursive: true });
  writeFileSync(
    join(OUT, dir, "index.html"),
    `<!doctype html><meta charset="utf-8"><title>Redirecting</title><meta http-equiv="refresh" content="0; url=${rel(dir, target)}"><link rel="canonical" href="${rel(dir, target)}"><a href="${rel(dir, target)}">Continue</a>`,
  );
}

// Old single-page reference links (api/#operation/stkPush) land on the right page.
mkdirSync(`${OUT}/api`, { recursive: true });
writeFileSync(
  `${OUT}/api/index.html`,
  `<!doctype html><meta charset="utf-8"><title>Redirecting</title>
<script>
  var slugs = ${JSON.stringify(SLUGS)};
  var match = /operation\\/([A-Za-z]+)/.exec(location.hash);
  var slug = match && Object.prototype.hasOwnProperty.call(slugs, match[1]) ? slugs[match[1]] : "access-token";
  location.replace("../reference/" + slug + "/");
</script>
<meta http-equiv="refresh" content="1; url=../reference/access-token/">
<a href="../reference/access-token/">Go to the API reference</a>`,
);

// Search index: titles, headings and a little text per page.
const strip = (html) => html.replace(/<pre[\s\S]*?<\/pre>/g, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/g, " ").replace(/[<>]/g, " ").replace(/\s+/g, " ").trim();
writeFileSync(
  `${OUT}/search-index.json`,
  JSON.stringify(
    flat.map((p) => ({ t: p.title, s: [p.section, p.group].filter(Boolean).join(" / "), u: p.path, h: p.toc.map((h) => h.text), x: strip(p.html).slice(0, 600) })),
  ),
);

// Landing page.
const rows = [];
for (const group of reference) {
  for (const page of group.pages) {
    const op = Object.values(spec.paths).flatMap((item) => Object.entries(item)).find(([, o]) => o?.operationId === page.operationId);
    const [method, operation] = op;
    const path = Object.keys(spec.paths).find((p) => spec.paths[p][method] === operation);
    const verified = operation["x-daraja-verified"];
    const when = verified ? `<span class="verified">${escape(formatDate(verified).replace(/ (\d{4})$/, " $1"))}</span>` : `<span class="unverified">Not yet</span>`;
    rows.push(`            <tr><td><a href="${page.path}">${escape(operation.summary)}</a></td><td><code>${method.toUpperCase()} ${escape(path)}</code></td><td>${when}</td></tr>`);
  }
}
const landing = readFileSync("docs/template.html", "utf8")
  .replace("<!--OPERATIONS-->", rows.join("\n"))
  .replace("<!--VERSION-->", escape(spec.info.version))
  .replace("<!--BUILT-->", new Date().toISOString().slice(0, 10));
writeFileSync(`${OUT}/index.html`, landing);

// --- check every internal link ------------------------------------------------------------

const broken = [];
const files = ["index.html", ...flat.map((p) => `${p.path}index.html`)];
for (const file of files) {
  const html = readFileSync(join(OUT, file), "utf8");
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    if (/^(https?:|mailto:|#)/.test(href)) continue;
    const [target, hash] = href.split("#");
    let resolved = posix.normalize(posix.join(posix.dirname(file), target));
    if (target.endsWith("/") || target === "." || target === "") resolved = posix.join(resolved, "index.html");
    if (!existsSync(join(OUT, resolved))) {
      broken.push(`${file} → ${href}`);
      continue;
    }
    if (hash && resolved.endsWith(".html")) {
      const page = readFileSync(join(OUT, resolved), "utf8");
      if (!page.includes(`id="${hash}"`)) broken.push(`${file} → ${href} (no #${hash})`);
    }
  }
}
if (broken.length) {
  console.error(`Broken links:\n  ${broken.join("\n  ")}`);
  process.exit(1);
}
console.log(`Built ${flat.length} pages into ${OUT}/ with no broken links.`);
