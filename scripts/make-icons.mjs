// Renders public/logo.svg → build/icon.png (512) and build/icon.ico (16–256) for the Windows app.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';

const svg = readFileSync('public/logo.svg');
const render = (size) => new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng();
mkdirSync('build', { recursive: true });
writeFileSync('build/icon.png', render(512));
// PWA icons (manifest.webmanifest) — served from public/
writeFileSync('public/icon-192.png', render(192));
writeFileSync('public/icon-512.png', render(512));
const ico = await pngToIco([16, 24, 32, 48, 64, 128, 256].map(render));
writeFileSync('build/icon.ico', ico);
console.log('icons written: build/icon.png, build/icon.ico');
