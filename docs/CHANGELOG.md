# Changelog — FBGs-Streaming (MK21 MultiServidor)

Todas as alterações notáveis deste projeto serão documentadas neste arquivo.

## [3.0.10] - 2026-12-06 — telemetria limpa, proteção de fallback no player e HTTP 429 (Smart TV / Android / Web)

- **Smart TV (player e catálogo):** remoção de flooding no ring buffer durante lotes de playlist (`playlist_batch_committed` apenas em marcos), proteção por geração (`mk21PlayGeneration` / `mk21FallbackHandledGen`) contra fallback espúrio após troca/stop de canal, fechamento limpo do timer `player_buffer` (`mk21CloseBufferingObs`) ao pausar/sair, supressão de reconexão em telas de configuração/guia/login, priorização cross-server no AutoFonte, deduplicação de sync em background (60 s por servidor), debounce no `GoBack`/`popstate` e aborto antecipado em HTTP 429 com mensagem amigável.
- **Observabilidade (Smart TV / Web / Android):** filtragem de eventos de versões anteriores ao carregar o estado persistido, deduplicação de `setScreen` e `first_interaction_ready`, cancelamento limpo de timers (`cancelTimer`/`hasActiveTimer`) e restrição de hosts de speedtest ao nível `DIAGNOSTICO`.
- **Android:** deduplicação de `screen_enter` em `ObservabilityLogger`, cancelamento de `player_buffering` no `DisposableEffect` do ExoPlayer e interrupção antecipada de retry em HTTP 429.

## [3.0.9] - 2026-12-01 — cast: Play mudo no webOS e retry do erro 701 (Android)

O bundle `ses_5d75f3b1761f4ac6` (Xiaomi 22081212UG, Android 15, v3.0.8 / 309) mostrou a TV LG (`192.168.3.18`) **recebendo** o vídeo enquanto o app anunciava falha:

- **Play sem resposta não é falha:** `SetAVTransportURI` retornava HTTP 200 e, 0,4 s depois, a TV já buscava `/stream.ts` no celular (`cast_http_request`, UA `Neptune/1.1.3`), mas o `Play` SOAP do webOS nunca fechava a resposta e estourava o readTimeout de 4,5 s. O app descartava uma transmissão que estava funcionando. O `Play` agora usa timeout curto (2,5 s) e ausência de resposta vira "pendente": o resultado é decidido pela busca real do stream no servidor local, que já existia.
- **UPnP 701 recuperável:** as tentativas seguintes eram recusadas com `701 (Transition not available)` porque a TV ainda fechava a sessão anterior, e o app desistia na primeira resposta. O `SetAVTransportURI` passa a repetir com `Stop` + espera progressiva (600 ms, 1,2 s) por até 3 tentativas, mantendo o fallback de metadata vazia em cada uma.
- **UI do cast:** a verificação de fetch no celular roda também quando o SOAP termina em timeout (antes só em sucesso); timeout não dispara mais o fallback automático para a URL direta (era o que provocava o 701) e ganhou mensagem própria apontando a aba ESPELHAR VIA WEB.
- **Testes:** `DlnaCastTest` cobre, com um renderizador DLNA falso, Play mudo (sucesso pendente), 701 transitório recuperado em 3 tentativas e 701 permanente reportado ao usuário.

## [Não lançado] - descoberta DLNA sem depender de multicast + cast confirmado (Android)

Com a 3.0.7 instalada a TV continuou sem receber o vídeo, tanto no Wi-Fi 5 GHz quanto no 2,4 GHz trocando os dois aparelhos de rede. Duas causas ficam de pé nesse cenário e as duas foram atacadas:

- **Descoberta sem multicast:** roteador com IGMP snooping (comum nas duas faixas) ou isolamento parcial descarta o M-SEARCH enviado para `239.255.255.250` e a TV nunca responde — sem nenhum evento de rejeição, porque o pacote nem chega a voltar. A varredura agora envia a primeira rajada também por broadcast (`255.255.255.255` e `x.y.z.255` de cada interface de LAN) e por unicast host a host na `/24` local, registrando `dlna_probe_targets` com os IPs/interfaces usados. As travas de segurança seguem iguais (só IPv4 privado, `controlURL` no mesmo host).
- **Cast confirmado de verdade:** `SetAVTransportURI` + `Play` retornando HTTP 200 só prova que a TV aceitou o comando; antes o app anunciava "Transmitindo" mesmo quando a TV nunca conseguia buscar o vídeo. O servidor local passou a contar requisições por IP (`cast_http_request`) e o app espera até 10 s pela primeira busca da TV: sem ela, o cast não é dado como concluído, o evento `cast_fetch_missing` registra porta e contadores, e o modo proxy cai automaticamente para a URL direta antes de mostrar erro. A mensagem final aponta isolamento de clientes (AP isolation) ou firewall quando a TV aceita o comando e não busca o stream.
- **Tela de busca:** o aviso de "nenhuma TV encontrada" agora cita o isolamento de clientes do roteador, que é a causa mais comum quando o IP manual também falha.

## [3.0.7] - 2026-12-01 — cast DLNA instrumentado (Android)

O bundle `ses_3c28c56895d240ed` (v3.0.6 / 307) não trouxe **um único evento de DLNA**: descoberta, escolha da TV e comandos SOAP só escreviam no logcat, então o diagnóstico não distinguia "nenhuma TV apareceu" de "a TV recusou o comando" ou de "a TV nunca alcançou o celular".

- **Rastro do cast no diagnóstico:** novos eventos `dlna_scan_start`, `dlna_device_found`, `dlna_device_rejected` (com motivo), `dlna_scan_complete` (encontrados/descartados), `dlna_cast_start`, `dlna_cast_step` (Stop / SetAVTransportURI / Play, com HTTP e erro UPnP) e `dlna_cast_end`, além de `cast_server_start` (porta e IP local usado no link), `cast_server_error`, `cast_peer_rejected` e `cast_http_request` (a TV buscou a página/stream e se o token foi aceito).
- **TV com duas interfaces na descoberta:** quando o `LOCATION` do SSDP é um IPv4 privado diferente do IP que respondeu (Wi-Fi + Ethernet), a checagem é refeita sem exigir IP idêntico, mantendo as demais travas (http, faixa RFC 1918 e `controlURL` no mesmo host) e registrando `dlna_location_relaxed`. Antes a TV era descartada em silêncio.
- **Motivo do descarte visível:** aparelho sem serviço AVTransport, descrição vazia ou `controlURL` em outro host passam a aparecer com o motivo no lugar de simplesmente não entrar na lista de TVs.

## [3.0.6] - 2026-12-01 — ajustes derivados do diagnóstico da v3.0.5 (Android)

Correções extraídas do bundle de diagnóstico `ses_aeb3a1f23a3e4196` (Xiaomi 22081212UG, Android 15, v3.0.5 / Code 306). O carimbo de versão e o `mk21.apk` continuam sendo gerados no release (`npm run bump` + build assinado).

- **Player — começa pela fonte saudável:** `PlaybackSourceFallback` marca o host que falhou (10 min de janela) e o próximo play abre direto na fonte alternativa, em vez de repetir o host quebrado e gastar ~16 s até o fallback. Host já marcado espera 6 s de buffering (antes: 15 s fixos) antes de cair para a próxima fonte.
- **Player — sem retry inútil:** erros que não mudam repetindo a mesma URL (`ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED`, codec/DRM, HTTP 4xx exceto 408/425/429) vão direto para o fallback e registram `player_retry_skipped` com o motivo. Retentativas de rede passam a ter backoff de 1,5 s/4 s.
- **Player — rastreabilidade:** `player_first_frame` reaproveita o `correlationId` de abertura do mesmo item (antes `player_open` e `player_first_frame` saíam com IDs diferentes) e os eventos do player passam a ser atribuídos a `screen=player` (antes tudo saía como `screen=home`).
- **Sync em segundo plano — falhas visíveis:** `background_task_end` passa a informar `failedCount`, `failureReasons` (timeout/dns/connect/io/empty_result), `budgetExhaustedCount` e `totalMs`; cada lista gera `playlist_sync_item` com duração e resultado. Um servidor travado não segura mais a fila (teto de 120 s por lista e orçamento total de 4 min), e cada execução usa timer/correlationId próprios — antes duas sincronizações consumiam a mesma chave e o evento final saía sem `correlationId`/`durationMs` (ex.: 260 s com `syncedCount: 0` e nenhum motivo).
- **OTA:** timeouts explícitos no cliente do manifesto (conexão 10 s, leitura 20 s, chamada 25 s) no lugar de tentativas de 24–46 s travadas em DNS; cada verificação usa timer próprio (fim dos erros duplicados sem `correlationId`) e o erro agora é classificado (`failureKind`: dns/timeout/connect/io/policy).
- **Diagnóstico:** o bundle passa a exportar apenas os eventos da sessão atual, com contagem de linhas de sessões anteriores omitidas (o pacote da 3.0.5 misturava eventos da 2.9.3 com o cabeçalho da 3.0.5) e sem contar a própria exportação em `exportedLines`.

## [3.0.1] - 2026-11-22

Substitui a 2.10.1 (não publicada) sobre a 2.10.0 — Code 302, com atualização pela própria TV em Configurações → Atualização.

- **Tamanho da fonte só afeta o texto:** a escala (`--font-scale`) parou de redimensionar a barra lateral, a coluna de configurações, paddings, alturas mínimas dos botões e a grade de 3 colunas. Agora as telas mantêm o mesmo layout em qualquer um dos 6 tamanhos; só a tipografia cresce.
- **Player principal sem moldura amarela:** o foco do D-Pad desenhava `outline` amarelo de 4 px nas bordas do vídeo (regras `:focus` globais). O container do player (`#videoContainer`, `.video-box`, `#tvPlayer`) foi excluído do anel de foco.
- **Memória no webOS:** a sincronização de catálogos em segundo plano passou a rodar em fila única (antes, conectar numa fonte + "Sincronizar Todas" mantinha dois catálogos grandes no heap ao mesmo tempo), o JSON do catálogo não duplica mais o texto de 30–40 MB no `join` dos chunks, e cada sync registra o heap em uso/limite. O log de homologação ganhou as linhas `Memória:` e `Sessão:` (a segunda detecta encerramento inesperado da execução anterior, indício de OOM).

## [2.9.6] - 2026-11-20

- **Catálogo JSON como fonte principal na Smart TV:** em vez de baixar a lista M3U inteira (77–108 MB nos servidores atuais), o app passou a montar o catálogo por `player_api.php` (`get_live_streams`, `get_vod_streams`, `get_series` + categorias), com fallback automático para o M3U. Medido: ~16 MB/4 s no VLOG e ~46 MB/8 s no MK21 PRÓ, contra 77 MB/13 s e 108 MB/>20 s do M3U. Preferência ajustável em `localStorage.mk21_catalog_mode` (`json`, `m3u`, `auto`).
- **Carga de listas na Smart TV (IPK):** o timeout de 45 s por formato derrubava listas XUI grandes (50–108 MB) no meio do streaming; agora são 20 s para a primeira resposta, 30 s de tolerância sem receber dados e teto de 5 min, com watchdog reiniciado a cada chunk. O sync em segundo plano do servidor saiu de 50 s para 4 min. O diagnóstico em tempo real passou a registrar host, HTTP, tamanho, bytes recebidos, tempo, velocidade, itens parseados e o motivo exato do abort (sem dados / sem resposta / limite).

- **Busca de legendas por IMDb ID (`/api/subtitles`):** o proxy agora consulta o OpenSubtitles pelo ID do IMDb (`imdb_id`) em vez do título, evitando legenda de outro filme. Se o app não mandar `imdb_id`, o proxy resolve o título no catálogo do IMDb (catálogo com cache de 24h) e usa o ID exato; episódios `SxxEyy` passam a buscar por `parent_imdb_id` + `season_number`/`episode_number`. Quando a resolução falha, mantém a busca por título. A resposta inclui `imdbId` e `matchedBy`. Android, Smart TV e Web não precisam de mudança: continuam chamando o mesmo endpoint.

## [2.9.1] - 2026-11-19

- **Sincronização em Nuvem Multiplataforma (`/api/sync`):** sincronização de **Favoritos** e **Continuar Assistindo (VOD)** entre **Android ↔ Smart TV ↔ Web** usando código de pareamento `MK21-XXXX-XXXX`, banco Neon Postgres (`user_sync_state`) e merge determinístico Last-Write-Wins (LWW) sem sobrescrever edições entre aparelhos.
- **OpenSubtitles + Ajuste de Sincronia (`±0.5s`) + Pular Abertura/Créditos:** novo proxy `/api/subtitles` (conversão SRT → WebVTT + deslocamento de timestamps), busca de legendas online no diálogo Áudio/Legendas (Android e Smart TV) e botão flutuante **Pular Abertura / Pular Créditos** em filmes e séries.
- **Guia de Programação & EPG Público (`/api/epg`):** nova aba **GUIA** em duas colunas e grade **Timeline** na Smart TV (D-pad 100%), carregador XMLTV por regex sem DOMParser, fallback público `/api/epg` (meuguia.tv) sem credenciais Xtream (Smart TV e Android), busca **No Ar Agora**, **LCN editável**, importação local de `.m3u`, mascaramento de URLs/credenciais e áudio independente Live/VOD + Smart Audio.
- **HUD de zapping & Teclado Virtual D-pad:** cartão de zapping com contagem regressiva e teclado QWERTY PT-BR (4 modos) na Smart TV.
- **Estabilidade Android Compose & CI:** `SafeDialog` + `SafeAndroidTextToolbar` eliminando crashes de `FloatingActionMode` no `DecorView`; guarda no `validate.yml` para bumps de versão antes da publicação do `release.yml`; bump multiplataforma sincronizado para **v2.9.1 (Code 291)**.

## [2.9.0] - 2026-11-15

- **MK21 AI Copilot (Android):** Redimensionamento da janela do diálogo para teclado virtual (`SOFT_INPUT_ADJUST_RESIZE` + `.imePadding()` / `.navigationBarsPadding()`), caixa de entrada expansível até 5 linhas (`132.dp`) com envio alinhado à base e fechamento automático do teclado.
- **Respostas dinâmicas no Copilot:** Indicador de digitação animado com 3 pontos pulsantes, cursor piscante durante streaming, renderização leve de Markdown (`**negrito**`, listas `- ` / `• `, URLs destacadas), auto-scroll que respeita rolagem manual com botão flutuante `⤓ Ir para o fim` e chips contextuais de continuação após cada resposta.
- **Sincronização Multiplataforma v2.9.0 (Code 290):** Atualização coordenada dos manifestos Android, Web/PWA, LG webOS e Samsung Tizen.

## [2.8.0] - 2026-11-14

- **Hardening OTA & Assinatura Android:** `ApkSignatureVerifier` e `Mk21UpdateManager` passaram a validar SHA-256 em modo *fail-closed*, redirecionamentos HTTPS restritos a hosts GitHub oficiais e assinatura de certificado do APK antes da instalação; `validate.yml` exige assinatura de upload e checa sincronismo contra `app/build.gradle.kts` (`versionCode = 280`).
- **Segurança de Proxies & Rede:** Proteção anti-SSRF/DNS-rebinding e CORS restrito no proxy Vercel (`api/proxy.js`), autenticação por token de sessão aleatório (`SecureRandom`) no `Mk21ProxyStation` e `LocalHttpServer`, sanitização contra XSS no receiver local e remoção de CAs de usuário do `network_security_config.xml` de release.
- **Fonte Única Web & Limpeza:** Unificação de `index.html`, `sw.js` (`mk21-cache-v2.8.0`), `api/proxy.js` e manifestos a partir da raiz com `scripts/sync-web.mjs --check` no CI; remoção de `backups/`, `builds/archives/` e dezenas de `.ipk`/`.apk` históricos duplicados.

## [2.5.0] - 2026-11-06

- **Identidade Visual:** Atualização da marca oficial MK21 ("Mais que um número é resultado") com tipografia metálica, glow rubi e restrição de altura máxima (50px).
- **Smart TV (LG webOS / Tizen):** Restauração do fluxo de autenticação com modal fullscreen de login, navegação D-pad estrita e compensação de teclado virtual (OSK `translateY(-160px)`).
- **Smart TV:** Mapeamento da tecla BACK (webOS 461 / Tizen 10009 / Escape) com interceptação de blur de input para evitar o encerramento acidental do app.
- **Web / PWA:** Invalidação de cache com Service Worker `mk21-cache-v2.5.0`.
- **Android:** Sincronização de versão `2.5.0` (Build `250`) mantendo chaves de assinatura e identificadores legados intactos.

## [2.3.7] - 2026-10-30

- **Android:** agrupa URLs alternativas do mesmo canal/conteúdo M3U por `tvg-id` ou, sem ID, por nome, categoria e tipo normalizados.
- **Android:** adiciona seleção manual e fallback automático entre URLs da playlist, mantendo a troca já existente entre servidores.
- **Android:** preserva a posição de filmes e episódios ao trocar de fonte e migra o catálogo Room sem apagar dados.

## [2.1.2] - 2026-10-21

- Sincronização das versões Android, Web/PWA, webOS e Tizen para `2.1.2` / `212`.
- Atualização dos manifests de deploy e dos metadados de servidores.
- Pacote webOS gerado e validado; o APK Android de release aguarda assinatura de produção.

## [2.0.0] - 2026-10-17

### 🚀 Destaques da Release Major (v2.0.0)
Esta versão marca uma reestruturação arquitetural completa do ecossistema FBGs-Streaming / MK21 MultiServidor, focando em segurança corporativa (OWASP), eliminação definitiva de gargalos de memória em Smart TVs e redução drástica da latência de troca de canal (*zapping*).

---

### 🔒 Segurança & Hardening (OWASP)
- **Correção Crítica de SSRF no Proxy (`api/proxy.js`)**:
  - Implementada validação de DNS reverso e bloqueio de IPs locais, privados (RFC 1918) e metadados de nuvem (`169.254.169.254`, `localhost`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`).
  - Restrição de protocolos aceitos estritamente para `http:` e `https:`.
  - Controle de timeout de 12 segundos via `AbortController` com respostas HTTP 504 adequadas.
- **Prevenção Estrita contra Stored XSS**:
  - Erradicação de `innerHTML` na renderização de nomes de canais, categorias e EPG (`PlayerOverlay.js`).
  - Adoção uniforme de `textContent` e validação de URLs seguras para logotipos.

---

### ⚡ Performance & Escalabilidade
- **Parser M3U Não-Bloqueante via Web Worker (`workers/playlistWorker.js`)**:
  - Processamento em background de listas com mais de 100.000 itens em lotes de 500 registros.
  - Consumo de heap V8 reduzido de ~480 MB para ~42 MB, eliminando travamentos por falta de memória (*OOM crash*) em TVs LG webOS e Samsung Tizen legadas.
- **Fast-Start Buffer & Zero Latency Zapping (<500ms)**:
  - Android: `DefaultLoadControl` configurado com `minBufferMs = 5000` e `bufferForPlaybackMs = 500`.
  - Web & Smart TV: `Hls.js` configurado com `lowLatencyMode = true`, `startFragPrefetch = true` e back-buffer de 10s.
  - Pré-carregamento dos manifestos master do próximo canal e canal anterior no `PlayerController`.

---

### 🏗️ Arquitetura & Player
- **Prevenção de Áudio Fantasma (*Audio Leak*)**:
  - Desanexação atômica de mídia (`stopLoad()`, `detachMedia()`, `video.removeAttribute('src')`, `video.load()`) antes de inicializar novas streams.
- **Desacoplamento de Estado Global & Focus Guard**:
  - Estado de busca isolado em `currentFilteredItems`, prevenindo a destruição do catálogo base em memória.
  - Gerenciador de histórico por pilha (*Stack-based FSM*) integrado aos keycodes de retorno de controles remotos (461, 10009, Escape).

---

### 📦 Sincronização de Metadados Multiplataforma
- `app/build.gradle.kts`: `versionName = "2.0.0"`, `versionCode = 200`
- `smart-tv/version.json`: `2.0.0` (Código 200)
- `smart-tv/mk21-tv/version.json`: `2.0.0`
- `smart-tv/mk21-tv/appinfo.json`: `2.0.0`
- `smart-tv/webos/appinfo.json`: `2.0.0`
- `smart-tv/tizen/config.xml`: `2.0.0`
- `web/version.json`: `2.0.0`
- `manifest.json`: `2.0.0`
- `api/version.json`: `2.0.0`
