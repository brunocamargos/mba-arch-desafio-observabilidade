import { ROOT_CONTEXT, propagation } from '@opentelemetry/api';
import http from 'node:http';
import { atualizarStatusPedido } from '../db/consultas';
import { esperarBanco, fecharPool } from '../db/pool';
import { migrar } from '../db/migracao';
import { consumirPedido, criarConexaoRedis } from '../fila/fila';
import { log } from '../telemetria/log';
import { TIPO_DE_CONTEUDO, coletar, pedidosConfirmados } from '../telemetria/metricas';
import { registrarErro, tracer } from '../telemetria/rastreamento';
import { decidirStatusDoPedido } from './conciliacao';

const porta = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 8081);

let rodando = true;

function iniciarServidorDeSaude(): http.Server {
  const servidor = http.createServer(async (requisicao, resposta) => {
    if (requisicao.url === '/health') {
      resposta.writeHead(200, { 'content-type': 'application/json' });
      resposta.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (requisicao.url === '/metrics') {
      resposta.writeHead(200, { 'content-type': TIPO_DE_CONTEUDO });
      resposta.end(await coletar());
      return;
    }

    resposta.writeHead(404, { 'content-type': 'application/json' });
    resposta.end(JSON.stringify({ erro: 'rota nao encontrada' }));
  });

  servidor.listen(porta, () => {
    log.info('worker ouvindo na porta ' + porta);
  });

  return servidor;
}

async function processarMensagem(mensagem: Record<string, unknown>): Promise<void> {
  const pedidoId = Number(mensagem.pedido_id);
  const clienteId = String(mensagem.cliente_id);
  const valorTotal = Number(mensagem.valor_total);
  const contextoDaApi = propagation.extract(
    ROOT_CONTEXT,
    (mensagem.contexto ?? {}) as Record<string, string>
  );

  const atributos = {
    'pedido.id': pedidoId,
    'cliente.id': clienteId,
    'pedido.valor_total': valorTotal,
  };

  await tracer.startActiveSpan(
    'pedido.processar',
    { attributes: atributos },
    contextoDaApi,
    async (span) => {
      try {
        log.info('mensagem do pedido ' + pedidoId + ' recebida da fila', {
          pedido_id: pedidoId,
        });

        const status = await decidirStatusDoPedido(clienteId, valorTotal, pedidoId);
        await atualizarStatusPedido(pedidoId, status);
        if (status === 'confirmado') {
          pedidosConfirmados.inc();
        }
        span.setAttribute('pedido.status', status);

        log.info('pedido ' + pedidoId + ' ficou ' + status, { pedido_id: pedidoId });
      } catch (erro) {
        registrarErro(erro, 'erro ao processar pedido', { pedido_id: pedidoId });
        throw erro;
      } finally {
        span.end();
      }
    }
  );
}

async function iniciar(): Promise<void> {
  await esperarBanco();
  await migrar();

  const redis = criarConexaoRedis();
  const servidor = iniciarServidorDeSaude();

  const encerrar = () => {
    rodando = false;
    servidor.close(async () => {
      redis.disconnect();
      await fecharPool();
      process.exit(0);
    });
  };

  process.on('SIGINT', encerrar);
  process.on('SIGTERM', encerrar);

  log.info('worker consumindo a fila de pedidos');

  while (rodando) {
    try {
      const mensagem = await consumirPedido(redis);

      if (mensagem) {
        await processarMensagem(mensagem);
      }
    } catch (erro) {
      registrarErro(erro, 'erro ao ler a fila');
      await new Promise((resolver) => setTimeout(resolver, 1000));
    }
  }
}

iniciar().catch((erro) => {
  log.error('worker nao conseguiu iniciar: ' + erro.message);
  process.exit(1);
});
