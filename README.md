<p align="center">
  <img src="https://raw.githubusercontent.com/ProjectNox-org/.github/main/assets/brand/nox-emblem.webp" alt="Emblema oficial do Project Nox" width="96" />
</p>

<h1 align="center">Project Nox · Extensões de Novels (Código-fonte)</h1>

<p align="center">
  Repositório-fonte oficial de plugins de novels do <strong>Project Nox</strong> para <strong>LNReader</strong> e aplicativos compatíveis, baseado no upstream <a href="https://github.com/LNReader/lnreader-plugins">LNReader/lnreader-plugins</a>.
</p>

<p align="center">
  <img alt="Total de plugins disponíveis" src="https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/total.svg" />
  · <strong>Trabalho combinado sob AGPL-3.0-only (preservando base MIT upstream)</strong> ·
  <a href="https://github.com/ProjectNox-org/novel-extensoes">Catálogo pronto para o aplicativo</a>
</p>

## Sobre este repositório

Este é o repositório de **desenvolvimento e código-fonte** das extensões de novels do Project Nox. Os arquivos aqui são escritos em TypeScript/JavaScript e compilados automaticamente pela nossa infraestrutura de CI para o repositório de distribuição [**`ProjectNox-org/novel-extensoes`**](https://github.com/ProjectNox-org/novel-extensoes).

Se você deseja apenas adicionar o catálogo de novels no **LNReader** do seu dispositivo, utilize o repositório de distribuição:

```text
https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/.dist/plugins.min.json
```

## Arquitetura do ecossistema Project Nox

| Ecossistema | Código-fonte | Distribuição (Catálogo) |
|---|---|---|
| **Novels (LNReader)** | [`novel-fonte-extensoes`](https://github.com/ProjectNox-org/novel-fonte-extensoes) | [`novel-extensoes`](https://github.com/ProjectNox-org/novel-extensoes) |
| **Mangás (Mihon/Tachiyomi)** | [`manga-fonte-extensoes`](https://github.com/ProjectNox-org/manga-fonte-extensoes) | [`manga-extensoes`](https://github.com/ProjectNox-org/manga-extensoes) |
| **Animes (Aniyomi/Anikku)** | [`anime-fonte-extensoes`](https://github.com/ProjectNox-org/anime-fonte-extensoes) | [`anime-extensoes`](https://github.com/ProjectNox-org/anime-extensoes) |

## Estrutura do projeto

| Caminho | Finalidade |
|---|---|
| `plugins/<idioma>/` | Plugins individuais escritos em TypeScript (`*.ts`). |
| `plugins/multisrc/<tema>/` | Geradores e templates multi-fonte (`sources.json`, `template.ts`, `generator.js`). |
| `public/static/` | Ícones e ativos estáticos publicados com o catálogo compilado. |
| `src/` e `scripts/` | Runtime compartilhado, tipos do LNReader, compilador e gerador de manifestos. |
| `docs/` | Guias técnicos originais de criação e teste de plugins (`quickstart.md`, `docs.md`, `testing.md`). |
| `.github/` | Workflows (`sync_upstream.yml`, `build_push.yml`), scripts Nox-wins, guardas de consistência e `nox-protected.txt`. |

## Sincronização automática (Nox-wins) e publicação

O workflow [`sync_upstream.yml`](.github/workflows/sync_upstream.yml) monitora o repositório upstream **`LNReader/lnreader-plugins`** (branch `master`) a cada 15 minutos e em execuções manuais:

1. **Atualização automática:** plugins não modificados pelo Project Nox recebem melhorias e novas fontes do upstream automaticamente.
2. **Proteção de correções Nox:** plugins listados em [`.github/nox-protected.txt`](.github/nox-protected.txt) ou modificados localmente passam por merge 3-vias seguro; em conflitos, a versão do Project Nox prevalece e o conflito é isolado em [`.github/sync-conflicts.json`](.github/sync-conflicts.json) sem interromper o restante do catálogo.
3. **Proteção anti-downgrade:** alterações que reduziriam a versão SemVer de qualquer plugin são bloqueadas automaticamente sem inflação artificial de versões.
4. **Compilação e entrega contínua:** o workflow [`build_push.yml`](.github/workflows/build_push.yml) gera plugins multisrc, compila via TypeScript, valida todos os manifestos/ativos e publica na branch `repo` de `ProjectNox-org/novel-extensoes` somente quando houver mudanças reais.

## Desenvolvimento e compilação local

### Pré-requisitos

- **Node.js 22+** (CI executa em Node.js **24**)
- **Python 3.12+** (para scripts de verificação e sincronização em `.github/scripts/`)

```bash
# Clonar o repositório
git clone https://github.com/ProjectNox-org/novel-fonte-extensoes.git
cd novel-fonte-extensoes

# Instalar dependências de produção exatamente como no CI
npm ci --omit=dev --ignore-scripts

# Compilar todos os plugins e gerar manifestos apontando para novel-extensoes
USER_CONTENT_BASE="https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo" \
BRANCH="repo" \
npm run build:full
node ./scripts/copy-legacy-plugin-path.js

# Validar consistência de catálogo e metadados de sincronização
python3 .github/scripts/check-consistency.py --validate-catalog

# Executar suíte automatizada de testes de sincronização
python3 .github/scripts/test_sync_upstream.py
```

Para testar plugins interativamente no navegador durante o desenvolvimento completo:

```bash
npm install
npm run dev:start
```

Consulte os guias em [`docs/quickstart.md`](docs/quickstart.md), [`docs/docs.md`](docs/docs.md) e [`CODING_STANDARDS.md`](CODING_STANDARDS.md).

## Créditos e licença

- **Código-fonte base e plugins herdados (`MIT` e `ISC` — direitos dos autores originais):** os plugins e módulos herdados sem autoria do Project Nox pertencem a **Rajarshee Chatterjee** e contribuidores do **LNReader** ([`LNReader/lnreader-plugins`](https://github.com/LNReader/lnreader-plugins)) sob a **Licença MIT** ([`LICENSES/MIT.txt`](LICENSES/MIT.txt)), incluindo trecho `FuzzySearch` sob **Licença ISC** de **Wouter Rutgers** em `plugins/english/relibrary.ts` ([`LICENSES/ISC.txt`](LICENSES/ISC.txt)). O Project Nox não reivindica autoria exclusiva sobre código herdado nem retira permissões MIT/ISC originais desses arquivos.
- **Contribuições do Project Nox e trabalho combinado (`AGPL-3.0-only`):** as automações (`.github/scripts/`, `.github/workflows/`), políticas, documentação institucional, eventuais modificações/plugins próprios do Project Nox e a distribuição do trabalho combinado seguem a **GNU Affero General Public License v3.0 only** ([`LICENSE`](LICENSE)), compatível unidirecionalmente com MIT/ISC segundo a Free Software Foundation. A expressão SPDX `(AGPL-3.0-only AND MIT AND ISC)` em [`package.json`](package.json) e [`NOTICE`](NOTICE) indica o cumprimento simultâneo dessas licenças conforme a procedência de cada componente.
