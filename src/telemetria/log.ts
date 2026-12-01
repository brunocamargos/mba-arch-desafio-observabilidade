import { trace } from '@opentelemetry/api';
import { NOME_DO_SERVICO } from './servico';

type Nivel = 'info' | 'warn' | 'error';

type Campos = Record<string, unknown>;

function escrever(level: Nivel, msg: string, campos: Campos = {}): void {
  const contextoDoSpan = trace.getActiveSpan()?.spanContext();

  const linha = {
    timestamp: new Date().toISOString(),
    level,
    service: NOME_DO_SERVICO,
    msg,
    trace_id: contextoDoSpan?.traceId ?? '',
    span_id: contextoDoSpan?.spanId ?? '',
    ...campos,
  };

  process.stdout.write(JSON.stringify(linha) + '\n');
}

export const log = {
  info(msg: string, campos?: Campos): void {
    escrever('info', msg, campos);
  },
  warn(msg: string, campos?: Campos): void {
    escrever('warn', msg, campos);
  },
  error(msg: string, campos?: Campos): void {
    escrever('error', msg, campos);
  },
};
