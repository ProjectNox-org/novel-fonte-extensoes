// Run offline with: node --test scripts/blnovels.test.js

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

const SITE = 'https://blnovels.com';
const PLUGIN_CLOUDFLARE = 'Cloudflare is blocking requests. Try again later.';
const PLUGIN_EMPTY = 'No readable content was found.';
const CHAPTER_WEBVIEW_HINT =
  'Cloudflare check required: open the chapter in WebView, complete the check, then retry.';
const SITE_WEBVIEW_HINT =
  'Cloudflare check required: open the source in WebView, complete the check, then retry.';

let plugin;
let tmpFile;
let calls;
let respond;
const originalFetchApi = globalThis.__blnovelsFetchApi;

function mockResponse({
  status = 200,
  body = '',
  headers = {},
  url = `${SITE}/novel/`,
} = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: new Headers(headers),
    text: async () => body,
  };
}

function makeFilters(overrides = {}) {
  return {
    collection: { ...plugin.filters.collection, ...overrides.collection },
    genre: { ...plugin.filters.genre, ...overrides.genre },
    m_orderby: { ...plugin.filters.m_orderby, ...overrides.m_orderby },
  };
}

const LISTING_HTML = `<!doctype html><html><head><title>Manga - BL Novels</title>
<script>(function(){var u='/cdn-cgi/challenge-platform/scripts/jsd/main.js';})();</script></head>
<body>
  <article class="bl-nm-card" data-novel-id="231811">
    <a href="https://blnovels.com/novel/please-return-to-the-greant-temple/" class="bl-nm-card__cover">
      <img src="https://blnovels.com/wp-content/uploads/2026/12/photo_2026-12-26_13-14-04_32327-350x476.png" class="bl-nm-card__img" />
    </a>
    <div class="bl-nm-card__body">
      <h3 class="bl-nm-card__title">
        <a href="https://blnovels.com/novel/please-return-to-the-greant-temple/">Please Return to the Greant Temple</a>
      </h3>
    </div>
  </article>
  <article class="bl-nm-card" data-novel-id="227506">
    <a href="https://blnovels.com/novel/um-bilionario-disfarcado-de-amor/" class="bl-nm-card__cover">
      <img src="https://blnovels.com/wp-content/uploads/2026/12/IMG-20261212-WA0295-350x476.jpg" class="bl-nm-card__img" />
    </a>
    <div class="bl-nm-card__body">
      <h3 class="bl-nm-card__title">
        <a href="https://blnovels.com/novel/um-bilionario-disfarcado-de-amor/">Um Bilionário Disfarçado de Amor.</a>
      </h3>
    </div>
  </article>
  <article class="bl-nm-card" data-novel-id="227506">
    <a href="https://blnovels.com/novel/um-bilionario-disfarcado-de-amor/" class="bl-nm-card__cover">
      <img src="https://blnovels.com/wp-content/uploads/2026/12/IMG-20261212-WA0295-350x476.jpg" />
    </a>
    <div class="bl-nm-card__body">
      <h3 class="bl-nm-card__title">
        <a href="https://blnovels.com/novel/um-bilionario-disfarcado-de-amor/">Duplicada</a>
      </h3>
    </div>
  </article>
</body></html>`;

const DETAIL_HTML = `<!doctype html><html><head><title>Please Return To The Greant Temple - BL Novels</title></head>
<body>
  <div class="summary_image">
    <img src="https://blnovels.com/wp-content/uploads/2026/12/photo_2026-12-26_13-14-04_32327.png" />
  </div>
  <h1 class="bl-nm-novel-title">Please Return to the Greant Temple</h1>
  <dl class="bl-nm-meta-strip">
    <div class="bl-nm-meta-item">
      <dt>Autor</dt>
      <dd><a href="https://blnovels.com/autor/nokmal/">녹말캔디 / Nokmal Candy</a></dd>
    </div>
    <div class="bl-nm-meta-item">
      <dt>Artista</dt>
      <dd>Artista Exemplo</dd>
    </div>
    <div class="bl-nm-meta-item">
      <dt>Status</dt>
      <dd><span class="bl-nm-status-dot is-ongoing"></span>Em andamento</dd>
    </div>
  </dl>
  <span class="bl-nm-genres-links">
    <a href="https://blnovels.com/genero/bl/">BL</a>
    <a href="https://blnovels.com/genero/romance/">Romance</a>
    <a href="https://blnovels.com/genero/romance-bl-2/">Romance</a>
    <a href="https://blnovels.com/genero/yaoi/">Yaoi</a>
  </span>
  <div class="post-rating"><div class="post-total-rating"><span class="score">0</span></div></div>
  <div class="description-summary">
    <div class="summary__content bl-nm-synopsis-box">
      <p>Primeiro parágrafo da sinopse.</p>
      <p>Segundo parágrafo da sinopse.</p>
    </div>
  </div>
  <ul class="main version-chap">
    <li class="wp-manga-chapter bl-nm-chap-item">
      <a href="https://blnovels.com/novel/please-return-to-the-greant-temple/capitulo-02/" class="bl-nm-chap-link">
        <span class="bl-nm-chap-link__left">
          <span class="bl-nm-chap-name">Capitulo 02</span>
        </span>
        <span class="bl-nm-chap-date">
          <span class="bl-nm-card__chap-new">NOVO</span>
          <span class="bl-nm-chap-date__text">24 minutos ago</span>
        </span>
      </a>
    </li>
    <li class="wp-manga-chapter bl-nm-chap-item">
      <a href="https://blnovels.com/novel/please-return-to-the-greant-temple/capitulo-01/" class="bl-nm-chap-link">
        <span class="bl-nm-chap-link__left">
          <span class="bl-nm-chap-name">Capitulo 01</span>
        </span>
        <span class="bl-nm-chap-date">
          <span class="bl-nm-chap-date__text"></span>
        </span>
      </a>
    </li>
    <li class="wp-manga-chapter bl-nm-chap-item">
      <a href="javascript:void(0)" class="bl-nm-chap-link">
        <span class="bl-nm-chap-name">Ignorado</span>
      </a>
    </li>
    <li class="wp-manga-chapter bl-nm-chap-item">
      <a href="https://blnovels.com/novel/please-return-to-the-greant-temple/capitulo-00/" class="bl-nm-chap-link">
        <span>Capitulo 00</span>
        <span class="bl-nm-card__chap-new">NOVO</span>
        <span class="bl-nm-chap-date">5 horas ago</span>
      </a>
    </li>
  </ul>
</body></html>`;

before(async () => {
  const result = await esbuild.build({
    entryPoints: [path.join(REPO_ROOT, 'plugins/portuguese/blnovels.ts')],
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
    plugins: [
      {
        name: 'stub-fetch-api',
        setup(build) {
          build.onResolve({ filter: /^@libs\/fetch$/ }, () => ({
            path: 'stub-fetch-api',
            namespace: 'stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents:
              'export const fetchApi = (...args) => globalThis.__blnovelsFetchApi(...args);',
            loader: 'js',
          }));
        },
      },
    ],
  });
  tmpFile = path.join(os.tmpdir(), `blnovels-test-${process.pid}.cjs`);
  await fs.writeFile(tmpFile, result.outputFiles[0].text, 'utf8');
  plugin = require(tmpFile).default;
  globalThis.__blnovelsFetchApi = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return mockResponse(respond(String(url), init));
  };
});

beforeEach(() => {
  calls = [];
  respond = () => ({ body: LISTING_HTML });
});

after(async () => {
  if (originalFetchApi === undefined) {
    delete globalThis.__blnovelsFetchApi;
  } else {
    globalThis.__blnovelsFetchApi = originalFetchApi;
  }
  await fs.unlink(tmpFile).catch(() => undefined);
});

describe('BL Novels plugin', () => {
  it('exposes metadata, 108 genres, and omits hardcoded User-Agent header', async () => {
    assert.equal(plugin.id, 'blnovels');
    assert.equal(plugin.name, 'BL Novels');
    assert.equal(plugin.version, '1.0.2');
    assert.equal(plugin.filters.genre.options.length, 109);
    assert.equal(plugin.filters.collection.options.length, 3);
    assert.equal(plugin.filters.m_orderby.options.length, 6);

    await plugin.popularNovels(1, { filters: plugin.filters });
    assert.equal(calls.length, 1);
    const headers = calls[0].init.headers || {};
    const headerNames = Object.keys(headers).map(k => k.toLowerCase());
    assert.equal(headerNames.includes('user-agent'), false);
    assert.equal(headers['Accept-Language'], 'pt-BR,pt;q=0.9,en;q=0.8');
  });

  it('parses .bl-nm-card catalog, pagination, and filters without treating challenge-platform script on 200 as block', async () => {
    const novels = await plugin.popularNovels(1, { filters: plugin.filters });
    assert.equal(calls[0].url, `${SITE}/novel/?m_orderby=latest`);
    assert.deepEqual(novels, [
      {
        name: 'Please Return to the Greant Temple',
        cover:
          'https://blnovels.com/wp-content/uploads/2026/12/photo_2026-12-26_13-14-04_32327.png',
        path: '/novel/please-return-to-the-greant-temple/',
      },
      {
        name: 'Um Bilionário Disfarçado de Amor.',
        cover:
          'https://blnovels.com/wp-content/uploads/2026/12/IMG-20261212-WA0295.jpg',
        path: '/novel/um-bilionario-disfarcado-de-amor/',
      },
    ]);

    await plugin.popularNovels(2, {
      filters: makeFilters({
        collection: { value: 'completas' },
        m_orderby: { value: 'views' },
      }),
    });
    assert.equal(calls[1].url, `${SITE}/completas/page/2/?m_orderby=views`);

    await plugin.popularNovels(2, {
      filters: makeFilters({
        collection: { value: 'nacionais' },
        genre: { value: 'bl' },
        m_orderby: { value: 'rating' },
      }),
      showLatestNovels: true,
    });
    assert.equal(calls[2].url, `${SITE}/genero/bl/page/2/?m_orderby=latest`);

    respond = () => ({ status: 404, body: '<title>Page Not Found</title>' });
    assert.deepEqual(
      await plugin.popularNovels(99, { filters: plugin.filters }),
      [],
    );
  });

  it('handles searchNovels for normal terms, empty strings without fetch, and non-existent queries', async () => {
    assert.deepEqual(await plugin.searchNovels('   ', 1), []);
    assert.equal(calls.length, 0);

    const found = await plugin.searchNovels('amor', 2);
    assert.equal(calls[0].url, `${SITE}/page/2/?s=amor&post_type=wp-manga`);
    assert.equal(found.length, 2);

    respond = () => ({
      status: 200,
      body: '<html><head><title>None</title></head><body><p>Nada encontrado</p></body></html>',
    });
    assert.deepEqual(await plugin.searchNovels('zzxxyyqq998877', 1), []);
  });

  it('parses redesign novel detail metadata, deduplicated genres, PT-BR status, and clean inline chapters without ajax', async () => {
    respond = () => ({ body: DETAIL_HTML });
    const novel = await plugin.parseNovel(
      '/novel/please-return-to-the-greant-temple/',
    );

    assert.equal(calls.length, 1);
    assert.equal(novel.name, 'Please Return to the Greant Temple');
    assert.equal(
      novel.cover,
      'https://blnovels.com/wp-content/uploads/2026/12/photo_2026-12-26_13-14-04_32327.png',
    );
    assert.equal(novel.author, '녹말캔디 / Nokmal Candy');
    assert.equal(novel.artist, 'Artista Exemplo');
    assert.equal(novel.status, 'Ongoing');
    assert.equal(novel.genres, 'BL,Romance,Yaoi');
    assert.equal(novel.rating, undefined);
    assert.equal(
      novel.summary,
      'Primeiro parágrafo da sinopse.\n\nSegundo parágrafo da sinopse.',
    );
    assert.equal(novel.chapters.length, 3);
    assert.deepEqual(
      novel.chapters.map(c => ({
        name: c.name,
        path: c.path,
      })),
      [
        {
          name: 'Capitulo 00',
          path: '/novel/please-return-to-the-greant-temple/capitulo-00/',
        },
        {
          name: 'Capitulo 01',
          path: '/novel/please-return-to-the-greant-temple/capitulo-01/',
        },
        {
          name: 'Capitulo 02',
          path: '/novel/please-return-to-the-greant-temple/capitulo-02/',
        },
      ],
    );
    assert.match(novel.chapters[2].releaseTime, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(novel.chapters[1].releaseTime, null);
    assert.match(novel.chapters[0].releaseTime, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('propagates Cloudflare error from ajax/chapters fallback instead of masking it', async () => {
    respond = url => {
      if (url.endsWith('/ajax/chapters/')) {
        return {
          status: 403,
          headers: { 'cf-mitigated': 'challenge' },
          body: '<html><head><title>Just a moment...</title></head></html>',
        };
      }
      return {
        body: `<html><body>
          <h1 class="bl-nm-novel-title">Sem Inline</h1>
          <span class="bl-nm-status-pill">Concluída</span>
        </body></html>`,
      };
    };

    await assert.rejects(
      () => plugin.parseNovel('/novel/sem-inline/'),
      err => {
        assert.equal(err.code, PLUGIN_CLOUDFLARE);
        assert.equal(err.status, 403);
        assert.equal(err.message, SITE_WEBVIEW_HINT);
        return true;
      },
    );
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.headers['X-Requested-With'], 'XMLHttpRequest');
  });

  it('parses chapter prose, removes noise widgets, falls back to .reading-content .text-left, and throws EmptyContent when empty', async () => {
    respond = () => ({
      body: `<html><body>
        <div class="bl-nm-prose reading-content">
          <div class="bl-chapter-prose">
            <div class="bl-nm-alert-banner">Aviso de proteção do site</div>
            <p>Um parágrafo suficientemente longo com história real para passar no filtro de conteúdo.</p>
            <span class="bl-wattpad-bubble">12</span>
            <div class="bl-nm-protection-toast">Cópia bloqueada</div>
            <script>ignored()</script>
            <style>.x{color:red}</style>
            <ins class="adsbygoogle"></ins>
          </div>
        </div>
      </body></html>`,
    });

    const chapter1 = await plugin.parseChapter('/novel/obra/cap-1/');
    assert.match(chapter1, /história real/);
    assert.equal(/bl-wattpad-bubble/.test(chapter1), false);
    assert.equal(/bl-nm-protection-toast/.test(chapter1), false);
    assert.equal(/bl-nm-alert-banner/.test(chapter1), false);
    assert.equal(/<script/.test(chapter1), false);
    assert.equal(/<style/.test(chapter1), false);
    assert.equal(/adsbygoogle/.test(chapter1), false);

    respond = () => ({
      body: `<html><body>
        <div class="reading-content">
          <div class="bl-chapter-prose"></div>
          <div class="text-left">
            <p>Conteúdo alternativo no fallback clássico com texto suficiente para leitura completa.</p>
          </div>
        </div>
      </body></html>`,
    });
    const chapter2 = await plugin.parseChapter('/novel/obra/cap-2/');
    assert.match(chapter2, /fallback clássico/);

    respond = () => ({
      body: '<html><body><div class="reading-content"><p>Curto</p></div></body></html>',
    });
    await assert.rejects(
      () => plugin.parseChapter('/novel/obra/cap-3/'),
      err => {
        assert.equal(err.code, PLUGIN_EMPTY);
        return true;
      },
    );
  });

  it('throws structured Cloudflare error on chapter challenge and listing Bot Verification', async () => {
    respond = () => ({
      status: 403,
      headers: { 'cf-mitigated': 'challenge' },
      body: '<html><head><title>Just a moment...</title></head><body>Enable JavaScript</body></html>',
    });
    await assert.rejects(
      () => plugin.parseChapter('/novel/obra/cap-cf/'),
      err => {
        assert.equal(err.code, PLUGIN_CLOUDFLARE);
        assert.equal(err.status, 403);
        assert.equal(err.message, CHAPTER_WEBVIEW_HINT);
        return true;
      },
    );

    respond = () => ({
      status: 403,
      body: '<html><head><title>Bot Verification</title></head><body>Blocked</body></html>',
    });
    await assert.rejects(
      () => plugin.popularNovels(1, { filters: plugin.filters }),
      err => {
        assert.equal(err.code, PLUGIN_CLOUDFLARE);
        assert.equal(err.status, 403);
        assert.equal(err.message, SITE_WEBVIEW_HINT);
        return true;
      },
    );
  });
});
