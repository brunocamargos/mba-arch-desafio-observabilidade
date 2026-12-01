import { SpanStatusCode, trace } from '@opentelemetry/api';
import { log } from './log';
import { NOME_DO_SERVICO } from './servico';

export const tracer = trace.getTracer(NOME_DO_SERVICO);

export function registrarErro(
  erro: unknown,
  motivo: string,
  campos?: Record<string, unknown>
): void {
  const excecao = erro instanceof Error ? erro : new Error(String(erro));
  const span = trace.getActiveSpan();

  span?.recordException(excecao);
  span?.setStatus({ code: SpanStatusCode.ERROR, message: excecao.message });

  log.error(motivo + ': ' + excecao.message, campos);
}
