/**
 * O erro do Drizzle embrulha o do Postgres: o nome da restrição violada fica
 * em `cause.constraint_name`, não no texto da mensagem. Conferir o texto dava
 * falso — e a tela mostrava erro genérico em vez da mensagem pronta.
 */
export function violouRestricao(erro: unknown, restricao: string): boolean {
  let atual: unknown = erro;
  for (let i = 0; i < 4 && atual; i++) {
    const e = atual as { constraint_name?: string; constraint?: string; cause?: unknown };
    if (e.constraint_name === restricao || e.constraint === restricao) return true;
    atual = e.cause;
  }
  return false;
}
