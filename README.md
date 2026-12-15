<p align="center">
  <img src="https://raw.githubusercontent.com/ProjectNox-org/.github/main/assets/brand/nox-emblem.webp" alt="Emblema oficial do Project Nox" width="96" />
</p>

<h1 align="center">Project Nox · Código-fonte das Extensões de Novels</h1>

<p align="center">
  Código-fonte em TypeScript, parsers e automação de compilação para <strong>LNReader e aplicativos compatíveis</strong> (base <a href="https://github.com/LNReader/lnreader-plugins">LNReader Plugins</a>).
</p>

<p align="center">
  <img alt="Plugins disponíveis no catálogo" src="https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo/total.svg" />
  · <a href="https://github.com/ProjectNox-org/novel-extensoes"><strong>Catálogo pronto para o LNReader</strong></a>
</p>

<p align="center">
  <a href="https://livepix.gg/projectnox" target="_blank" rel="noopener noreferrer">
    <img src="https://img.shields.io/badge/%E2%99%A1%20Apoiar%20o%20Project%20Nox%20via%20LivePix-6D28D9?style=for-the-badge" alt="♡ Apoiar o Project Nox via LivePix">
  </a>
  <br>
  <sub>Apoie o ecossistema Project Nox: sua contribuição mantém tudo gratuito, ativo e sem anúncios — custeando infraestrutura (VPS, Discloud, domínios e serviços) e apoiando a equipe, colaboradores e o pessoal da scan.</sub>
</p>

> [!IMPORTANT]
> **Quer apenas instalar os plugins de novels no LNReader?**
>
> Você **não precisa baixar este repositório de código-fonte** — ele reúne apenas o código e as automações usados por desenvolvedores. Os plugins prontos para utilização estão disponíveis no catálogo oficial de distribuição:
> [**Project Nox · Extensões de Novels**](https://github.com/ProjectNox-org/novel-extensoes) (`novel-extensoes`)
>
> Para solicitar novas fontes ou relatar problemas, consulte a [Central de Pedidos (`project-nox-requests`)](https://github.com/ProjectNox-org/project-nox-requests) e acompanhe o andamento pelo [Project Nox Tracker](https://projectnox-org.github.io/project-nox-tracker/). *(A integração específica de novels nesses canais está em andamento; confirme a disponibilidade nos formulários.)*

## Sobre o projeto

O ecossistema de novels do **Project Nox** mantém o código-fonte de plugins compatíveis com o **LNReader**, a partir da base upstream [`LNReader/lnreader-plugins`](https://github.com/LNReader/lnreader-plugins):

- **TypeScript na origem, JavaScript na entrega:** cada fonte é desenvolvida em **TypeScript** e compilada para **JavaScript** (`.js/`) com manifestos JSON consumidos diretamente pelo aplicativo LNReader — os plugins rodam dentro do LNReader e **não** são instalados como APKs independentes.
- **Plugins individuais e templates multi-fonte:** combina plugins dedicados por site com geradores reutilizáveis em `plugins/multisrc/` para plataformas padronizadas.
- **Sincronização upstream com proteção Nox:** incorpora atualizações do LNReader upstream preservando correções, metadados e proteções do Project Nox listadas em [`.github/nox-protected.txt`](.github/nox-protected.txt).
- **Compilação e publicação automáticas:** validações e compilação contínua alimentam automaticamente o catálogo pronto em [`ProjectNox-org/novel-extensoes`](https://github.com/ProjectNox-org/novel-extensoes).

## Estrutura do repositório

| Caminho | Finalidade |
|---|---|
| `plugins/` | Implementação dos plugins individuais organizados por idioma (`*.ts`). |
| `plugins/multisrc/` | Templates e geradores reutilizáveis multi-fonte (`sources.json`, `template.ts`, `generator.js`). |
| `src/` | Infraestrutura compartilhada, tipos de plugin e bibliotecas internas (`@libs/*`). |
| `scripts/` | Ferramentas de compilação, minificação, geração de manifestos e verificação. |
| `public/static/` | Ícones e recursos estáticos publicados junto aos plugins compilados. |
| `docs/` | Documentação técnica de criação, API, testes e playground (`quickstart.md`, `docs.md`, `testing.md`). |
| `.github/` | Workflows (`sync_upstream.yml`, `build_push.yml`), scripts de sincronização/consistência e proteções Nox. |

## Desenvolvimento e compilação

### Pré-requisitos

- **Node.js 22+** localmente (o CI utiliza **Node.js 24** nos workflows principais de compilação e formatação).
- **Python 3.12+** (biblioteca padrão) para executar os scripts de sincronização, consistência e testes em `.github/scripts/`.
- *(Não requer JDK, Gradle nem Android SDK.)*

### Clonar e compilar localmente

```bash
git clone https://github.com/ProjectNox-org/novel-fonte-extensoes.git
cd novel-fonte-extensoes

# Instala exatamente as dependências de produção usadas pelo build (sem devDependencies)
npm ci --omit=dev --ignore-scripts
```

Para compilar localmente gerando os manifestos com os links apontando para o catálogo oficial de distribuição [`novel-extensoes`](https://github.com/ProjectNox-org/novel-extensoes) na branch `repo`, defina `USER_CONTENT_BASE` e `BRANCH` antes de rodar o build completo:

```bash
# 1. Compila multisrc, transpila TypeScript para .js/, gera .dist/plugins(.min).json e total.svg
USER_CONTENT_BASE="https://raw.githubusercontent.com/ProjectNox-org/novel-extensoes/repo" \
BRANCH="repo" \
npm run build:full

# 2. Replica o caminho legado .js/src/plugins/ esperado pelos manifestos
node ./scripts/copy-legacy-plugin-path.js

# 3. Valida integridade dos manifestos, URLs, ícones e estado de sincronização (apenas validação local)
python3 .github/scripts/check-consistency.py --validate-catalog

# 4. Executa os testes da sincronização upstream e de paridade Protobuf/JSON
python3 .github/scripts/test_sync_upstream.py
python3 .github/scripts/test_publish_protobuf.py
```

Para desenvolvimento interativo de plugins com a interface web local (`localhost:3000`), lint e formatação:

```bash
npm install
npm run dev:start
```

Os comandos acima executam apenas compilação e validação no workspace local e não publicam nada em produção.

## Sincronização upstream e publicação

O fluxo automatizado entre upstream e distribuição segue a cadeia:

```text
LNReader/lnreader-plugins (master) → ProjectNox-org/novel-fonte-extensoes (main) → compilação → ProjectNox-org/novel-extensoes (repo)
```

1. **Detecção periódica e proteção Nox-wins (`.github/workflows/sync_upstream.yml`):** um cron watchdog a cada 15 minutos (`*/15 * * * *`) combinado a pulso adaptativo de 5 minutos (`pulse_guard.py`) monitora `LNReader/lnreader-plugins`. Plugins não modificados recebem melhorias automaticamente; plugins modificados ou listados em [`.github/nox-protected.txt`](.github/nox-protected.txt) passam por merge 3-vias preservando correções do Project Nox.
2. **Isolamento de conflitos e anti-downgrade:** conflitos de merge ou falhas de compilação são isolados por unidade em [`.github/sync-conflicts.json`](.github/sync-conflicts.json) sem bloquear os demais plugins, e qualquer redução de versão SemVer é bloqueada sem inflação artificial de versões.
3. **Compilação e publicação contínua (`.github/workflows/build_push.yml`, `.github/scripts/publish_dist.mjs`, `.github/scripts/publish_protobuf.py` e `.github/workflows/publish_from_source.yml` no catálogo):** enquanto a branch `main` concentra o código-fonte TypeScript e o schema [`novel_index.proto`](.github/scripts/novel_index.proto), a branch `repo` de `novel-extensoes` recebe atomicamente `index.pb` (Protobuf `projectnox.novels.catalog.v1`) em paridade estrita com `.dist/plugins.min.json` / `.dist/plugins.json`, além dos módulos `.js/`, `public/static/`, `repo.json` e `total.svg`, sempre que houver novo commit na `main`, respeitando os intervalos automáticos dos runners sem promessa de propagação instantânea.

## Como contribuir

1. **Consulte solicitações existentes:** verifique antes pedidos e registros disponíveis na [Central de Pedidos (`project-nox-requests`)](https://github.com/ProjectNox-org/project-nox-requests) e no [Project Nox Tracker](https://projectnox-org.github.io/project-nox-tracker/).
2. **Crie uma branch a partir da `main`:** utilize um nome claro (ex.: `fix/nome-do-plugin` ou `feat/nova-fonte`).
3. **Respeite os padrões do repositório e do LNReader:** siga [`CODING_STANDARDS.md`](CODING_STANDARDS.md), [`AGENTS.md`](AGENTS.md) e os guias em [`docs/quickstart.md`](docs/quickstart.md), [`docs/docs.md`](docs/docs.md) e [`docs/testing.md`](docs/testing.md).
4. **Preserve identidade, compatibilidade e versões:** mantenha `id` estável, ajuste apenas quando necessário a versão semântica conforme as regras do LNReader e preserve os avisos de autoria originais.
5. **Execute as validações:** rode compilação, `check-consistency.py --validate-catalog` e `test_sync_upstream.py` (além de `npm run lint` / `npm run format:check` quando usar dependências completas).
6. **Abra a Pull Request exclusivamente neste repositório:** envie suas contribuições para [`ProjectNox-org/novel-fonte-extensoes`](https://github.com/ProjectNox-org/novel-fonte-extensoes) — nunca abra PRs no upstream `LNReader/lnreader-plugins` em nome do Project Nox.

## Suporte e solicitações

O Project Nox adota uma estrutura unificada de atendimento para mangás, animes e novels:

- **Central de Pedidos ([`project-nox-requests`](https://github.com/ProjectNox-org/project-nox-requests)):** canal institucional para solicitar novas extensões e relatar problemas *(integração dedicada para novels em andamento nos formulários)*.
- **Tracker ([Project Nox Tracker](https://projectnox-org.github.io/project-nox-tracker/)):** painel público para consultar e acompanhar solicitações e correções *(integração específica de novels em andamento)*.
- **Formulários técnicos deste repositório:** os modelos para desenvolvedores residem em [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE) *(a aba de Issues de `novel-fonte-extensoes` permanece desativada no momento para concentrar o fluxo nos canais institucionais)*.

## Projetos relacionados

- [**Project Nox · Extensões de Novels**](https://github.com/ProjectNox-org/novel-extensoes) — Catálogo compilado pronto para instalação no LNReader (`branch repo`).
- [**Project Nox · Código-fonte das Extensões de Mangá**](https://github.com/ProjectNox-org/manga-fonte-extensoes) — Código-fonte em Kotlin para Mihon e forks.
- [**Project Nox · Extensões de Mangá**](https://github.com/ProjectNox-org/manga-extensoes) — Catálogo de distribuição de mangás.
- [**Project Nox · Código-fonte das Extensões de Anime**](https://github.com/ProjectNox-org/anime-fonte-extensoes) — Código-fonte em Kotlin para Aniyomi, Anikku e forks.
- [**Project Nox · Extensões de Anime**](https://github.com/ProjectNox-org/anime-extensoes) — Catálogo de distribuição de animes.
- [**Central Oficial do Project Nox**](https://projectnox-org.github.io/) — Portal oficial com orientações e visão geral do ecossistema.

## Créditos e atribuições

- **Rajarshee Chatterjee** e **LNReader Contributors** ([`LNReader/lnreader-plugins`](https://github.com/LNReader/lnreader-plugins)): autoria original do ecossistema de plugins, especificação de APIs, runtime base e fontes upstream.
- **Wouter Rutgers**: utilitário `FuzzySearch` sob Licença ISC incorporado pelo upstream em [`plugins/english/relibrary.ts`](plugins/english/relibrary.ts) (`Copyright (c) 2016, Wouter Rutgers`).
- **Project Nox Contributors & Awerkori**: infraestrutura de sincronização `Nox-wins`, validação de consistência, pipelines de publicação e manutenção downstream na organização `ProjectNox-org`.

O Project Nox não declara autoria exclusiva sobre o projeto LNReader nem sobre plugins herdados de contribuidores externos.

## Licenças e informações legais

Este repositório distribui um trabalho combinado sob a **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`), respeitando integralmente os direitos autorais e permissões originais das bases herdadas sob **MIT** e **ISC**:

- **Código original herdado (`LNReader/lnreader-plugins` — Licença MIT):** os plugins, templates e runtime não modificados pelo Project Nox permanecem sob a **Licença MIT** original preservada em [`LICENSES/MIT.txt`](LICENSES/MIT.txt) e sob a titularidade de Rajarshee Chatterjee e dos respectivos contribuidores do LNReader, sem retirada das permissões MIT originalmente concedidas.
- **Componente de terceiro no upstream (Licença ISC):** o trecho `FuzzySearch` em [`plugins/english/relibrary.ts`](plugins/english/relibrary.ts) mantém os termos e o aviso da **Licença ISC** preservados em [`LICENSES/ISC.txt`](LICENSES/ISC.txt).
- **Contribuições próprias do Project Nox (`AGPL-3.0-only`):** as automações (`.github/scripts/`, `.github/workflows/`), documentação institucional e eventuais modificações ou novos plugins desenvolvidos pelo Project Nox são licenciados sob a [**GNU AGPL v3.0 only**](LICENSE).
- **Trabalho combinado (`AGPL-3.0-only`):** conforme a matriz oficial da Free Software Foundation sobre compatibilidade entre licenças, as licenças MIT (Expat) e ISC são compatíveis unidirecionalmente com a GNU AGPL-3.0-only; o conjunto combinado é distribuído sob `AGPL-3.0-only` mantendo intactos os textos e atribuições MIT/ISC. A expressão SPDX `(AGPL-3.0-only AND MIT AND ISC)` em [`package.json`](package.json) e [`NOTICE`](NOTICE) expressa o cumprimento simultâneo por escopo de componente.
- **Interação remota de rede (AGPLv3, Seção 13):** quem operar versão modificada do trabalho coberto pela AGPL-3.0-only em servidor acessível remotamente por usuários deve disponibilizar o Código-Fonte Correspondente (*Corresponding Source*).
- **Software vs marcas (AGPLv3, Seção 7(e)):** a licença de software não autoriza o uso dos nomes ou marcas *"Project Nox"*, *"Awerkori"* ou *"LNReader"* para sugerir endosso ou afiliação oficial.
- **Isenção de responsabilidade:** software livre fornecido para interoperabilidade técnica, sem garantias; o Project Nox não hospeda, armazena nem distribui conteúdo literário de terceiros.

Consulte [`NOTICE`](NOTICE), [`LICENSE`](LICENSE), [`LICENSES/MIT.txt`](LICENSES/MIT.txt) e [`LICENSES/ISC.txt`](LICENSES/ISC.txt) para os textos completos.

```text
Copyright (c) 2021 Rajarshee Chatterjee
Copyright (c) LNReader Contributors
Copyright (c) 2016, Wouter Rutgers (FuzzySearch in plugins/english/relibrary.ts)
Copyright (c) 2026 Project Nox Contributors & Awerkori

Licensed under GNU AGPL-3.0-only (Project Nox contributions and combined work),
preserving original MIT License (LNReader upstream) and ISC License (relibrary.ts).
```
