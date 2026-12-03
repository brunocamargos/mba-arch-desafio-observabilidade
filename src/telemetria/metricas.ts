import client from 'prom-client';

export const registro = new client.Registry();

client.collectDefaultMetrics({ register: registro });

export const pedidosCriados = new client.Counter({
  name: 'pedidos_criados_total',
  help: 'Pedidos criados pela api',
  registers: [registro],
});

export const pedidosConfirmados = new client.Counter({
  name: 'pedidos_confirmados_total',
  help: 'Pedidos que terminaram com status confirmado',
  registers: [registro],
});

export const cobrancasProcessadas = new client.Counter({
  name: 'cobrancas_processadas_total',
  help: 'Cobrancas processadas pelo worker, por resultado',
  labelNames: ['resultado'],
  registers: [registro],
});

for (const resultado of ['aprovada', 'recusada', 'falha']) {
  cobrancasProcessadas.inc({ resultado }, 0);
}

export const TIPO_DE_CONTEUDO = registro.contentType;

export function coletar(): Promise<string> {
  return registro.metrics();
}
