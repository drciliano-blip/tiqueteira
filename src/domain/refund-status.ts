/**
 * Máquina de estado da devolução (`refunds.status`).
 *
 * `processing` é o único estado que muda: a operadora confirma
 * (`succeeded`) ou recusa (`failed`). Os dois são finais — uma resposta
 * atrasada de uma chamada concorrente não pode desfazer o que já foi
 * decidido, senão um `failed` tardio liberava o saldo e o pedido era
 * devolvido de novo.
 */
export const ESTADOS_DEVOLUCAO = ['requested', 'processing', 'succeeded', 'failed'] as const;
export type EstadoDevolucao = (typeof ESTADOS_DEVOLUCAO)[number];

const TRANSICOES: Record<EstadoDevolucao, readonly EstadoDevolucao[]> = {
  requested: ['processing'],
  processing: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
};

export function podeTransicionarDevolucao(de: EstadoDevolucao, para: EstadoDevolucao): boolean {
  return TRANSICOES[de].includes(para);
}
