// Run offline with: node --test scripts/tsundoku.test.js

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

let plugin;
let tmpFile;
let respond;
const originalFetch = globalThis.fetch;

before(async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(REPO_ROOT, 'plugins/portuguese/tsundoku.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    write: false,
    logLevel: 'silent',
    alias: {
      '@libs': path.join(REPO_ROOT, 'src/libs'),
      '@': path.join(REPO_ROOT, 'src'),
    },
  });
  tmpFile = path.join(os.tmpdir(), `tsundoku-test-${process.pid}.cjs`);
  await fs.writeFile(tmpFile, result.outputFiles[0].text, 'utf8');
  plugin = require(tmpFile).default;
  globalThis.fetch = async url => {
    const body = respond(String(url));
    return new Response(body, { status: 200 });
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  await fs.unlink(tmpFile).catch(() => undefined);
});

const buildNovelHtml = ({ authorLabel, artistLabel, statusLabel }) => `
  <html>
    <body>
      <h1 class="entry-title">86: Oitenta e Seis</h1>
      <div class="main-info">
        <div class="thumb"><img src="https://tsundoku.com.br/cover.jpg" /></div>
        <div class="tsinfo">
          <div class="imptdt">${statusLabel} <i>Ongoing</i></div>
          <div class="imptdt">Type <i>Novel</i></div>
          <div class="imptdt">${authorLabel} <i>Asato Asato</i></div>
          <div class="imptdt">${artistLabel} <i>Shirabii, I-IV</i></div>
        </div>
      </div>
      <div class="mgen"><a href="#">Ação</a><a href="#">Drama</a></div>
      <div class="entry-content entry-content-single">
        <div>República de San Magnolia.</div>
      </div>
      <div id="chapterlist">
        <ul>
          <li>
            <a href="https://tsundoku.com.br/cap-2/">
              <span class="chapternum">Vol. 01 – Cap. 2</span>
              <span class="chapterdate">17/07/2024</span>
            </a>
          </li>
          <li>
            <a href="https://tsundoku.com.br/cap-1/">
              <span class="chapternum">Vol. 01 – Cap. 1</span>
              <span class="chapterdate">23/06/2024</span>
            </a>
          </li>
        </ul>
      </div>
    </body>
  </html>
`;

describe('Tsundoku Traduções plugin', () => {
  it('extracts English Author, Artist and Status metadata labels', async () => {
    respond = () =>
      buildNovelHtml({
        authorLabel: 'Author',
        artistLabel: 'Artist',
        statusLabel: 'Status',
      });

    const novel = await plugin.parseNovel('/manga/86-oitenta-e-seis/');
    assert.equal(novel.name, '86: Oitenta e Seis');
    assert.equal(novel.cover, 'https://tsundoku.com.br/cover.jpg');
    assert.equal(novel.summary, 'República de San Magnolia.');
    assert.equal(novel.author, 'Asato Asato');
    assert.equal(novel.artist, 'Shirabii, I-IV');
    assert.equal(novel.status, 'Ongoing');
    assert.equal(novel.genres, 'Ação,Drama');
    assert.equal(novel.chapters.length, 2);
    assert.equal(novel.chapters[0].path, '/cap-1/');
    assert.equal(novel.chapters[0].chapterNumber, 1);
    assert.equal(novel.chapters[1].path, '/cap-2/');
    assert.equal(novel.chapters[1].chapterNumber, 2);
  });

  it('extracts Portuguese Autor and Artista labels when present', async () => {
    respond = () =>
      buildNovelHtml({
        authorLabel: 'Autor',
        artistLabel: 'Artista',
        statusLabel: 'Status',
      });

    const novel = await plugin.parseNovel('/manga/obra-pt/');
    assert.equal(novel.author, 'Asato Asato');
    assert.equal(novel.artist, 'Shirabii, I-IV');
    assert.equal(novel.status, 'Ongoing');
  });

  it('handles valid and invalid Brazilian dates in parseDate', () => {
    assert.ok(plugin.parseDate('23/06/2024'));
    assert.equal(plugin.parseDate('31/02/2024'), null);
    assert.equal(plugin.parseDate('sem data'), null);
  });
});
