/* ============================================================
   Portfolio → PDF export
   ------------------------------------------------------------
   Builds the site, serves the build, loads it in print mode
   (`?print=1` — see src/App.jsx + src/print.css, which stacks
   every view into one continuous document), and prints it to a
   single A4 PDF.

   Usage:  npm run pdf  [-- --out path/to/file.pdf]
   ============================================================ */

import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..');
const distDir = join(appRoot, 'dist');

// A4 is 210mm ≈ 794 CSS px at 96dpi, which would put the site into its
// mobile breakpoint. Chromium lays print content out at (paper width /
// scale), so scaling down by SCALE renders the full desktop layout and
// then fits it to a genuine A4 page.
const LAYOUT_WIDTH = 1280;
const A4_WIDTH_PX = 794.4; // 210mm at 96dpi
const SCALE = Number((A4_WIDTH_PX / LAYOUT_WIDTH).toFixed(4));

const PDF_OPTIONS = {
  format: 'A4',
  scale: SCALE,
  printBackground: true,
  preferCSSPageSize: false,
  margin: { top: '0', right: '0', bottom: '0', left: '0' },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// Minimal static server for dist/ — enough to serve a built Vite SPA.
// `base` is stripped off incoming paths: the build hard-codes it into every
// asset URL, and the case-study images are `./assets/…` relative to it.
function serve(root, base) {
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const rel = urlPath.startsWith(base) ? urlPath.slice(base.length) : urlPath.replace(/^\//, '');
    let filePath = join(root, rel);
    if (!filePath.startsWith(root) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(root, 'index.html');
    }
    res.writeHead(200, { 'content-type': MIME[extname(filePath)] || 'application/octet-stream' });
    createReadStream(filePath).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

const countPdfPages = (buffer) => (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;

// How tall one printed page is in the layout's own CSS pixels — the number
// every page-boundary calculation below depends on, and one that has to be
// exact: a couple of pixels out per page compounds over a 15-page document
// until a boundary check lands on the wrong side and a spread spills onto a
// near-empty sheet. Rather than assume what Chromium makes of `format: A4`,
// print a throwaway page and read the paper height back out of its MediaBox.
async function measurePageHeight(browser) {
  const probe = await browser.newPage();
  await probe.setContent('<body></body>');
  const mediaBox = (await probe.pdf(PDF_OPTIONS))
    .toString('latin1')
    .match(/\/MediaBox\s*\[\s*[\d.]+\s+[\d.]+\s+[\d.]+\s+([\d.]+)/);
  await probe.close();

  if (!mediaBox) throw new Error('could not read the page size back from a probe PDF');
  // PDF points are 1/72in, CSS pixels 1/96in, and print scale shrinks the
  // layout into the sheet: 1 layout px prints as 0.75 × SCALE points.
  return Number(mediaBox[1]) / (0.75 * SCALE);
}

// Chromium embeds every image at its source resolution, which lands the
// export around 26MB — over the upload cap on plenty of application portals.
// The photography is never printed larger than about a third of an A4 sheet,
// so re-encode each one at twice the size it actually occupies (roughly
// 300dpi on paper) and hand it to the print pass as a data URI.
async function shrinkImagesToPrintSize(page, root, base) {
  const images = await page.$$eval('img', (nodes) =>
    nodes
      .map((img) => ({ src: img.currentSrc || img.src, width: Math.ceil(img.getBoundingClientRect().width) }))
      .filter((img) => img.src && img.width > 0)
  );

  const encoded = new Map();
  for (const { src, width } of images) {
    const target = width * 2;
    const key = `${src}@${target}`;
    if (encoded.has(key)) continue;

    const urlPath = decodeURIComponent(new URL(src).pathname);
    const file = join(root, urlPath.startsWith(base) ? urlPath.slice(base.length) : urlPath.replace(/^\//, ''));
    if (!existsSync(file)) continue;

    const image = sharp(file);
    const { width: naturalWidth } = await image.metadata();
    const jpeg = await image
      .resize({ width: Math.min(target, naturalWidth), withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    encoded.set(key, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
  }

  await page.evaluate((replacements) => {
    for (const img of document.images) {
      const key = `${img.currentSrc || img.src}@${Math.ceil(img.getBoundingClientRect().width) * 2}`;
      if (replacements[key]) {
        img.removeAttribute('srcset');
        img.src = replacements[key];
      }
    }
  }, Object.fromEntries(encoded));

  await page.evaluate(() =>
    Promise.all([...document.images].map((img) => (img.complete ? null : img.decode().catch(() => null))))
  );

  return encoded.size;
}

// Blocks that must not be sliced by a page break. Mirrors the break-inside
// rules in src/print.css.
const ATOMIC_SELECTOR = [
  '.work-featured',
  '.work-grid-card',
  '.detail__title-block',
  '.detail__hero-img',
  '.detail__duo-img',
  '.stat-band',
  '.award-callout',
  '.detail__press-card',
  '.about__portrait',
  '.contact__ledger',
].join(',');

// Every spread starts on a fresh page (break-before: page), so each one ends
// wherever its content happens to stop — leaving the rest of that sheet as
// bare cream below a hard edge where a dark case study cuts off. Round each
// spread up to a whole number of pages so its own background runs to the
// paper edge; on spreads that fit a single page, split the slack top and
// bottom so the content sits centred rather than hanging from the top.
//
// The measurements only hold if nothing moves afterwards, and `break-inside:
// avoid` moves things: Chromium shunts a straddling block onto the next page
// *after* layout, which is invisible to getBoundingClientRect and would push
// the padding a page long. So do those shunts here first — once each atomic
// block already starts on a page boundary, Chromium's rule has nothing left
// to do and the printed flow matches what was measured.
function layoutForPrint(page, pageHeight) {
  return page.evaluate(
    ({ pageHeight, atomicSelector }) => {
      const offsetTop = (el) => el.getBoundingClientRect().top + window.scrollY;

      // `break-inside: avoid` is only half of it. Chromium also shunts boxes
      // it can't cleanly fragment: replaced elements, anything with a
      // clipped overflow (every rounded image frame here), and grid or flex
      // containers, which move as a unit rather than splitting between
      // tracks. All of them shift the flow the same way, so all of them have
      // to be simulated.
      const isAtom = (el) => {
        const style = getComputedStyle(el);
        return (
          el.matches(atomicSelector) ||
          el.matches('img, svg, canvas') ||
          style.overflow !== 'visible' ||
          style.display.includes('grid') ||
          style.display.includes('flex')
        );
      };

      let expectedPages = 0;

      for (const spread of document.querySelectorAll('.print-mode > *')) {
        // Document order, outermost first: pushing a container re-seats its
        // descendants, so by the time they're measured they usually clear
        // the fold on their own.
        const atoms = [...spread.querySelectorAll('*')].filter(isAtom);
        for (const el of atoms) {
          const top = offsetTop(el);
          const height = el.getBoundingClientRect().height;
          // Taller than a page: it has to break somewhere regardless.
          if (height <= 0 || height > pageHeight) continue;
          if (Math.floor(top / pageHeight) === Math.floor((top + height - 1) / pageHeight)) continue;

          const shift = (Math.floor(top / pageHeight) + 1) * pageHeight - top;
          const spreadTop = offsetTop(spread);
          const marginTop = parseFloat(getComputedStyle(el).marginTop) || 0;
          el.style.marginTop = `${marginTop + shift}px`;
          // A margin is the tidier nudge, but it can collapse: on a first
          // child it escapes through its ancestors and drags the whole
          // spread down instead, opening a band of bare page above a spread
          // that then breaks onto the next sheet anyway. Padding can't
          // collapse, so fall back to it if the margin missed its mark or
          // moved the spread itself.
          if (Math.abs(offsetTop(el) - top - shift) > 1 || Math.abs(offsetTop(spread) - spreadTop) > 0.5) {
            el.style.marginTop = `${marginTop}px`;
            el.style.paddingTop = `${(parseFloat(getComputedStyle(el).paddingTop) || 0) + shift}px`;
          }
        }

        const height = spread.getBoundingClientRect().height;
        // 8px of tolerance so a spread a hair over a boundary (sub-pixel
        // layout rounding) isn't padded out to an almost-empty extra page.
        const pages = Math.max(1, Math.ceil((height - 8) / pageHeight));
        expectedPages += pages;
        // Stop a couple of pixels short of the fold: landing exactly on the
        // boundary risks tipping a blank page out the back.
        const slack = pages * pageHeight - height - 2;
        if (slack <= 0) continue;
        const style = getComputedStyle(spread);
        const top = pages === 1 ? Math.floor(slack / 2) : 0;
        spread.style.paddingTop = `${parseFloat(style.paddingTop) + top}px`;
        spread.style.paddingBottom = `${parseFloat(style.paddingBottom) + slack - top}px`;
      }

      return expectedPages;
    },
    { pageHeight, atomicSelector: ATOMIC_SELECTOR }
  );
}

async function main() {
  const out = resolve(process.cwd(), argValue('--out', join(appRoot, '..', 'Vivien-Bui-Portfolio.pdf')));

  if (!process.argv.includes('--no-build')) {
    console.log('› building site…');
    execFileSync('npm', ['run', 'build'], { cwd: appRoot, stdio: 'inherit' });
  }

  const { base = '/' } = (await import('../vite.config.js')).default;
  const server = await serve(distDir, base);
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}${base}?print=1`;

  // CHROME_PATH lets a preinstalled Chromium be used when it doesn't match
  // the revision this Playwright version would download (e.g. CI images
  // that ship their own browser).
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    // The webfonts come from Google Fonts; behind a corporate/agent proxy
    // Chromium needs to be told, or the display serif silently falls back.
    proxy: process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: '127.0.0.1,localhost' } : undefined,
  });
  // Reduced motion short-circuits the intro cover, the scroll-reveal
  // observer and the letter-paste animation, so everything is already at
  // its resting state when we print.
  const page = await browser.newPage({
    viewport: { width: LAYOUT_WIDTH, height: 1600 },
    reducedMotion: 'reduce',
    deviceScaleFactor: 2,
    ignoreHTTPSErrors: Boolean(process.env.HTTPS_PROXY),
  });

  console.log(`› rendering ${url}`);
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.emulateMedia({ media: 'print' });
  await page.evaluate(() => document.fonts.ready);
  // Decode every image before printing — Chromium will happily paginate
  // around a still-loading <img> and leave a blank frame on the page.
  await page.evaluate(() =>
    Promise.all(
      [...document.images].map((img) => (img.complete ? null : img.decode().catch(() => null)))
    )
  );
  await page.waitForTimeout(500);

  const shrunk = await shrinkImagesToPrintSize(page, distDir, base);
  console.log(`› re-encoded ${shrunk} images at print size`);

  const pageHeight = await measurePageHeight(browser);
  console.log(`› one page is ${pageHeight.toFixed(1)}px of layout at ${SCALE}× scale`);
  const expectedPages = await layoutForPrint(page, pageHeight);

  mkdirSync(dirname(out), { recursive: true });
  const pdf = await page.pdf({ path: out, ...PDF_OPTIONS });

  await browser.close();
  server.close();

  // Each spread was padded to fill whole pages, so the printed total should
  // match the padding arithmetic exactly. If it doesn't, something in the
  // flow broke differently than layoutForPrint predicted and the overflow
  // shows up as a near-empty sheet — worth saying out loud rather than
  // shipping quietly.
  const pages = countPdfPages(pdf);
  if (pages !== expectedPages) {
    console.warn(`! ${pages} pages printed, ${expectedPages} expected — check for near-empty pages`);
  }

  console.log(`✓ ${out} — ${pages} pages, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
