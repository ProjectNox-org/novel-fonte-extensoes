// Run offline with: node --test scripts/blogdoamonnovels.test.js

import { describe, it, before, beforeEach, after } from 'node:test';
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
let requests;
let respond;
const originalFetch = globalThis.fetch;

before(async () => {
  const result = await esbuild.build({
    entryPoints: [
      path.join(REPO_ROOT, 'plugins/portuguese/blogdoamonnovels.ts'),
    ],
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
  tmpFile = path.join(os.tmpdir(), `blogdoamonnovels-test-${process.pid}.cjs`);
  await fs.writeFile(tmpFile, result.outputFiles[0].text, 'utf8');
  plugin = require(tmpFile).default;
  globalThis.fetch = async url => {
    requests.push(String(url));
    const { status = 200, body } = respond(String(url));
    return new Response(body, { status });
  };
});

beforeEach(() => {
  requests = [];
});

after(async () => {
  globalThis.fetch = originalFetch;
  await fs.unlink(tmpFile).catch(() => undefined);
});

const feedEntry = (title, href, categories, overrides = {}) => ({
  title: { $t: title },
  link: [{ rel: 'alternate', href }],
  category: categories.map(term => ({ term })),
  published: { $t: '2026-01-01T12:00:00.000-03:00' },
  ...overrides,
});

describe('Blog do Amon Novels plugin', () => {
  it('filters non-series chapter cards out of popularNovels', async () => {
    respond = () => ({
      body: `
        <div class="PopularPosts">
          <article>
            <div class="item-thumbnail"><a href="https://www.blogdoamonnovels.com/2022/01/obra.html"><img src="https://img/1.jpg" /></a></div>
            <h3><a href="https://www.blogdoamonnovels.com/2022/01/obra.html">Obra Teste</a></h3>
          </article>
          <article class="post-content">
            <h3><a href="https://www.blogdoamonnovels.com/2026/12/capitulo-1.html">Capítulo 1</a></h3>
          </article>
        </div>
      `,
    });

    const novels = await plugin.popularNovels(1, { filters: plugin.filters });
    assert.deepEqual(novels, [
      {
        name: 'Obra Teste',
        cover: 'https://img/1.jpg',
        path: '/2022/01/obra.html',
      },
    ]);
    assert.deepEqual(await plugin.popularNovels(2, { filters: {} }), []);
  });

  it('extracts categoria from lista-capitulos script and paginates truncated Blogger summary feeds', async () => {
    const site = 'https://www.blogdoamonnovels.com';
    const novelHtml = `
      <html><body>
        <h1 itemprop="name">Minha Obra</h1>
        <div itemprop="name">Minha Obra</div>
        <span itemprop="name">Autor Teste</span>
        <img itemprop="image" src="https://img/cover.jpg" />
        <div id="synopsis">Linha 1<br />Linha 2</div>
        <div id="extra-info">
          <dl><dt>Autor:</dt><dd>Autor Teste</dd></dl>
          <dl><dt>Artista:</dt><dd>Artista Teste</dd></dl>
        </div>
        <span data-status="Ativo">Ativo</span>
        <dl><dt>Gênero:</dt><dd><a>Ação</a><a>Fantasia</a></dd></dl>
        <div id="container-capitulos"><div id="lista-capitulos"></div></div>
        <script>
          let startIndex = 2;
          const categoria = "ObraCat";
          function carregarCapitulos() {
            const lista = document.getElementById("lista-capitulos");
            return lista;
          }
        </script>
      </body></html>
    `;

    respond = url => {
      if (url === `${site}/2026/01/minha-obra.html`) {
        return { body: novelHtml };
      }
      if (
        url.includes('/feeds/posts/summary/-/ObraCat') &&
        url.includes('start-index=1&')
      ) {
        // Simulate Blogger capping max-results=150 to 2 entries out of 4 totalResults
        return {
          body: JSON.stringify({
            feed: {
              openSearch$totalResults: { $t: '4' },
              entry: [
                feedEntry('Minha Obra', `${site}/2026/01/minha-obra.html`, [
                  'Series',
                  'ObraCat',
                ]),
                feedEntry(
                  'Capítulo 3',
                  `${site}/2026/03/cap-3.html`,
                  ['Capítulo', 'ObraCat'],
                  { published: { $t: '2026-03-01T12:00:00.000-03:00' } },
                ),
              ],
            },
          }),
        };
      }
      if (
        url.includes('/feeds/posts/summary/-/ObraCat') &&
        url.includes('start-index=3&')
      ) {
        return {
          body: JSON.stringify({
            feed: {
              openSearch$totalResults: { $t: '4' },
              entry: [
                feedEntry(
                  'Capítulo 2',
                  `${site}/2026/02/cap-2.html`,
                  ['Capítulo', 'ObraCat'],
                  { published: { $t: '2026-02-01T12:00:00.000-03:00' } },
                ),
                feedEntry(
                  '',
                  `${site}/2026/01/cap-1.html`,
                  ['Capítulo', 'ObraCat'],
                  {
                    published: { $t: '2026-01-10T12:00:00.000-03:00' },
                    content: {
                      $t: '<div class="conteudo_teste"><p>Sem h1</p></div>',
                    },
                  },
                ),
              ],
            },
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const novel = await plugin.parseNovel('/2026/01/minha-obra.html');
    assert.equal(novel.name, 'Minha Obra');
    assert.equal(novel.author, 'Autor Teste');
    assert.equal(novel.artist, 'Artista Teste');
    assert.equal(novel.status, 'Ativo');
    assert.equal(novel.genres, 'Ação,Fantasia');
    assert.equal(novel.summary, 'Linha 1\nLinha 2');
    assert.equal(novel.chapters.length, 3);
    assert.deepEqual(
      novel.chapters.map(c => ({
        name: c.name,
        path: c.path,
        chapterNumber: c.chapterNumber,
      })),
      [
        { name: 'Capítulo 1', path: '/2026/01/cap-1.html', chapterNumber: 1 },
        {
          name: 'Capítulo 2 - Ch. 2',
          path: '/2026/02/cap-2.html',
          chapterNumber: 2,
        },
        {
          name: 'Capítulo 3 - Ch. 3',
          path: '/2026/03/cap-3.html',
          chapterNumber: 3,
        },
      ],
    );
    assert.equal(requests.length, 3);
  });

  it('strips embedded script/style/ins and empty paragraphs in parseChapter', async () => {
    respond = () => ({
      body: `
        <div class="conteudo_teste">
          <center><h1>Capítulo 1</h1></center>
          <p>&nbsp;</p>
          <p>Texto principal.</p>
          <style>.x{color:red}</style>
          <ins class="adsbygoogle"></ins>
          <script>const x = Math.random();</script>
        </div>
      `,
    });

    const html = await plugin.parseChapter('/2026/01/cap-1.html');
    assert.ok(html.includes('Texto principal.'));
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('<style'));
    assert.ok(!html.includes('adsbygoogle'));
    assert.ok(!html.includes('Math.random'));
  });
});
