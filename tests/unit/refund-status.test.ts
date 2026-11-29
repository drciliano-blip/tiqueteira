import { describe, expect, it } from 'vitest';

import { podeTransicionarDevolucao } from '@/domain/refund-status';

describe('máquina de estado da devolução', () => {
  it('processing fecha em succeeded ou failed', () => {
    expect(podeTransicionarDevolucao('processing', 'succeeded')).toBe(true);
    expect(podeTransicionarDevolucao('processing', 'failed')).toBe(true);
  });
  it('estados finais não mudam: resposta atrasada não desfaz a confirmação', () => {
    expect(podeTransicionarDevolucao('succeeded', 'failed')).toBe(false);
    expect(podeTransicionarDevolucao('failed', 'succeeded')).toBe(false);
    expect(podeTransicionarDevolucao('succeeded', 'processing')).toBe(false);
  });
});
