// Run offline with: node --test scripts/drivedepobre.test.js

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
    entryPoints: [path.join(REPO_ROOT, 'plugins/portuguese/drivedepobre.ts')],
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
  tmpFile = path.join(os.tmpdir(), `drivedepobre-test-${process.pid}.cjs`);
  await fs.writeFile(tmpFile, result.outputFiles[0].text, 'utf8');
  plugin = require(tmpFile).default;
  globalThis.fetch = async url => respond(String(url));
});

after(async () => {
  globalThis.fetch = originalFetch;
  await fs.unlink(tmpFile).catch(() => undefined);
});

const CAT_HTML = `
<html><body>
  <a class="book-grid__link" href="/livros/l0M6ZtBiw55t" title="3 Investimentos para Iniciantes">
    <div class="book-grid__cover">
      <img src="https://cdn.drivedepobre.com/l0M6ZtBiw55t/capa.webp" alt="Capa" />
    </div>
  </a>
  <a class="book-grid__link" href="/livros/5bhCeCPWm2Pz" title="Harry Potter e a Pedra Filosofal">
    <div class="book-grid__cover">
      <img src="https://cdn.drivedepobre.com/5bhCeCPWm2Pz/capa.webp" alt="Capa" />
    </div>
  </a>
  <a class="book-grid__link" href="/livros/5bhCeCPWm2Pz" title="Harry Potter e a Pedra Filosofal"></a>
</body></html>
`;

const SEARCH_HTML = `
<html><body><table>
  <tr><td><a href="/outros-cursos/mGQjO24HtOPx" aria-label="Visualizar arquivo Harry Potter.pdf"><span class="material-icons">description</span> Harry Potter.pdf</a></td></tr>
  <tr><td><a href="/livros/5bhCeCPWm2Pz" aria-label="Abrir pasta Harry Potter e a Pedra Filosofal"><span class="material-icons">folder</span> Harry Potter e a Pedra Filosofal</a></td></tr>
  <tr><td><a href="/livros/NU5ifni-pDyd" aria-label="Abrir pasta Harry Potter e a Ordem da Fênix"><span class="material-icons">folder</span> Harry Potter e a Ordem da Fênix</a></td></tr>
  <tr><td><a href="/livros/k5AOQxkv0Usx?download=true" aria-label="Visualizar arquivo Harry Potter.epub"><span class="material-icons">description</span> Harry Potter.epub</a></td></tr>
</table></body></html>
`;

const EMPTY_SEARCH_HTML = `
<html><body><p>Nenhum resultado encontrado para sua busca.</p></body></html>
`;

const BOOK_HTML = `
<html><head><title>Harry Potter e a Pedra Filosofal - Drive de Pobre</title></head>
<body>
  <h1 class="book-title">Harry Potter e a Pedra Filosofal</h1>
  <img class="book-cover-img" src="https://cdn.drivedepobre.com/5bhCeCPWm2Pz/capa.webp" />
  <button id="book-read-btn" data-epub-id="k5AOQxkv0Usx" data-epub-size="925865">Ler online</button>
  <a class="book-btn book-btn--download" href="/livros/k5AOQxkv0Usx?download=true" data-umami-event="Baixar livro EPUB">Baixar EPUB</a>
  <a class="book-btn book-btn--download" href="/livros/UzLjvjmt5E_w?download=true" data-umami-event="Baixar livro MOBI">Baixar MOBI</a>
  <a class="book-btn book-btn--download" href="/livros/P6bFMD5g79SU?download=true" data-umami-event="Baixar livro PDF">Baixar PDF</a>
  <script>
    window.bookConfig = {
      headMarkdownHref: "https://cdn.drivedepobre.com/5bhCeCPWm2Pz/HEAD.md",
      rootSlug: "livros"
    };
  </script>
</body></html>
`;

const HEAD_MD = `# Harry Potter e a Pedra Filosofal

![Capa](capa.webp)

- **Autor:** J. K. Rowling
- **Páginas:** 209
- **Categoria:** infanto-juvenil

## Sinopse

Harry Potter não é um herói habitual.
`;

const CHALLENGE_HTML = `
<!DOCTYPE html><html lang="pt-BR"><head><title>Só um instante — Drive de Pobre</title></head>
<body><form id="ddp-desafio-form" method="post" action="/desafio/verificar" data-mode="turnstile">
<div class="cf-turnstile" data-sitekey="0x4AAAAAADOmPCGIMiYAjufM"></div>
</form></body></html>
`;

describe('Drive de Pobre plugin', () => {
  it('parses category grid with covers and deduplicates links', async () => {
    respond = url => {
      assert.ok(url.includes('/livros/lQvWySPCnDHR?letra=h'));
      return new Response(CAT_HTML, { status: 200 });
    };
    const list = await plugin.popularNovels(1, {
      filters: {
        categoria: { value: '/livros/lQvWySPCnDHR' },
        letra: { value: 'h' },
      },
    });
    assert.equal(list.length, 2);
    assert.equal(list[1].path, '/livros/5bhCeCPWm2Pz');
    assert.equal(
      list[1].cover,
      'https://cdn.drivedepobre.com/5bhCeCPWm2Pz/capa.webp',
    );
    const page2 = await plugin.popularNovels(2);
    assert.deepEqual(page2, []);
  });

  it('filters search results to book folders only and handles empty search', async () => {
    respond = url =>
      new Response(url.includes('zzzxxyy') ? EMPTY_SEARCH_HTML : SEARCH_HTML, {
        status: 200,
      });

    const found = await plugin.searchNovels('Harry Potter', 1);
    assert.equal(found.length, 2);
    assert.equal(found[0].name, 'Harry Potter e a Pedra Filosofal');
    assert.equal(found[0].path, '/livros/5bhCeCPWm2Pz');
    assert.equal(found[1].path, '/livros/NU5ifni-pDyd');

    const empty = await plugin.searchNovels('zzzxxyy', 1);
    assert.deepEqual(empty, []);
  });

  it('parses book metadata from HEAD.md and lists EPUB/PDF only (ignoring MOBI)', async () => {
    respond = url => {
      if (url.endsWith('/HEAD.md')) {
        return new Response(HEAD_MD, { status: 200 });
      }
      return new Response(BOOK_HTML, { status: 200 });
    };

    const novel = await plugin.parseNovel('/livros/5bhCeCPWm2Pz');
    assert.equal(novel.name, 'Harry Potter e a Pedra Filosofal');
    assert.equal(novel.author, 'J. K. Rowling');
    assert.equal(novel.genres, 'infanto-juvenil');
    assert.equal(novel.summary, 'Harry Potter não é um herói habitual.');
    assert.equal(novel.chapters.length, 2);
    assert.match(novel.chapters[0].name, /^EPUB/);
    assert.match(novel.chapters[0].path, /type=epub/);
    assert.match(novel.chapters[1].name, /^PDF/);
    assert.match(novel.chapters[1].path, /type=pdf/);
  });

  it('returns retrocompatible data-nox-document marker with escaped signed URL', async () => {
    respond = url => {
      assert.ok(url.includes('/api/file/k5AOQxkv0Usx/download'));
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            downloadUrl:
              'https://drivedepobre.download/download/abc?sig=123&exp=999&uid=anon%3A1',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const html = await plugin.parseChapter(
      '/livros/k5AOQxkv0Usx?type=epub&book=5bhCeCPWm2Pz&name=Harry%20Potter',
    );
    assert.match(html, /data-nox-document="epub"/);
    assert.match(
      html,
      /data-url="https:\/\/drivedepobre\.download\/download\/abc\?sig=123&amp;exp=999&amp;uid=anon%3A1"/,
    );
    assert.match(html, /data-filename="Harry Potter\.epub"/);
    assert.match(html, /data-referer="https:\/\/drivedepobre\.com\/"/);
    assert.match(html, /Atualize o Project Nox/);
  });

  it('throws structured WebView error on HTTP 403 x-antibot challenge', async () => {
    respond = () =>
      new Response(CHALLENGE_HTML, {
        status: 403,
        headers: { 'x-antibot': 'challenge' },
      });

    await assert.rejects(
      () => plugin.popularNovels(1),
      err => /WebView/i.test(err.message),
    );
    await assert.rejects(
      () => plugin.parseChapter('/livros/k5AOQxkv0Usx?type=epub'),
      err => /WebView/i.test(err.message),
    );
  });
});
