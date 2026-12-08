import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { detectSystemBrowser } from '../dist/utils/platform.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const buildDir = path.join(rootDir, 'build');
fs.mkdirSync(buildDir, { recursive: true });

const svgRaw = fs.readFileSync(path.join(rootDir, 'docs', 'images', 'logo.svg'), 'utf8');
const detected = detectSystemBrowser();
if (!detected) {
  throw new Error('No Chrome/Edge/Chromium found to rasterize app icons.');
}

const browser = await chromium.launch({
  executablePath: detected.executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-gpu'],
});

try {
  // 1. 1024x1024 App Icon (macOS / Windows / Linux)
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;padding:84px;width:1024px;height:1024px;box-sizing:border-box;background:transparent;display:flex;align-items:center;justify-content:center;">
      <div style="width:856px;height:856px;filter:drop-shadow(0 18px 28px rgba(0,0,0,0.22));">${svgRaw.replace('<svg ', '<svg width="856" height="856" ')}</div>
    </body></html>`
  );
  await page.screenshot({ path: path.join(buildDir, 'icon.png'), omitBackground: true });
  await page.close();

  // 2. 36x36 Tray Icon (monochrome black heron on transparent background -> macOS Template image)
  const traySvg = svgRaw
    .replace(/<rect[^>]*\/>/, '')
    .replace(/fill="#F7F4EF"/g, 'fill="#000000"')
    .replace(/fill="#D97952"/g, 'fill="#000000"');
  const trayPage = await browser.newPage({ viewport: { width: 36, height: 36 }, deviceScaleFactor: 1 });
  await trayPage.setContent(
    `<!doctype html><html><body style="margin:0;padding:3px;width:36px;height:36px;box-sizing:border-box;background:transparent;display:flex;align-items:center;justify-content:center;">
      ${traySvg.replace('<svg ', '<svg width="30" height="30" ')}
    </body></html>`
  );
  await trayPage.screenshot({ path: path.join(buildDir, 'trayTemplate@2x.png'), omitBackground: true });
  await trayPage.close();

  console.log('ICONS_GENERATED_OK', {
    icon: path.join(buildDir, 'icon.png'),
    tray: path.join(buildDir, 'trayTemplate@2x.png'),
  });
} finally {
  await browser.close();
}
