/**
 * Máquina de estado da execução de estorno em massa — ADR-026.
 *
 * Pura: quem decide como uma execução termina é esta tabela, não o SQL.
 */

export const ESTADOS_ESTORNO = ['processando', 'concluido', 'concluido_com_falhas'] as const;
export type EstadoEstorno = (typeof ESTADOS_ESTORNO)[number];

const TRANSICOES: Record<EstadoEstorno, readonly EstadoEstorno[]> = {
  processando: ['concluido', 'concluido_com_falhas'],
  concluido: [],
  concluido_com_falhas: [],
};

export function podeTransicionarEstorno(de: EstadoEstorno, para: EstadoEstorno): boolean {
  return TRANSICOES[de].includes(para);
}

/**
 * Como termina, quando não há mais pedido a processar. Falha real é a que
 * merece olhar humano; pedido ignorado (nada a devolver) e devolução ainda
 * aguardando a operadora não são falha.
 */
export function estadoAoConcluir(falhasReais: number): EstadoEstorno {
  return falhasReais > 0 ? 'concluido_com_falhas' : 'concluido';
}
