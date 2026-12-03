import { cobrancasProcessadas } from '../telemetria/metricas';
import { registrarErro } from '../telemetria/rastreamento';
import { processarPagamento } from './pagamento';
import { registrarFalhaLegado } from './registro-legado';

export type StatusDoPedido = 'confirmado' | 'recusado';

export async function decidirStatusDoPedido(
  clienteId: string,
  valorTotal: number,
  pedidoId?: number
): Promise<StatusDoPedido> {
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
}
