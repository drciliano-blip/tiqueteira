'use client';

/** Abre a impressão do navegador, onde "Salvar como PDF" gera o arquivo. */
export function BotaoImprimir() {
  return (
    <button
      type="button"
      onClick={() => window.print()}
      className="rounded-botao bg-accent px-4 py-2 text-sm font-semibold text-accent-txt"
    >
      Baixar PDF / imprimir
    </button>
  );
}
