// Run offline with: node --test scripts/centralnovel.test.js

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LNW_DIR = path.join(REPO_ROOT, 'plugins/multisrc/lightnovelwp');
const require = createRequire(import.meta.url);

let LightNovelWPPlugin;
let centralNovelMeta;
let knoxtMeta;
let tmpFile;
let respond;
const originalFetch = globalThis.fetch;

const wrapNovelPage = (site, title, entryContentHtml) => `
  <html>
    <head><title>${title}</title></head>
    <body>
      <img class="ts-post-image" title="${title}" src="${site}cover.jpg" />
      <div class="genxed"><a href="#">Ação</a><a href="#">Drama</a></div>
      <div class="spe">
        <span><b>Autor:</b> Asato Asato</span>
        <span><b>Status:</b> Em andamento</span>
      </div>
      <div class="entry-content" itemprop="description">
        ${entryContentHtml}
      </div>
      <div class="eplister">
        <ul>
          <li>
            <a href="${site}capitulo-2/">
              <div class="epl-num">2</div>
              <div class="epl-title">Capítulo 2</div>
              <div class="epl-date">2025-01-02</div>
            </a>
          </li>
          <li>
            <a href="${site}capitulo-1/">
              <div class="epl-num">1</div>
              <div class="epl-title">Capítulo 1</div>
              <div class="epl-date">2025-01-01</div>
            </a>
          </li>
        </ul>
      </div>
    </body>
  </html>
`;

before(async () => {
  const sources = JSON.parse(
    await fs.readFile(path.join(LNW_DIR, 'sources.json'), 'utf8'),
  );
  centralNovelMeta = sources.find(s => s.id === 'centralnovel');
  knoxtMeta = sources.find(s => s.id === 'knoxt');

  const templateSource = await fs.readFile(
    path.join(LNW_DIR, 'template.ts'),
    'utf8',
  );
  const result = await esbuild.build({
    stdin: {
      contents: `${templateSource}\nexport default LightNovelWPPlugin;\n`,
      resolveDir: LNW_DIR,
      sourcefile: 'template.ts',
      loader: 'ts',
    },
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

  tmpFile = path.join(os.tmpdir(), `centralnovel-test-${process.pid}.cjs`);
  await fs.writeFile(tmpFile, result.outputFiles[0].text, 'utf8');
  LightNovelWPPlugin = require(tmpFile).default;

  globalThis.fetch = async url => {
    const urlStr = String(url);
    const body = respond(urlStr);
    const res = new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    Object.defineProperty(res, 'url', { value: urlStr });
    return res;
  };
});

after(async () => {
  globalThis.fetch = originalFetch;
  await fs.unlink(tmpFile).catch(() => undefined);
});

describe('Central Novel (lightnovelwp cleanSummary option)', () => {
  it('configures centralnovel at version 1.2.13 with cleanSummary enabled', () => {
    assert.ok(centralNovelMeta);
    assert.equal(centralNovelMeta.options?.lang, 'Portuguese');
    assert.equal(centralNovelMeta.options?.cleanSummary, true);
    assert.equal(centralNovelMeta.options?.versionIncrements, 1);

    const plugin = new LightNovelWPPlugin(centralNovelMeta);
    assert.equal(plugin.id, 'centralnovel');
    assert.equal(plugin.name, 'Central Novel');
    assert.equal(plugin.version, '1.2.13');
    assert.equal(knoxtMeta.options?.cleanSummary, undefined);
  });

  it('extracts nested 86: Eighty Six synopsis and strips AVISO, credit and DMCA blocks', async () => {
    const plugin = new LightNovelWPPlugin(centralNovelMeta);
    const entryContent = `
      <div style="text-align: justify;">
        <p>República de San Magnolia.</p>
        <p>Por muito tempo esse país foi atacado por seu vizinho, o Império, que desenvolveu veículos chamados Legion.</p>
        <p>No entanto, essa era apenas a versão oficial. A história de despedida desses dois começa!</p>
        <hr>
        <hr>
        <h4 style="text-align: center;"><strong>AVISO</strong></h4>
        <p style="text-align: center;">Esta novel é traduzida pela <a href="https://novelmania.com.br/">Novel Mania</a> e seus colaboradores, o conteúdo é agregado e divulgado pela Central Novel.</p>
        <h3 style="text-align: center;"><a href="https://novelmania.com.br/novels/86-oitenta-e-seis">Novel Mania</a></h3>
      </div>
      <hr>
      <p style="text-align: center;">Se você possui os direitos legais sobre a obra e deseja solicitar a remoção do conteúdo, entre em contato.</p>
      <p style="text-align: center;">Para outros assuntos e reclamações você também é livre para entrar em contato.</p>
    `;
    respond = () => wrapNovelPage(plugin.site, '86: Eighty Six', entryContent);

    const novel = await plugin.parseNovel('series/86-eighty-six/');
    assert.ok(novel.summary.startsWith('República de San Magnolia.'));
    assert.ok(novel.summary.includes('Legion.'));
    assert.ok(
      novel.summary.includes('A história de despedida desses dois começa!'),
    );
    assert.equal(novel.summary.split('\n\n').length, 3);
    assert.doesNotMatch(novel.summary, /AVISO/i);
    assert.doesNotMatch(novel.summary, /Novel Mania/i);
    assert.doesNotMatch(novel.summary, /direitos legais/i);
    assert.doesNotMatch(novel.summary, /reclama[çc][õo]es/i);
  });

  it('cleans TBATE/Shadow Slave layout with direct paragraph followed by hr, AVISO, AI notice and DMCA', async () => {
    const plugin = new LightNovelWPPlugin(centralNovelMeta);
    const entryContent = `
      <p style="text-align: justify;">Crescendo na pobreza, Sunny nunca esperou nada de bom da vida.<br>Um efeito colateral fatal aguardava.</p>
      <div style="text-align: justify;">
        <hr>
        <hr>
        <h4><strong>AVISO</strong></h4>
        <p>Este conteúdo foi traduzido automaticamente por meio de Inteligência Artificial (I.A.).</p>
      </div>
      <hr>
      <p>Se você possui os direitos legais sobre a obra e deseja solicitar a remoção, entre em contato.</p>
      <div class="video-container"><iframe src="https://www.youtube.com/embed/abc"></iframe></div>
    `;
    respond = () => wrapNovelPage(plugin.site, 'Shadow Slave', entryContent);

    const novel = await plugin.parseNovel('series/shadow-slave/');
    assert.equal(
      novel.summary,
      'Crescendo na pobreza, Sunny nunca esperou nada de bom da vida.\nUm efeito colateral fatal aguardava.',
    );
    assert.doesNotMatch(
      novel.summary,
      /AVISO|Inteligência Artificial|direitos legais/i,
    );
  });

  it('keeps clean synopsis intact when there is no hr and drops standalone disclaimer paragraphs', async () => {
    const plugin = new LightNovelWPPlugin(centralNovelMeta);
    const entryContent = `
      <div class="code-block">Ad banner</div>
      <script>window.ad = true;</script>
      <p>Esta é a história de um homem chamado Kim Sae Jin.</p>
      <p>Esta novel foi traduzida pela Cloud Novels e o conteúdo é agregado e divulgado sem autorização.</p>
      <p>Acompanhe-o em sua jornada para retomar sua vida.</p>
    `;
    respond = () =>
      wrapNovelPage(plugin.site, 'A Monster Who Levels Up', entryContent);

    const novel = await plugin.parseNovel('series/a-monster-who-levels-up/');
    assert.equal(
      novel.summary,
      'Esta é a história de um homem chamado Kim Sae Jin.\n\nAcompanhe-o em sua jornada para retomar sua vida.',
    );
    assert.doesNotMatch(novel.summary, /Ad banner|Cloud Novels|agregado/i);
  });

  it('preserves 100% legacy behavior for lightnovelwp sources without cleanSummary', async () => {
    const plugin = new LightNovelWPPlugin(knoxtMeta);
    const entryContent = `
      <p>Hero wakes up in another world.</p>
      <div class="code-block">Ad block ignored by legacy parser</div>
      <p>AVISO: this literal text stays untouched when cleanSummary is disabled.</p>
    `;
    respond = () => wrapNovelPage(plugin.site, 'Legacy Novel', entryContent);

    const novel = await plugin.parseNovel('series/legacy-novel/');
    assert.equal(
      novel.summary,
      'Hero wakes up in another world.\n\nAVISO: this literal text stays untouched when cleanSummary is disabled.',
    );
    assert.doesNotMatch(novel.summary, /Ad block ignored/);
  });
});
