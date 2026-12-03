// scripts/build.js
// Builds thecharmedcardinal.com's product pages from the shop's Etsy RSS feed.
//
//   node scripts/build.js
//
// No npm packages needed. What it does:
// - Fetches https://www.etsy.com/shop/thecharmedcardinal/rss (the active listings).
// - Merges them into data/products.json, which keeps every product ever seen.
//   Listings that drop out of the feed are marked "active": false and leave the site.
// - Writes one page per active product, the shop page, the category pages, the
//   homepage's featured grid (from templates/home.html) and sitemap.xml.
// - Turns every old/duplicate product URL into a redirect, so old links keep working.
// - Adds Google Analytics to every page when data/site.json has a "gaId".
//
// Hand-written pages (about.html, blog/) are never regenerated; the build only
// refreshes their analytics block.

const fs = require("fs");
const path = require("path");
const https = require("https");

const DOMAIN = "https://thecharmedcardinal.com";
const SHOP_URL = "https://www.etsy.com/shop/thecharmedcardinal";
const RSS_URL = `${SHOP_URL}/rss`;
const SITE_NAME = "The Charmed Cardinal";

const ROOT = path.join(__dirname, "..");
const PRODUCTS_DIR = path.join(ROOT, "products");
const IMG_DIR = path.join(ROOT, "assets", "products");
const DATA_FILE = path.join(ROOT, "data", "products.json");
const SITE_FILE = path.join(ROOT, "data", "site.json");
const HOME_TEMPLATE = path.join(ROOT, "templates", "home.html");
const HAND_PAGES = ["about.html", "blog/index.html", "blog/style-your-porch-with-garden-flags.html"];

const IMAGE_SIZE = "1080xN"; // Etsy image size: big enough for Pinterest and link previews
const CATEGORY_PAGES = ["garden-flags", "digital-patterns", "home-and-gifts"];

const CATEGORIES = {
  "garden-flag": {
    label: "Garden Flags",
    slug: "garden-flags",
    intro:
      "Double-sided decorative garden flags for porches, patios, balconies and front yards, featuring plants, dogs, pollinators and earth-friendly messages. Original hand-drawn art.",
  },
  "digital-pattern": {
    label: "Digital Seamless Patterns",
    slug: "digital-patterns",
    intro:
      "High-resolution (400 DPI) seamless repeating patterns for fabric, wrapping paper, print-on-demand products and craft projects. Instant download in PDF, JPEG and PNG.",
  },
  "home-gift": {
    label: "Home & Gifts",
    slug: "home-and-gifts",
    intro: "Tote bags, doormats and other gifts featuring The Charmed Cardinal's original hand-drawn art.",
  },
};

// ----------------- small helpers -----------------

const read = (p) => fs.readFileSync(p, "utf8");
function write(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
}

function escapeHtml(s = "") {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeEntities(s = "") {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function truncate(s = "", max = 155) {
  const t = String(s).replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return t.slice(0, max).replace(/\s+\S*$/, "") + "…";
}

function slugify(s) {
  return s
    .toLowerCase()
    .replace(/['’"“”]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Etsy titles are keyword lists ("X, Y, Z by TheCharmedCardinal"). Make a short,
// readable name for the page title/heading; the full Etsy title stays in the data.
function shortTitle(etsyTitle) {
  let t = etsyTitle
    .replace(/\s+by TheCharmedCardinal\s*$/i, "")
    .replace(/^Customization Available!\s*/i, "")
    .replace(/\s*\([^)]*\)/g, "")
    .trim();
  const parts = t.split(/\s*,\s*/).filter(Boolean);
  let name = parts[0] || t;
  if (name.length > 60 && name.includes(" - ")) {
    const [head, ...rest] = name.split(" - ");
    // "Garden Flag - "Bring Back Human Decency" ..." → keep the distinctive part too
    name = head.split(/\s+/).length <= 2 ? `${head} – ${rest.join(" - ")}` : head;
  }
  if (name.length > 60) name = truncate(name, 60).replace(/…$/, "");
  const extra = parts[1];
  if (extra && extra.split(/\s+/).length >= 2 && name.length + extra.length + 3 <= 60) {
    name = `${name} – ${extra}`;
  }
  return name;
}

function inferType(title) {
  const t = title.toLowerCase();
  if (t.includes("seamless") || t.includes("pattern")) return "digital-pattern";
  if (/\b(tote|bag|doormat|door mat|welcome mat|pillow|mug)\b/.test(t)) return "home-gift";
  return "garden-flag";
}

function get(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "Mozilla/5.0 (thecharmedcardinal.com site build)" } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(get(new URL(res.headers.location, url).href));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      })
      .on("error", reject);
  });
}

// ----------------- Etsy RSS -----------------

function parseRss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const tag = (name) => {
      const r = m[1].match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
      return r ? r[1].trim() : "";
    };
    const link = decodeEntities(tag("link"));
    const id = (link.match(/\/listing\/(\d+)/) || [])[1];
    if (!id) continue;

    // The description is HTML escaped inside XML, and Etsy escapes quotes twice.
    const html = decodeEntities(tag("description"));
    const image = (html.match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
    const price = (html.match(/<p class="price">\s*([\d.,]+)\s*USD/) || [])[1] || null;
    const descHtml = (html.match(/<p class="description">([\s\S]*?)<\/p>\s*$/) || [])[1] || "";
    const description = decodeEntities(
      decodeEntities(descHtml.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, ""))
    ).trim();
    const title = decodeEntities(decodeEntities(tag("title")));

    items.push({
      id,
      etsyTitle: title,
      description,
      price: price ? price.replace(",", "") : null,
      etsy: `https://www.etsy.com/listing/${id}`,
      imageRemote: image ? image.replace(/il_\d+xN|il_fullxfull/, `il_${IMAGE_SIZE}`) : null,
      updated: new Date(tag("pubDate")).toISOString().slice(0, 10),
    });
  }
  return items;
}

// ----------------- product data -----------------

function loadProducts() {
  if (!fs.existsSync(DATA_FILE)) return [];
  const data = JSON.parse(read(DATA_FILE));
  return data.map((p) => {
    if (p.id) return p;
    // Upgrade the original (2025) data format, which had no id or etsyTitle.
    const id = (p.slug.match(/(\d{8,})$/) || [])[1];
    return {
      id,
      etsyTitle: p.title,
      description: p.description,
      price: p.price ? String(p.price).replace(/\s*USD/i, "") : null,
      etsy: `https://www.etsy.com/listing/${id}`,
      imageRemote: null,
      updated: null,
      active: true,
    };
  });
}

function finalize(p) {
  const name = shortTitle(p.etsyTitle);
  return {
    ...p,
    name,
    type: p.type || inferType(p.etsyTitle),
    slug: `${slugify(name)}-${p.id}`,
  };
}

async function downloadImage(p) {
  const file = `${p.slug}.jpg`;
  const dest = path.join(IMG_DIR, file);
  if (!fs.existsSync(dest) && p.imageRemote) {
    try {
      write(dest, await get(p.imageRemote));
      console.log(`  ↓ image ${file}`);
    } catch (e) {
      console.warn(`  ⚠ image failed for ${p.name}: ${e.message}`);
    }
  }
  return fs.existsSync(dest) ? `/assets/products/${file}` : null;
}

// ----------------- HTML -----------------

function analyticsBlock(gaId) {
  if (!gaId) return "<!-- analytics:start --><!-- analytics:end -->";
  return `<!-- analytics:start -->
  <script async src="https://www.googletagmanager.com/gtag/js?id=${gaId}"></script>
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('js', new Date());
    gtag('config', '${gaId}');
    // Clicks through to Etsy are the site's "sales", so log them.
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href*="etsy.com"]');
      if (a) gtag('event', 'etsy_click', { link_url: a.href, page_path: location.pathname, transport_type: 'beacon' });
    }, true);
  </script>
  <!-- analytics:end -->`;
}

function setAnalytics(html, gaId) {
  const block = analyticsBlock(gaId);
  if (/<!-- analytics:start -->[\s\S]*?<!-- analytics:end -->/.test(html)) {
    return html.replace(/<!-- analytics:start -->[\s\S]*?<!-- analytics:end -->/, block);
  }
  return html.replace("</head>", `  ${block}\n</head>`);
}

const HEADER = `  <header class="site-header">
    <div class="logo-wrap">
      <a href="/" class="logo-link">
        <img src="/assets/favicon.png" alt="The Charmed Cardinal logo" class="logo-img" />
        <span class="logo-text">
          <span class="logo-title">The Charmed Cardinal</span>
          <span class="logo-tagline">Garden Flags &amp; Seamless Patterns</span>
        </span>
      </a>
    </div>
    <nav class="site-nav">
      <a href="/">Home</a>
      <a href="/shop.html">Shop</a>
      <a href="/about.html">About</a>
      <a href="/blog/">Blog</a>
      <a href="${SHOP_URL}" target="_blank" rel="noopener noreferrer">Etsy Shop</a>
    </nav>
  </header>`;

const FOOTER = `  <footer class="site-footer">
    <p>&copy; <span class="js-year">${new Date().getFullYear()}</span> The Charmed Cardinal · <a href="${SHOP_URL}" target="_blank" rel="noopener noreferrer">Shop on Etsy</a></p>
    <script>document.querySelectorAll('.js-year').forEach(function (el) { el.textContent = new Date().getFullYear(); });</script>
  </footer>`;

function layout({ title, description, canonical, image, ogType = "website", headExtra = "", body }) {
  const t = escapeHtml(title);
  const d = escapeHtml(truncate(description, 160));
  const img = image || `${DOMAIN}/assets/og-image.png`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${t}</title>
  <meta name="description" content="${d}" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link rel="canonical" href="${canonical}" />
  <link rel="stylesheet" href="/styles.css" />
  <link rel="icon" type="image/png" href="/assets/favicon.png" />
  <meta property="og:site_name" content="${SITE_NAME}" />
  <meta property="og:title" content="${t}" />
  <meta property="og:description" content="${d}" />
  <meta property="og:type" content="${ogType}" />
  <meta property="og:url" content="${canonical}" />
  <meta property="og:image" content="${img}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${t}" />
  <meta name="twitter:description" content="${d}" />
  <meta name="twitter:image" content="${img}" />
${headExtra}
</head>
<body>
${HEADER}

  <main>
${body}
  </main>

${FOOTER}
</body>
</html>
`;
}

function breadcrumb(items) {
  return `  <nav class="breadcrumb" aria-label="Breadcrumb">
    ${items
      .map((it, i) =>
        !it.href || i === items.length - 1
          ? `<span>${escapeHtml(it.label)}</span>`
          : `<a href="${it.href}">${escapeHtml(it.label)}</a> &raquo; `
      )
      .join("")}
  </nav>`;
}

// Short blurb for cards and meta descriptions: skip a leading Etsy keyword line
// ("X Seamless Pattern, Print Ready, PDF, JPEG, PNG") and the dashed dividers.
function summary(p) {
  const lines = p.description.split("\n").map((l) => l.trim()).filter((l) => l && !/^-{3,}$/.test(l));
  const keywordLine = lines.length > 1 && (lines[0].match(/,/g) || []).length >= 2 && !/[.!]$/.test(lines[0]);
  if (keywordLine && /^one of a kind/i.test(lines[1] || "")) {
    // Digital patterns: the rest is the same boilerplate on every listing, so describe
    // the pattern from its keyword line instead (minus file formats).
    const what = lines[0]
      .split(/\s*,\s*/)
      .map((part) => part.replace(/[\s.,;]+$/, ""))
      .filter((part) => part && !/^(pdf|jpe?g|png|\d+\s*dpi|\d+\s*x\s*\d+\s*px|print ready)$/i.test(part))
      .join(", ");
    return `${what}. Original hand-drawn design, not AI. Instant digital download (PDF, JPEG, PNG, 400 DPI) for personal and commercial use.`;
  }
  if (keywordLine) lines.shift();
  return lines.join(" ");
}

const priceText = (p) => (p.price ? `$${Number(p.price).toFixed(2)}` : "");

function card(p) {
  const href = `/products/${p.slug}.html`;
  return `
  <article class="card">
    <a href="${href}" class="card-link-wrap">
      <div class="thumb">
        <img src="${p.image || "/assets/og-image.png"}" alt="${escapeHtml(p.name)}" loading="lazy" />
      </div>
    </a>
    <div class="card-body">
      <h3 class="card-title"><a href="${href}">${escapeHtml(p.name)}</a></h3>
      ${p.price ? `<div class="card-price">${priceText(p)}</div>` : ""}
      <p class="card-desc">${escapeHtml(truncate(summary(p), 120))}</p>
      <a class="card-link" href="${href}">View details →</a>
    </div>
  </article>`;
}

// Plain text from Etsy → paragraphs and bullet lists.
function descriptionHtml(text) {
  return text
    .split(/\n{2,}/)
    .map((block) => {
      const lines = block.split("\n").map((l) => l.trim()).filter((l) => l && !/^-{3,}$/.test(l));
      if (!lines.length) return "";
      const bullets = lines.filter((l) => /^[-•*]\s+/.test(l));
      if (bullets.length && bullets.length >= lines.length - 1 && (bullets.length >= 2 || lines.length === 2)) {
        const heading = lines[0] && !/^[-•*]\s+/.test(lines[0]) ? `<h2 class="product-subhead">${escapeHtml(lines[0])}</h2>` : "";
        return `${heading}<ul>${bullets.map((b) => `<li>${escapeHtml(b.replace(/^[-•*]\s+/, ""))}</li>`).join("")}</ul>`;
      }
      return `<p>${lines.map(escapeHtml).join("<br />")}</p>`;
    })
    .join("\n        ");
}

function productPage(p, gaId) {
  const cat = CATEGORIES[p.type];
  const url = `${DOMAIN}/products/${p.slug}.html`;
  const imageAbs = p.image ? `${DOMAIN}${p.image}` : null;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: p.name,
    description: truncate(summary(p), 500),
    sku: p.id,
    url,
    ...(imageAbs ? { image: [imageAbs] } : {}),
    brand: { "@type": "Brand", name: SITE_NAME },
    category: cat.label,
    ...(p.price
      ? {
          offers: {
            "@type": "Offer",
            price: Number(p.price).toFixed(2),
            priceCurrency: "USD",
            availability: "https://schema.org/InStock",
            url: p.etsy,
          },
        }
      : {}),
  };
  const headExtra = [
    p.price ? `  <meta property="product:price:amount" content="${Number(p.price).toFixed(2)}" />` : "",
    p.price ? `  <meta property="product:price:currency" content="USD" />` : "",
    `  <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, "\\u003c")}</script>`,
    `  ${analyticsBlock(gaId)}`,
  ]
    .filter(Boolean)
    .join("\n");

  const body = `  <section>
${breadcrumb([
  { label: "Home", href: "/" },
  { label: "Shop", href: "/shop.html" },
  { label: cat.label, href: `/products/${cat.slug}.html` },
  { label: p.name },
])}
    <div class="product-page">
      <div class="product-image">
        <img src="${p.image || "/assets/og-image.png"}" alt="${escapeHtml(p.name)}" />
      </div>
      <div class="product-info">
        <h1>${escapeHtml(p.name)}</h1>
        ${p.price ? `<p class="price">${priceText(p)}</p>` : ""}
        <a href="${p.etsy}" target="_blank" rel="noopener noreferrer" class="etsy-btn">Buy on Etsy →</a>
        ${descriptionHtml(p.description)}
        <p><strong>Category:</strong> <a href="/products/${cat.slug}.html">${escapeHtml(cat.label)}</a></p>
        <a href="${p.etsy}" target="_blank" rel="noopener noreferrer" class="etsy-btn">Buy on Etsy →</a>
        <p style="margin-top: 10px;"><a href="/shop.html">← Back to shop</a></p>
      </div>
    </div>
  </section>`;

  return layout({
    title: `${p.name} | ${SITE_NAME}`,
    description: summary(p),
    canonical: url,
    image: imageAbs,
    ogType: "product",
    headExtra,
    body,
  });
}

function categoryPage(type, items, gaId) {
  const cat = CATEGORIES[type];
  const body = `  <section>
${breadcrumb([{ label: "Home", href: "/" }, { label: "Shop", href: "/shop.html" }, { label: cat.label }])}
    <h1>${escapeHtml(cat.label)}</h1>
    <p class="section-intro">${escapeHtml(cat.intro)}</p>
    <div class="card-grid">${items.map(card).join("")}
    </div>
  </section>`;
  return layout({
    title: `${cat.label} | ${SITE_NAME}`,
    description: cat.intro,
    canonical: `${DOMAIN}/products/${cat.slug}.html`,
    image: items[0] && items[0].image ? `${DOMAIN}${items[0].image}` : null,
    headExtra: `  ${analyticsBlock(gaId)}`,
    body,
  });
}

function shopPage(groups, gaId) {
  const sections = Object.keys(CATEGORIES)
    .filter((type) => groups[type].length)
    .map(
      (type, i) => `
    <h2${i ? ' style="margin-top: 3rem;"' : ""}><a href="/products/${CATEGORIES[type].slug}.html">${escapeHtml(CATEGORIES[type].label)}</a></h2>
    <div class="card-grid">${groups[type].map(card).join("")}
    </div>`
    )
    .join("\n");
  const body = `  <section>
${breadcrumb([{ label: "Home", href: "/" }, { label: "Shop" }])}
    <h1>Shop The Charmed Cardinal</h1>
    <p class="section-intro">
      Browse nature-inspired garden flags, gifts and digital seamless patterns. Click any design to see details, then buy securely on Etsy.
    </p>
${sections}
  </section>`;
  return layout({
    title: `Shop Garden Flags & Seamless Patterns | ${SITE_NAME}`,
    description: "Shop original hand-drawn garden flags, tote bags and digital seamless patterns from The Charmed Cardinal, sold on Etsy.",
    canonical: `${DOMAIN}/shop.html`,
    headExtra: `  ${analyticsBlock(gaId)}`,
    body,
  });
}

function redirectPage(to) {
  const abs = `${DOMAIN}${to}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Moved | ${SITE_NAME}</title>
  <meta name="robots" content="noindex" />
  <link rel="canonical" href="${abs}" />
  <meta http-equiv="refresh" content="0; url=${to}" />
  <script>location.replace(${JSON.stringify(to)});</script>
</head>
<body>
  <p>This page has moved. <a href="${to}">Continue to ${SITE_NAME}</a>.</p>
</body>
</html>
`;
}

function sitemap(entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries
  .map((e) => `  <url><loc>${DOMAIN}${e.path}</loc>${e.lastmod ? `<lastmod>${e.lastmod}</lastmod>` : ""}</url>`)
  .join("\n")}
</urlset>
`;
}

// ----------------- build -----------------

(async function build() {
  const site = fs.existsSync(SITE_FILE) ? JSON.parse(read(SITE_FILE)) : {};
  const gaId = site.gaId || "";

  console.log(`→ Fetching ${RSS_URL}`);
  const feed = parseRss((await get(RSS_URL)).toString("utf8"));
  if (!feed.length) throw new Error("Etsy RSS returned no listings; refusing to unlist every product.");
  console.log(`✓ ${feed.length} active listings on Etsy`);

  // Merge: feed wins for active listings; anything missing from the feed is inactive.
  const known = new Map(loadProducts().map((p) => [p.id, p]));
  for (const p of known.values()) p.active = false;
  for (const item of feed) known.set(item.id, { ...(known.get(item.id) || {}), ...item, active: true });

  const all = [...known.values()].map(finalize);
  const active = all.filter((p) => p.active).sort((a, b) => (b.updated || "").localeCompare(a.updated || ""));

  for (const p of active) p.image = await downloadImage(p);

  write(
    DATA_FILE,
    JSON.stringify(
      all
        .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name))
        .map(({ id, name, etsyTitle, type, description, price, etsy, imageRemote, updated, active }) => ({
          id, name, etsyTitle, type, description, price, etsy, imageRemote, updated, active,
        })),
      null,
      2
    ) + "\n"
  );

  // Product pages
  const keep = new Set();
  for (const p of active) {
    const file = `${p.slug}.html`;
    write(path.join(PRODUCTS_DIR, file), productPage(p, gaId));
    keep.add(file);
  }

  // Category pages + shop
  const groups = Object.fromEntries(Object.keys(CATEGORIES).map((t) => [t, active.filter((p) => p.type === t)]));
  for (const type of Object.keys(CATEGORIES)) {
    const file = `${CATEGORIES[type].slug}.html`;
    keep.add(file);
    if (groups[type].length) write(path.join(PRODUCTS_DIR, file), categoryPage(type, groups[type], gaId));
    else write(path.join(PRODUCTS_DIR, file), redirectPage("/shop.html"));
  }
  write(path.join(ROOT, "shop.html"), shopPage(groups, gaId));

  // Every other product file (old slugs, duplicates, unlisted items) becomes a redirect.
  const byId = new Map(active.map((p) => [p.id, p]));
  let redirects = 0;
  for (const file of fs.readdirSync(PRODUCTS_DIR)) {
    if (!file.endsWith(".html") || keep.has(file)) continue;
    const id = (file.match(/(\d{8,})\.html$/) || [])[1];
    const target = id && byId.has(id) ? `/products/${byId.get(id).slug}.html` : "/shop.html";
    write(path.join(PRODUCTS_DIR, file), redirectPage(target));
    redirects++;
  }

  // Remove product images nothing uses any more.
  const usedImages = new Set(active.map((p) => p.image && path.basename(p.image)));
  for (const file of fs.readdirSync(IMG_DIR)) {
    if (file.endsWith(".jpg") && !usedImages.has(file)) fs.unlinkSync(path.join(IMG_DIR, file));
  }

  // Homepage: her hand-designed template, with the featured grid filled in.
  const home = read(HOME_TEMPLATE)
    .replace("{{FEATURED}}", active.slice(0, 6).map(card).join(""))
    .replace("{{HEADER}}", HEADER)
    .replace("{{FOOTER}}", FOOTER);
  write(path.join(ROOT, "index.html"), setAnalytics(home, gaId));

  // Hand-written pages: only refresh the analytics block.
  for (const rel of HAND_PAGES) {
    const p = path.join(ROOT, rel);
    if (fs.existsSync(p)) write(p, setAnalytics(read(p), gaId));
  }

  const today = new Date().toISOString().slice(0, 10);
  write(
    path.join(ROOT, "sitemap.xml"),
    sitemap([
      { path: "/", lastmod: today },
      { path: "/shop.html", lastmod: today },
      ...Object.keys(CATEGORIES)
        .filter((t) => groups[t].length)
        .map((t) => ({ path: `/products/${CATEGORIES[t].slug}.html`, lastmod: today })),
      { path: "/about.html" },
      { path: "/blog/" },
      { path: "/blog/style-your-porch-with-garden-flags.html" },
      ...active.map((p) => ({ path: `/products/${p.slug}.html`, lastmod: p.updated })),
    ])
  );

  const inactive = all.filter((p) => !p.active);
  console.log(`✓ ${active.length} product pages, ${redirects} redirects, analytics ${gaId ? "on (" + gaId + ")" : "off"}`);
  if (inactive.length) console.log(`  No longer on Etsy (hidden): ${inactive.map((p) => p.name).join("; ")}`);
})().catch((err) => {
  console.error("✗ BUILD FAILED:", err.message);
  process.exit(1);
});
