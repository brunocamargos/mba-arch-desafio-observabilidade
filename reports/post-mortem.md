# Post-mortem: pedidos confirmados sem cobrança

Todos os horários são de 03/12/2026, em UTC (horário de Brasília = UTC−3).

## Resumo

Quando a cobrança terminava em erro inesperado, o pedido era confirmado para o cliente mesmo assim, sem que o dinheiro entrasse. Na reprodução, 74 pedidos foram confirmados sem cobrança aprovada em 94 segundos, somando 72.926,74. Por fora tudo respondia 2xx, e o erro só existia dentro do worker, que não o registrava em log, span ou métrica.

## Impacto

Período reproduzido: `cenario-a`, de 22:43:44 a 22:45:19 (pedidos criados nesse intervalo).

| Medida | Valor | Origem | Precisão |
| ------ | ----- | ------ | -------- |
| Pedidos criados | 169 | Log da api | Contagem exata |
| Pedidos afetados | 74 (43,8%) | Log do worker, linhas `error`, `pedido_id` distintos | Contagem exata |
| Pedidos afetados | 74 | Contador `cobrancas_processadas_total{resultado="falha"}`: 214 antes, 288 depois | Diferença exata do contador, sem reinício do worker |
| Pedidos afetados | cerca de 77,5 | `increase()[3m]` do Prometheus, em 22:45:30 | Estimativa, porque o `increase()` extrapola a janela |
| Valor envolvido | 72.926,74 | Soma de `valor_total` no Postgres dos 74 pedidos do log | Exato para os 74 pedidos |

As fontes divergem porque o `increase()` é estimativa. O número de referência é 74, confirmado pelo log e pelo contador. Os 74 estão com status `confirmado` no banco.

A métrica responde quantos pedidos foram afetados, mas não quanto valiam, pois não carrega valor. O banco tem o valor, mas não distingue pedido pago de não pago. O valor envolvido só aparece cruzando os `pedido_id` do log com o banco.

O total do mês relatado pelo financeiro não foi calculado: não há telemetria desse período.

## Detecção

- **Como foi descoberto:** pelo financeiro, no fechamento do mês, cruzando pedidos confirmados com o dinheiro que entrou. Nenhum alerta existia.
- **Quanto o alerta leva:** cerca de 93 segundos, da primeira falha (22:43:44.619) ao webhook do `FalhaEmCobrancas` no receptor (22:45:17.250). Desse tempo, 1 minuto é o `for` da regra, cerca de 10 segundos são o `group_wait` do Alertmanager, e o restante é a proporção subir na janela de 2 minutos, que ainda continha o tráfego saudável do `normal`.
- **O que a diferença significa:** a detecção dependia de conferência contábil mensal e passa a levar cerca de um minuto e meio. Na reprodução, 74 pedidos já tinham sido afetados até o disparo: o alerta limita o prejuízo, não o impede.

## Causa raiz

Arquivo `src/worker/conciliacao.ts`, função `decidirStatusDoPedido`:

```ts
  let recusado = false;

  try {
    const resultado = await processarPagamento(clienteId, valorTotal);
    recusado = !resultado.aprovado;
    cobrancasProcessadas.inc({ resultado: resultado.aprovado ? 'aprovada' : 'recusada' });
  } catch (erro) {
    registrarFalhaLegado(erro);
    cobrancasProcessadas.inc({ resultado: 'falha' });
    registrarErro(erro, 'falha ao processar pagamento', { pedido_id: pedidoId });
  }

  return recusado ? 'recusado' : 'confirmado';
```

A variável `recusado` começa em `false`. Quando `processarPagamento` lança exceção, o `catch` não altera essa variável nem relança o erro, e a função devolve `confirmado`. Ou seja, "não sabemos se cobrou" é tratado como "cobrou".

As linhas `cobrancasProcessadas.inc` e `registrarErro` são da instrumentação. Antes dela, o `catch` só chamava `registrarFalhaLegado`, que guarda o erro em uma lista na memória do processo.

## Evidências

**Trace no Jaeger:** `254ec97e1fd0ac59e5a283be6434153c`, com 20 spans da api e do worker. O span `pedido.processar` mostra:

```text
otel.status_code         ERROR
otel.status_description  gateway respondeu de forma inesperada
pedido.id                1754
pedido.status            confirmado
pedido.valor_total       1108.31
```

**Query PromQL:** pedidos confirmados sem cobrança aprovada, avaliada em 22:45:30.

```promql
sum(increase(pedidos_confirmados_total[3m])) - sum(increase(cobrancas_processadas_total{resultado="aprovada"}[3m]))
```

Resultado: `77.45`. A query `sum(increase(cobrancas_processadas_total{resultado="falha"}[3m]))`, no mesmo instante, devolve o mesmo valor: o que sobra de confirmados equivale às falhas.

**Busca no log, caso individual:**

```bash
docker compose logs --no-log-prefix api worker | grep 254ec97e1fd0ac59e5a283be6434153c
```

```json
{"timestamp":"2026-12-03T22:43:44.569Z","level":"info","service":"api","msg":"pedido 1754 criado para cli-0367","trace_id":"254ec97e1fd0ac59e5a283be6434153c","span_id":"0226009a52506d04","pedido_id":1754}
{"timestamp":"2026-12-03T22:43:44.569Z","level":"info","service":"worker","msg":"mensagem do pedido 1754 recebida da fila","trace_id":"254ec97e1fd0ac59e5a283be6434153c","span_id":"39579a6978b4e1f9","pedido_id":1754}
{"timestamp":"2026-12-03T22:43:44.619Z","level":"error","service":"worker","msg":"falha ao processar pagamento: gateway respondeu de forma inesperada","trace_id":"254ec97e1fd0ac59e5a283be6434153c","span_id":"39579a6978b4e1f9","pedido_id":1754}
{"timestamp":"2026-12-03T22:43:44.621Z","level":"info","service":"worker","msg":"pedido 1754 ficou confirmado","trace_id":"254ec97e1fd0ac59e5a283be6434153c","span_id":"39579a6978b4e1f9","pedido_id":1754}
```

**Contagem e valor:** IDs com falha no log, cruzados com o banco.

```bash
IDS=$(docker compose logs --no-log-prefix --since 2026-12-03T22:43:44Z --until 2026-12-03T22:46:00Z worker \
  | grep 'falha ao processar pagamento' | grep -o '"pedido_id":[0-9]*' | cut -d: -f2 | paste -sd,)
docker compose exec -T postgres sh -c "psql -U \$POSTGRES_USER -d \$POSTGRES_DB -c \"SELECT status, COUNT(*), SUM(valor_total) FROM pedidos WHERE id IN ($IDS) GROUP BY status\""
```

Resultado:

```text
   status   | count |   sum
------------+-------+----------
 confirmado |    74 | 72926.74
(1 row)
```

## Lições aprendidas

**O que correu bem**

- Métrica, trace, log e banco apontam para a mesma história, e o `trace_id` leva de um ao outro.
- O alerta derivado do SLO ficou em silêncio no `normal` e disparou no `cenario-a`.

**O que correu mal**

- O erro era capturado e não chegava a log, span ou métrica.
- O monitoramento olhava só HTTP e latência, que ficaram saudáveis durante todo o incidente.
- O banco não guarda o resultado da cobrança, o que impede separar pagos de não pagos sem a telemetria.
- Na investigação, uma carga `cenario-a` esquecida em segundo plano contaminou a primeira medição.

**Onde tivemos sorte**

- O financeiro cruzou os números. Sem isso, o problema seguiria invisível.
- A falha reproduz em menos de um minuto, sem depender de um gateway real.

## Itens de ação

| Ação | Tipo | Prioridade |
| ---- | ---- | ---------- |
| Corrigir `decidirStatusDoPedido`: em exceção, não confirmar; manter o pedido `pendente` e tentar de novo com chave de idempotência, para não cobrar duas vezes | evitar | P0 |
| Conciliar os pedidos confirmados sem cobrança e decidir com o financeiro como tratar cada um | mitigar | P0 |
| Manter o alerta `FalhaEmCobrancas` e o painel de confirmados x aprovadas como monitoramento permanente | mitigar | P1 |
| Gravar no banco o resultado da cobrança de cada pedido | mitigar | P1 |
| Adicionar teste que exija que exceção na cobrança nunca resulte em `confirmado` | evitar | P1 |

## Timeline

| Horário (UTC) | Evento | Fonte |
| ------------- | ------ | ----- |
| antes de 03/12 | Financeiro relata pedidos confirmados e não cobrados | Queixa |
| 21:36 | Medição inicial descartada: carga `cenario-a` esquecida em segundo plano | `docker ps` |
| 21:47:55 | Primeira reprodução: `cenario-a` ligado após linha de base com `normal` | Terminal |
| 21:47:56 | Primeira falha dessa reprodução (pedido 851) | Log |
| 21:52:22 | Pedido 1340 falha e é confirmado 2 ms depois; trace localizado no Jaeger | Log e Jaeger |
| 22:40:32 | Regra `FalhaEmCobrancas` carregada; carga `normal` por 3 minutos, sem alerta | Receptor |
| 22:43:44 | `cenario-a` ligado | Log |
| 22:43:44.619 | Primeira falha (pedido 1754) | Log |
| 22:43:44.621 | Pedido 1754 fica `confirmado`, 2 ms depois | Log |
| cerca de 22:44:10 | Alerta em `pending` | Prometheus |
| cerca de 22:45:10 | Alerta em `firing` | Prometheus |
| 22:45:17.250 | Webhook recebido | Receptor |
| cerca de 22:45:19 | Carga interrompida | Log |
| 22:47:47 | Alerta `resolved`, porque a carga parou; o defeito continua na aplicação | Receptor |
