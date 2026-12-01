// Builds the docs site into site/: the landing page (with the operations table
// generated from the spec), the API reference (Redocly) and the spec itself.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { parse } from "yaml";

const SPEC = "spec/daraja.openapi.yaml";
const OUT = "site";
const REDOCLY = "@redocly/cli@2.86.0";

const escape = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const spec = parse(readFileSync(SPEC, "utf8"));
const rows = [];
for (const [path, item] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(item)) {
    if (!op || typeof op !== "object" || !op.operationId) continue;
    const verified = op["x-daraja-verified"];
    const when = verified
      ? `<span class="verified">${escape(new Date(verified).toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Nairobi" }))}</span>`
      : `<span class="unverified">Not yet</span>`;
    rows.push(
      `            <tr><td><a href="api/#operation/${escape(op.operationId)}">${escape(op.summary)}</a></td>` +
        `<td><code>${method.toUpperCase()} ${escape(path)}</code></td><td>${when}</td></tr>`,
    );
  }
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(`${OUT}/api`, { recursive: true });
const page = readFileSync("docs/template.html", "utf8")
  .replace("<!--OPERATIONS-->", rows.join("\n"))
  .replace("<!--VERSION-->", escape(spec.info.version))
  .replace("<!--BUILT-->", new Date().toISOString().slice(0, 10));
writeFileSync(`${OUT}/index.html`, page);
copyFileSync(SPEC, `${OUT}/daraja.openapi.yaml`);
execFileSync(
  "npx",
  ["--yes", REDOCLY, "build-docs", SPEC, "-o", `${OUT}/api/index.html`, "--title", "Daraja API reference"],
  { stdio: "inherit" },
);
writeFileSync(`${OUT}/.nojekyll`, "");
console.log(`Built ${rows.length} operations into ${OUT}/`);
