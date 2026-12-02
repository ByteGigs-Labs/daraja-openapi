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
    return `<div class="tabset"><div role="tablist" aria-label="Language">${buttons}</div>${panels}</div>\n`;
  });

  const html = marked.parse(withTabs);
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
  const section = (id, title) => {
    toc.push({ depth: 2, id, text: title });
    return `<h2 id="${id}"><a class="anchor" href="#${id}" aria-hidden="true" tabindex="-1">#</a>${escape(title)}</h2>`;
  };
  const parts = [];
  const verified = op["x-daraja-verified"];
  parts.push(
    `<div class="endpoint"><span class="method">${method.toUpperCase()}</span><code>${escape(path)}</code></div>`,
    `<p class="verified ${verified ? "yes" : "no"}">${verified ? `Checked against the Safaricom sandbox on ${formatDate(verified)}` : "Not yet checked against the sandbox"}${op["x-daraja-sandbox-only"] ? ". Sandbox only: not available in production" : ""}</p>`,
  );
  if (op.description) parts.push(new Marked().parse(op.description));

  parts.push(section("in-the-sdks", "In the SDKs"));
  const methods = METHODS[op.operationId] ?? [];
  parts.push(
    `<div class="table-scroll"><table><thead><tr><th scope="col">SDK</th><th scope="col">Method</th></tr></thead><tbody>${LANGS.map(
      (lang, i) =>
        `<tr><td><a href="../../sdks/${lang.toLowerCase()}/">${lang}</a></td><td>${methods[i] ? `<code>${escape(methods[i])}</code>` : `Through the generated client: <code>daraja.raw.${escape(op.operationId)}()</code>`}</td></tr>`,
    ).join("")}</tbody></table></div>`,
  );

  // Request
  parts.push(section("request", "Request"));
  parts.push(
    `<div class="table-scroll"><table><thead><tr><th scope="col">Environment</th><th scope="col">URL</th></tr></thead><tbody>${spec.servers
      .map((s) => `<tr><td>${escape(s.description ?? "")}</td><td><code>${escape(s.url + path)}</code></td></tr>`)
      .join("")}</tbody></table></div>`,
  );
  if (op.operationId === "generateAccessToken") {
    parts.push(
      `<p>Authenticate with HTTP Basic: your consumer key and secret. The query string must be <code>grant_type=client_credentials</code>.</p>`,
      bash(`curl -u "$DARAJA_CONSUMER_KEY:$DARAJA_CONSUMER_SECRET" \\\n  "https://sandbox.safaricom.co.ke${path}?grant_type=client_credentials"`),
    );
  } else {
    parts.push(`<p>Send the access token as <code>Authorization: Bearer &lt;token&gt;</code>, and the body as JSON.</p>`);
    const body = op.requestBody?.content?.["application/json"];
    if (body) {
      parts.push(fieldTable(body.schema));
      if (body.example) {
        parts.push(`<h3 id="example-request">Example</h3>`);
        toc.push({ depth: 3, id: "example-request", text: "Example" });
        parts.push(
          bash(
            `curl -X POST "https://sandbox.safaricom.co.ke${path}" \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body.example, null, 2).replace(/'/g, "'\\''")}'`,
          ),
        );
      }
    }
  }

  // Response
  parts.push(section("response", "Response"));
  const ok = deref(op.responses["200"]);
  const okBody = ok.content?.["application/json"];
  if (ok.description) parts.push(new Marked().parse(ok.description));
  if (okBody?.schema) parts.push(fieldTable(okBody.schema));
  if (okBody?.example) {
    parts.push(`<h3 id="example-response">Example</h3>`);
    toc.push({ depth: 3, id: "example-response", text: "Example" });
    parts.push(json(okBody.example));
  }
  const errors = Object.entries(op.responses).filter(([code]) => code !== "200");
  if (errors.length) {
    parts.push(`<h3 id="errors">Errors</h3>`);
    toc.push({ depth: 3, id: "errors", text: "Errors" });
    parts.push(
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

  // Callbacks
  const callbacks = Object.entries(op.callbacks ?? {});
  if (callbacks.length) {
    parts.push(section("callbacks", callbacks.length > 1 ? "Callbacks" : "Callback"));
    parts.push(`<p>Daraja calls these on your server. They are not signed: confirm with Daraja before you act on one. See <a href="../../guide/callbacks/">handling callbacks</a>.</p>`);
    for (const [name, raw] of callbacks) {
      const callback = deref(raw);
      for (const [expression, item] of Object.entries(callback)) {
        const post = item.post ?? {};
        const id = `callback-${slugify(name)}`;
        toc.push({ depth: 3, id, text: post.summary ?? name });
        parts.push(`<h3 id="${id}">${escape(post.summary ?? name)}</h3>`);
        parts.push(`<p class="sent-to">Sent to <code>${escape(expression.replace(/^\{\$request\.body#\//, "").replace(/\}$/, ""))}</code> from your request.</p>`);
        if (post.description) parts.push(new Marked().parse(post.description));
        const content = post.requestBody?.content?.["application/json"];
        if (content?.schema) parts.push(fieldTable(content.schema));
        if (content?.example) parts.push(json(content.example));
        const reply = post.responses?.["200"]?.content?.["application/json"];
        if (reply?.schema) {
          parts.push(`<p>Your answer:</p>`, fieldTable(reply.schema));
          if (reply.example) parts.push(json(reply.example));
        }
      }
    }
  }
  return { html: parts.join("\n"), toc, title: op.summary };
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

function sidebar(current) {
  const link = (page) =>
    `<li><a href="${rel(current.path, page.path)}"${page === current ? ' aria-current="page"' : ""}>${escape(page.title)}</a></li>`;
  return NAV.map((section) => {
    const groups = section.groups ?? [{ title: null, pages: section.pages }];
    const inner = groups
      .map((g) =>
        g.title
          ? `<li class="group"><span>${escape(g.title)}</span><ul>${g.pages.map(link).join("")}</ul></li>`
          : g.pages.map(link).join(""),
      )
      .join("");
    return `<div class="nav-section"><p class="nav-title">${escape(section.title)}</p><ul>${inner}</ul></div>`;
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
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(page.title)} · daraja-openapi</title>
<meta name="description" content="${escape(page.title)}: daraja-openapi documentation for Safaricom's Daraja (M-PESA) API.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600;12..96,800&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="${root}assets/docs.css">
</head>
<body data-root="${root}">
<a class="skip" href="#content">Skip to content</a>
<header class="topbar">
  <button class="menu" type="button" aria-controls="sidebar" aria-expanded="false">Menu</button>
  <a class="brand" href="${root}">daraja<span>-openapi</span></a>
  <nav class="top-links" aria-label="Site">
    <a href="${root}guide/quick-start/">Quick start</a>
    <a href="${root}reference/stk-push/">API reference</a>
    <a href="${REPO}">GitHub</a>
  </nav>
</header>
<div class="shell">
  <aside class="sidebar" id="sidebar">
    <div class="search">
      <label class="sr-only" for="search">Search the docs</label>
      <input id="search" type="search" placeholder="Search" autocomplete="off" aria-controls="search-results">
      <ul id="search-results" class="search-results" hidden></ul>
    </div>
    <nav aria-label="Documentation">${sidebar(page)}</nav>
  </aside>
  <main id="content" class="content">
    <p class="crumbs">${crumbs}</p>
    <h1>${escape(page.title)}</h1>
    ${page.html}
    ${pager}
    <p class="edit"><a href="${source}">View the source of this page</a></p>
  </main>
  ${toc}
</div>
<footer class="footer"><p>Built by ByteGigs Labs. Apache 2.0. M-PESA, Daraja and Safaricom are trademarks of Safaricom PLC; this project is independent and not endorsed by Safaricom.</p></footer>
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
