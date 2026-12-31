// Build the claude.ai copy of the Pay Zone page from the GitHub page's own parts, so both always run the same code.
//   node dev/build-claude.js [out.html]     (default: dev/out/claude-page.html)
// The copy = the page markup between the PAGE markers in site/index.html + site/payzone.css + site/app.js.
// It leaves out site/data-github.js: on claude.ai the database comes from claude.ai itself, and app.js
// switches to the claude.ai layout (copy banner, trades pointer) when that file is absent.
// Publish the result to the Pay Zone artifact with the Artifact tool; the daily "Pay Zone GitHub sync & check"
// task copies scan/latest, history and robust/latest into its database.
'use strict';
const fs = require('fs'),
  path = require('path');
const SITE = path.join(__dirname, '..', 'site');
const out = process.argv[2] || path.join(__dirname, 'out', 'claude-page.html');

// the document head claude.ai artifacts are published with (kept exactly, so republishing replaces it cleanly)
const SKELETON =
  '<!doctype html><html><head><meta charset=utf8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}html{scroll-padding-top:env(safe-area-inset-top,0px)}body{margin:0;padding:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#000}img{max-width:100%}[hidden]:not([hidden=until-found i]){display:none!important}</style></head><body>';

// one-line description claude.ai uses to find the page
const SEARCH =
  'Pay Zone is a personal crypto trend dashboard. It shows the daily Bitcoin plan (hold Bitcoin or cash), optional coin picks with exit stops, a Bitcoin halving cycle clock, a live record and stress-test results in colour-coded cards and tables. Similar to a trading signals dashboard.';
function build() {
  const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
  const a = html.indexOf('<!-- PAGE START'),
    b = html.indexOf('<!-- PAGE END -->');
  if (a < 0 || b < a) throw new Error('PAGE markers not found in site/index.html');
  const page = html.slice(html.indexOf('-->', a) + 3, b).trim();
  const fonts = (html.match(/<link rel="(?:preconnect|stylesheet)" href="https:\/\/fonts\.[^>]*>/g) || []).join('\n');
  const css = fs.readFileSync(path.join(SITE, 'payzone.css'), 'utf8');
  const app = fs.readFileSync(path.join(SITE, 'app.js'), 'utf8');
  if (/<\/(script|style)/i.test(app + css))
    throw new Error('a closing script/style tag inside the code would break the copy');
  return `${SKELETON}\n<title>Pay Zone</title>\n<meta name="claude:search" content="${SEARCH}">\n${fonts}\n<style>\n${css}</style>\n${page}\n<script>\n${app}</script>\n</body></html>\n`;
}

if (require.main === module) {
  const doc = build();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, doc);
  console.log('claude.ai copy written:', out, Math.round(doc.length / 1024) + ' KB');
}
module.exports = { build };
