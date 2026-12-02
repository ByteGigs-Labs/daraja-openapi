(() => {
  const root = document.body.dataset.root || "./";

  // Mobile drawer.
  const menu = document.querySelector(".menu");
  const sidebar = document.getElementById("sidebar");
  const setOpen = (open) => {
    document.body.classList.toggle("nav-open", open);
    menu?.setAttribute("aria-expanded", String(open));
  };
  menu?.addEventListener("click", () => setOpen(!document.body.classList.contains("nav-open")));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });
  document.querySelector(".content")?.addEventListener("click", () => setOpen(false));

  // Keep the current page visible in a long sidebar.
  sidebar?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "center" });

  // Language tabs: one choice applies to every tab set, and is remembered.
  const sets = [...document.querySelectorAll(".tabset")];
  const choose = (lang, focusSet) => {
    for (const set of sets) {
      const tabs = [...set.querySelectorAll('[role="tab"]')];
      const tab = tabs.find((t) => t.dataset.lang === lang);
      if (!tab) continue;
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
      }
      if (set === focusSet) tab.focus();
    }
    try { localStorage.setItem("daraja.docs.lang", lang); } catch {}
  };
  for (const set of sets) {
    const tabs = [...set.querySelectorAll('[role="tab"]')];
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => choose(tab.dataset.lang));
      tab.addEventListener("keydown", (e) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (step) choose(tabs[(i + step + tabs.length) % tabs.length].dataset.lang, set);
      });
    });
  }
  let saved = null;
  try { saved = localStorage.getItem("daraja.docs.lang"); } catch {}
  if (saved) choose(saved);

  // Highlight the section being read in "On this page".
  const links = [...document.querySelectorAll(".toc a")];
  if (links.length && "IntersectionObserver" in window) {
    const byId = new Map(links.map((a) => [decodeURIComponent(a.hash.slice(1)), a]));
    const visible = new Set();
    const update = () => {
      const first = [...byId.keys()].find((id) => visible.has(id));
      if (!first) return;
      links.forEach((a) => a.classList.toggle("active", a === byId.get(first)));
    };
    const observer = new IntersectionObserver((entries) => {
      for (const e of entries) (e.isIntersecting ? visible.add(e.target.id) : visible.delete(e.target.id));
      update();
    }, { rootMargin: "-70px 0px -60% 0px" });
    byId.forEach((_, id) => { const el = document.getElementById(id); if (el) observer.observe(el); });
  }

  // Search over a small prebuilt index.
  const input = document.getElementById("search");
  const results = document.getElementById("search-results");
  if (!input || !results) return;
  let index = null;
  const load = async () => {
    if (index) return index;
    const res = await fetch(root + "search-index.json");
    index = await res.json();
    return index;
  };
  const score = (page, terms) => {
    let total = 0;
    const title = page.t.toLowerCase();
    const heads = page.h.join(" ").toLowerCase();
    const text = page.x.toLowerCase();
    for (const term of terms) {
      const t = title.includes(term) ? 10 : 0;
      const h = heads.includes(term) ? 4 : 0;
      const x = text.includes(term) ? 1 : 0;
      if (!t && !h && !x) return 0;
      total += t + h + x;
    }
    return total;
  };
  const render = (items) => {
    results.replaceChildren();
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "No pages match. Try a field name or an operation.";
      results.append(li);
    }
    for (const page of items) {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = root + page.u;
      a.textContent = page.t;
      const small = document.createElement("small");
      small.textContent = page.s;
      a.append(small);
      li.append(a);
      results.append(li);
    }
    results.hidden = false;
  };
  let selected = -1;
  const select = (n) => {
    const anchors = [...results.querySelectorAll("a")];
    if (!anchors.length) return;
    selected = (n + anchors.length) % anchors.length;
    anchors.forEach((a, i) => a.setAttribute("aria-selected", String(i === selected)));
    anchors[selected].scrollIntoView({ block: "nearest" });
  };
  input.addEventListener("input", async () => {
    const q = input.value.trim().toLowerCase();
    selected = -1;
    if (q.length < 2) { results.hidden = true; return; }
    const terms = q.split(/\s+/).filter(Boolean);
    const pages = await load();
    render(pages.map((p) => [score(p, terms), p]).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).slice(0, 8).map(([, p]) => p));
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); select(selected + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); select(selected - 1); }
    else if (e.key === "Enter") {
      const a = results.querySelectorAll("a")[Math.max(selected, 0)];
      if (a) location.href = a.href;
    } else if (e.key === "Escape") { results.hidden = true; }
  });
  input.addEventListener("focus", load, { once: true });
  document.addEventListener("click", (e) => { if (!e.target.closest(".search")) results.hidden = true; });
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== input && !/input|textarea/i.test(document.activeElement?.tagName ?? "")) {
      e.preventDefault();
      input.focus();
    }
  });
})();
