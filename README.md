# Do sintoma ao post-mortem

Instrumentação de uma loja online em TypeScript (api e worker ligados por uma fila Redis), com log correlacionado ao trace, métricas de negócio, dashboard, SLO com alerta e o post-mortem do incidente "pedidos confirmados sem cobrança", em [`reports/post-mortem.md`](reports/post-mortem.md).

## Como rodar

Pré-requisitos: Docker, Docker Compose v2 e `curl`.

```bash
git clone https://github.com/brunocamargos/mba-arch-desafio-observabilidade.git
cd mba-arch-desafio-observabilidade
cp .env.example .env
docker compose up -d
curl -s localhost:8080/health
```

O último comando deve devolver `{"status":"ok"}`. Se falhar, aguarde alguns segundos, porque a api espera o Postgres, e repita.

| Serviço | Endereço |
| ------- | -------- |
| api | http://localhost:8080 |
| worker | http://localhost:8081/metrics |
| Prometheus (regras e alertas) | http://localhost:9090/rules e http://localhost:9090/alerts |
| Grafana, dashboard Pedidos | http://localhost:3000/d/pedidos (usuário e senha no `.env`) |
| Jaeger | http://localhost:16686 |
| Receptor de alertas | `docker compose logs receptor-alertas` |

Gerar carga e observar o alerta:

```bash
docker compose restart receptor-alertas
docker compose run --rm -d carga normal
# aguarde 3 minutos: o log do receptor não deve trazer nenhum alerta
docker compose logs receptor-alertas

docker stop $(docker ps -q --filter name=carga-run)
docker compose run --rm -d carga cenario-a
# em cerca de 2 minutos aparece alerta=FalhaEmCobrancas status=firing
docker compose logs -f receptor-alertas

docker stop $(docker ps -q --filter name=carga-run)
```

Achar as linhas de log de um trace, com um `trace_id` copiado do Jaeger:

```bash
docker compose logs --no-log-prefix api worker | grep <trace_id>
```

Para derrubar tudo, inclusive os dados, pare a carga antes e rode `docker compose down -v`.

## Equivalências com o curso

| Aspecto | Curso (Java) | Este projeto (TypeScript) |
| ------- | ------------ | ------------------------- |
| Métricas | Micrometer com registry Prometheus, exposto pelo Actuator em `/actuator/prometheus` | `prom-client`: `Counter` e `Histogram` em um `Registry`, exposto em `/metrics` (`src/telemetria/metricas.ts`) |
| Tracing | Micrometer Tracing com o bridge do OpenTelemetry e exportação OTLP | SDK do OpenTelemetry para Node (`@opentelemetry/sdk-node`) com auto instrumentação e exportação OTLP para o Jaeger. Spans manuais com `tracer.startActiveSpan` (`src/telemetria/rastreamento.ts`) |
| Logs estruturados | Log em JSON, com `traceId` e `spanId` colocados no MDC pelo Micrometer Tracing | Logger próprio que escreve JSON no stdout e lê `trace_id` e `span_id` de `trace.getActiveSpan()` (`src/telemetria/log.ts`) |
| Propagação de contexto | W3C Trace Context nos headers HTTP, feito pelo bridge | W3C Trace Context automático no HTTP e manual na fila: `propagation.inject` grava o `traceparent` na mensagem (`src/fila/fila.ts`) e `propagation.extract(ROOT_CONTEXT, ...)` o lê no worker (`src/worker/index.ts`) |

## Decisões técnicas

### Erro de cardinalidade

O histograma `http_request_duration_seconds` usava `requisicao.path` no label `route`, gerando uma série por URL concreta (`/produtos/1`, `/produtos/2`...). Agora usa o template da rota, `requisicao.route.path` (`/produtos/:id`), e URLs que não casam com nenhuma rota recebem o valor fixo `rota_desconhecida`.

Por que derrubaria o Prometheus: cada identificador acessado cria um conjunto novo de séries do histograma, e como o Prometheus mantém todas as séries ativas em memória, o consumo cresce sem limite com o número de IDs até derrubá-lo.

### Métricas de negócio

Nenhuma delas usa identificador de pedido ou de cliente como label. O identificador fica em span e log.

| Métrica | Onde é incrementada | Pergunta que responde |
| ------- | ------------------- | --------------------- |
| `pedidos_criados_total` | api, ao gravar o pedido | Quantos pedidos entraram? |
| `pedidos_confirmados_total` | worker, quando o pedido termina `confirmado` | Quantos pedidos dissemos ao cliente que estão confirmados? |
| `cobrancas_processadas_total{resultado}` | worker, no resultado do pagamento: `aprovada`, `recusada` ou `falha` | Quantas cobranças foram aprovadas, recusadas pelo pagamento ou terminaram em falha? |

Os três contadores nascem em zero na subida, inclusive cada valor de `resultado`, para a série existir antes do primeiro evento.

Comparadas, `pedidos_confirmados_total` e `cobrancas_processadas_total{resultado="aprovada"}` devem andar juntas, e a distância entre elas é pedido confirmado sem dinheiro.

### Dashboard Pedidos

Três painéis, provisionados por `grafana/provisioning/dashboards/pedidos.json`:

| Painel | Pergunta |
| ------ | -------- |
| O sistema esta com erro? Cobrancas com falha e respostas HTTP 5xx | O sistema está com erro? |
| O sistema esta lento? Latencia p95 da API, por rota | O sistema está lento? |
| O dinheiro esta entrando? Pedidos confirmados x cobrancas aprovadas, por minuto | O dinheiro está entrando? |

Limitação: o painel de latência mede só a api. O worker não tem métrica de duração.

## SLO e alerta

**SLI:** proporção de cobranças que terminam com resposta definitiva do pagamento, aprovada ou recusada. A recusa é o pagamento funcionando e dizendo "não"; só a `falha` conta contra o serviço.

```promql
sum(rate(cobrancas_processadas_total{resultado=~"aprovada|recusada"}[30d]))
  /
sum(rate(cobrancas_processadas_total[30d]))
```

**SLO:** 99,5% em uma janela móvel de 30 dias.

**Error budget:** 100% − 99,5% = 0,5% das cobranças, ou 5 em cada 1.000, que podem falhar em 30 dias sem violar o SLO.

**Do SLO ao limiar:** o alerta dispara quando as falhas consomem o orçamento rápido demais para esperar.

1. Critério de acordar alguém: um ritmo que, mantido por 1 hora, gaste 2% do orçamento do mês.
2. Burn rate desse ritmo: 2% × 720 h (30 dias) ÷ 1 h = **14,4**. Nesse ritmo o orçamento inteiro acaba em 720 ÷ 14,4 = 50 horas.
3. Limiar: burn rate × error budget = 14,4 × 0,5% = **7,2%** de cobranças com falha.

A regra `FalhaEmCobrancas` (`prometheus/regras/cobrancas.yml`) mantém a conta visível:

```yaml
expr: |
  sum(rate(cobrancas_processadas_total{resultado="falha"}[2m]))
    /
  sum(rate(cobrancas_processadas_total[2m]))
    > 14.4 * (1 - 0.995)
for: 1m
```

- **Janela `[2m]`:** 8 coletas de 15 s, curta o bastante para disparar em poucos minutos. O tempo de detecção soma o tempo até a proporção cruzar 7,2%, o `for` de 1 minuto e cerca de 10 s do `group_wait` do Alertmanager.
- **Medido na reprodução:** sem disparo no `normal` (falha em 0%). No `cenario-a` (falha em cerca de 40%), o webhook chegou cerca de 93 s após a primeira falha.
- **Limitações:** a janela é curta, então com pouco tráfego poucas falhas podem disparar o alerta. Um vazamento lento, abaixo de 7,2%, não dispara, mesmo que estoure o SLO no mês. Isso pediria uma segunda regra com janela longa e burn rate menor.
