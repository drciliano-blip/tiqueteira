'use client';

import Link from 'next/link';
import { useActionState } from 'react';

import { salvarSenhaNova, type EstadoRedefinir } from './acoes';

const CAMPO =
  'mt-1.5 w-full rounded-botao border border-line bg-raised px-3 py-2.5 text-sm focus:border-accent focus:outline-none';

export function FormularioRedefinir({ token }: { token: string }) {
  const [estado, enviar, enviando] = useActionState<EstadoRedefinir, FormData>(
    salvarSenhaNova.bind(null, token),
    {},
  );

  if (estado.ok) {
    return (
      <div className="mt-6 rounded-cartao border border-sucesso/40 bg-sucesso/10 px-4 py-4 text-sm">
        <p className="font-semibold text-sucesso">Senha criada</p>
        <p className="mt-1 text-muted">Por segurança, todos os aparelhos foram desconectados.</p>
        <Link href="/entrar" className="mt-3 inline-block text-accent">
          Entrar com a senha nova
        </Link>
      </div>
    );
  }

  return (
    <form action={enviar} className="mt-6 space-y-4">
      <div>
        <label htmlFor="nova" className="block text-sm font-medium">
          Senha nova
        </label>
        <input id="nova" name="nova" type="password" required minLength={10} autoComplete="new-password" className={CAMPO} />
        <p className="mt-1 text-xs text-faint">Pelo menos 10 caracteres.</p>
      </div>
      <div>
        <label htmlFor="confirmacao" className="block text-sm font-medium">
          Repita a senha nova
        </label>
        <input id="confirmacao" name="confirmacao" type="password" required minLength={10} autoComplete="new-password" className={CAMPO} />
      </div>
      {estado.erro && (
        <p role="alert" className="text-sm text-perigo">
          {estado.erro}
        </p>
      )}
      <button disabled={enviando} className="w-full rounded-botao bg-accent px-5 py-3 font-semibold text-accent-txt disabled:opacity-60">
        {enviando ? 'Salvando…' : 'Salvar senha'}
      </button>
    </form>
  );
}
