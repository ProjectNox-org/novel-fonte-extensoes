// Run offline with: node --test scripts/animecenterbr.test.js

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

async function loadPlugin() {
  const result = await esbuild.build({
    entryPoints: [path.join(REPO_ROOT, 'plugins/portuguese/animecenterbr.ts')],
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'animecenterbr-test-'));
  const file = path.join(dir, 'plugin.cjs');
  try {
    await fs.writeFile(file, result.outputFiles[0].text, 'utf8');
    return require(file).default;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const CATALOGUE_HTML = `
  <h1>A</h1>
  <ul>
    <li><a href="https://animecenterbr.com/alive-novel-light-novel-portugues-pt-br/">Alive Novel</a></li>
    <li><a href="https://animecenterbr.com/dead-novel-light-novel-portugues-pt-br/">Dead Novel</a> (Finalizado)</li>
    <li><a href="https://animecenterbr.com/no-cover-light-novel-portugues-pt-br/">No Cover</a></li>
  </ul>
`;

const jsonResponse = body =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const headResponse = (status, contentType = 'image/jpeg') =>
  new Response(null, {
    status,
    headers: contentType ? { 'content-type': contentType } : {},
  });

describe('Anime Center BR cover resolution', () => {
  let plugin;
  let originalFetch;
  let originalLog;
  let requests;
  let routes;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    originalLog = console.log;
    console.log = () => undefined;
    requests = [];
    routes = new Map();

    globalThis.fetch = async (url, init) => {
      const target = String(url);
      const method = (init?.method || 'GET').toUpperCase();
      requests.push({ method, url: target });
      const handler = routes.get(`${method} ${target}`);
      if (handler) return handler();
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    };

    plugin = await loadPlugin();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  });

  it('requests _links in latestNovels, falls back to batch media lookup, and filters dead/non-image covers', async () => {
    const aliveEmbedded =
      'https://animecenterbr.com/wp-content/uploads/2025/01/alive.jpg';
    const aliveBatch =
      'https://animecenterbr.com/wp-content/uploads/2025/01/batch.jpg';
    const deadCover =
      'https://animecenterbr.com/wp-content/uploads/2024/05/dead.jpg';
    const soft404 =
      'https://animecenterbr.com/wp-content/uploads/2024/06/soft404.jpg';

    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/posts?categories=26&orderby=date&order=desc&_embed=wp:featuredmedia&_fields=slug,link,title,featured_media,_links,_embedded&per_page=24&page=1',
      () =>
        jsonResponse([
          {
            slug: 'alive-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/alive-novel-light-novel-portugues-pt-br/',
            title: {
              rendered: 'Alive Novel – Light Novel – Português (PT-BR)',
            },
            featured_media: 101,
            _links: {},
            _embedded: { 'wp:featuredmedia': [{ source_url: aliveEmbedded }] },
          },
          {
            slug: 'batch-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/batch-novel-light-novel-portugues-pt-br/',
            title: {
              rendered: 'Batch Novel – Light Novel – Português (PT-BR)',
            },
            featured_media: 202,
          },
          {
            slug: 'dead-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/dead-novel-light-novel-portugues-pt-br/',
            title: { rendered: 'Dead Novel – Light Novel – Português (PT-BR)' },
            featured_media: 303,
            _embedded: { 'wp:featuredmedia': [{ source_url: deadCover }] },
          },
          {
            slug: 'soft-404-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/soft-404-light-novel-portugues-pt-br/',
            title: { rendered: 'Soft 404 – Light Novel – Português (PT-BR)' },
            featured_media: 404,
            _embedded: { 'wp:featuredmedia': [{ source_url: soft404 }] },
          },
        ]),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/media?include=202&per_page=100&_fields=id,source_url,guid',
      () =>
        jsonResponse([
          {
            id: 202,
            guid: { rendered: aliveBatch },
          },
        ]),
    );
    routes.set(`HEAD ${aliveEmbedded}`, () => headResponse(200, 'image/jpeg'));
    routes.set(`HEAD ${aliveBatch}`, () => headResponse(200, 'image/jpeg'));
    routes.set(`HEAD ${deadCover}`, () => headResponse(404, 'text/html'));
    routes.set(`HEAD ${soft404}`, () => headResponse(200, 'text/html'));

    const novels = await plugin.popularNovels(1, { showLatestNovels: true });

    assert.deepEqual(novels, [
      {
        name: 'Alive Novel',
        path: '/alive-novel-light-novel-portugues-pt-br/',
        cover: aliveEmbedded,
      },
      {
        name: 'Batch Novel',
        path: '/batch-novel-light-novel-portugues-pt-br/',
        cover: aliveBatch,
      },
      {
        name: 'Dead Novel',
        path: '/dead-novel-light-novel-portugues-pt-br/',
        cover: undefined,
      },
      {
        name: 'Soft 404',
        path: '/soft-404-light-novel-portugues-pt-br/',
        cover: undefined,
      },
    ]);
    assert.equal(
      requests.filter(r => r.url.includes('/wp-json/wp/v2/media?')).length,
      1,
    );
  });

  it('enriches popularNovels and searchNovels pages via a single batched slug lookup', async () => {
    const aliveUrl =
      'https://animecenterbr.com/wp-content/uploads/2025/01/alive.jpg';
    const deadUrl =
      'https://animecenterbr.com/wp-content/uploads/2024/05/dead.jpg';
    routes.set(
      'GET https://animecenterbr.com/light-novels-2/',
      () => new Response(CATALOGUE_HTML),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/posts?slug=alive-novel-light-novel-portugues-pt-br,dead-novel-light-novel-portugues-pt-br,no-cover-light-novel-portugues-pt-br&per_page=3&_embed=wp:featuredmedia&_fields=slug,link,title,featured_media,_links,_embedded',
      () =>
        jsonResponse([
          {
            slug: 'alive-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/alive-novel-light-novel-portugues-pt-br/',
            _embedded: { 'wp:featuredmedia': [{ source_url: aliveUrl }] },
          },
          {
            slug: 'dead-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/dead-novel-light-novel-portugues-pt-br/',
            _embedded: { 'wp:featuredmedia': [{ source_url: deadUrl }] },
          },
        ]),
    );
    routes.set(`HEAD ${aliveUrl}`, () => headResponse(200, 'image/jpeg'));
    routes.set(`HEAD ${deadUrl}`, () => headResponse(404, 'text/html'));

    const popular = await plugin.popularNovels(1, { showLatestNovels: false });
    assert.deepEqual(popular, [
      {
        name: 'Alive Novel',
        path: '/alive-novel-light-novel-portugues-pt-br/',
        cover: aliveUrl,
      },
      {
        name: 'Dead Novel',
        path: '/dead-novel-light-novel-portugues-pt-br/',
        cover: undefined,
      },
      {
        name: 'No Cover',
        path: '/no-cover-light-novel-portugues-pt-br/',
        cover: undefined,
      },
    ]);

    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/posts?slug=alive-novel-light-novel-portugues-pt-br&per_page=1&_embed=wp:featuredmedia&_fields=slug,link,title,featured_media,_links,_embedded',
      () =>
        jsonResponse([
          {
            slug: 'alive-novel-light-novel-portugues-pt-br',
            link: 'https://animecenterbr.com/alive-novel-light-novel-portugues-pt-br/',
            _embedded: { 'wp:featuredmedia': [{ source_url: aliveUrl }] },
          },
        ]),
    );
    const search = await plugin.searchNovels('alive', 1);
    assert.deepEqual(search, [
      {
        name: 'Alive Novel',
        path: '/alive-novel-light-novel-portugues-pt-br/',
        cover: aliveUrl,
      },
    ]);
  });

  it('falls back to featured_media via slug and media endpoint when body image is dead', async () => {
    const deadBodyImg =
      'https://animecenterbr.com/wp-content/uploads/2023/01/dead-banner.jpg';
    const aliveFeatured =
      'https://animecenterbr.com/wp-content/uploads/2025/01/featured.jpg';
    routes.set(
      'GET https://animecenterbr.com/light-novels-2/',
      () => new Response(CATALOGUE_HTML),
    );
    routes.set(
      'GET https://animecenterbr.com/alive-novel-light-novel-portugues-pt-br/',
      () =>
        new Response(`
          <h1 class="title">Alive Novel – Light Novel – Português (PT-BR)</h1>
          <article class="single">
            <p><img src="${deadBodyImg}"></p>
            <ul>
              <li><strong>Autor:</strong> Jane Doe</li>
              <li><strong>Status:</strong> Em andamento</li>
            </ul>
            <p><strong>Sinopse:</strong> Uma ótima história.</p>
            <ul><li><a href="https://animecenterbr.com/alive-novel-cap-1/">Capítulo 1</a></li></ul>
            <div class="post-share"></div>
          </article>
        `),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/posts?slug=alive-novel-light-novel-portugues-pt-br&_embed=wp:featuredmedia&_fields=featured_media,_links,_embedded',
      () => jsonResponse([{ featured_media: 777 }]),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/media/777?_fields=id,source_url,guid',
      () =>
        jsonResponse({
          id: 777,
          source_url: deadBodyImg,
          guid: { rendered: aliveFeatured },
        }),
    );
    routes.set(`HEAD ${deadBodyImg}`, () => headResponse(404, 'text/html'));
    routes.set(`HEAD ${aliveFeatured}`, () => headResponse(200, 'image/jpeg'));

    const novel = await plugin.parseNovel(
      '/alive-novel-light-novel-portugues-pt-br/',
    );
    assert.equal(novel.cover, aliveFeatured);
    assert.equal(novel.author, 'Jane Doe');
    assert.equal(novel.status, 'Ongoing');
    assert.equal(novel.chapters.length, 1);
  });

  it('keeps cover undefined when both body image and featured_media are unreachable', async () => {
    const deadImg =
      'https://animecenterbr.com/wp-content/uploads/2024/05/arena_capa.jpg';
    routes.set(
      'GET https://animecenterbr.com/light-novels-2/',
      () => new Response(CATALOGUE_HTML),
    );
    routes.set(
      'GET https://animecenterbr.com/dead-novel-light-novel-portugues-pt-br/',
      () =>
        new Response(`
          <h1 class="title">Dead Novel – Light Novel – Português (PT-BR)</h1>
          <article class="single">
            <p><img src="${deadImg}"></p>
            <ul><li><a href="https://animecenterbr.com/dead-novel-cap-1/">Capítulo 1</a></li></ul>
            <div class="post-share"></div>
          </article>
        `),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/posts?slug=dead-novel-light-novel-portugues-pt-br&_embed=wp:featuredmedia&_fields=featured_media,_links,_embedded',
      () =>
        jsonResponse([
          {
            featured_media: 197307,
            _embedded: { 'wp:featuredmedia': [{ source_url: deadImg }] },
          },
        ]),
    );
    routes.set(
      'GET https://animecenterbr.com/wp-json/wp/v2/media/197307?_fields=id,source_url,guid',
      () =>
        jsonResponse({
          id: 197307,
          source_url: deadImg,
          guid: { rendered: deadImg },
        }),
    );
    routes.set(`HEAD ${deadImg}`, () => headResponse(404, 'text/html'));

    const novel = await plugin.parseNovel(
      '/dead-novel-light-novel-portugues-pt-br/',
    );
    assert.equal(novel.cover, undefined);
    assert.equal(novel.status, 'Completed');
  });
});
