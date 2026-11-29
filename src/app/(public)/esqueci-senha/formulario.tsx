'use client';

import Link from 'next/link';
import { useActionState } from 'react';

import { pedirLinkDeSenha, type EstadoEsqueci } from './acoes';

export function FormularioEsqueci() {
  const [estado, enviar, enviando] = useActionState<EstadoEsqueci, FormData>(pedirLinkDeSenha, {});

  if (estado.enviado) {
    return (
      <div className="mt-6 rounded-cartao border border-sucesso/40 bg-sucesso/10 px-4 py-4 text-sm">
        <p className="font-semibold text-sucesso">Confira seu e-mail</p>
        <p className="mt-1 text-muted">
          Se houver uma conta com esse endereço, o link chega em instantes. Ele vale por 1 hora.
          Não chegou? Veja o spam.
        </p>
        <Link href="/entrar" className="mt-3 inline-block text-accent">
          Voltar para o login
        </Link>
      </div>
    );
  }

  return (
    <form action={enviar} className="mt-6 space-y-4">
      <div>
        <label htmlFor="email" className="block text-sm font-medium">
          E-mail
        </label>
        <input
          id="email"
          name="email"
          type="email"
          required
          autoComplete="email"
          className="mt-1.5 w-full rounded-botao border border-line bg-raised px-3 py-2.5 text-sm focus:border-accent focus:outline-none"
        />
      </div>
      {estado.erro && (
        <p role="alert" className="text-sm text-perigo">
          {estado.erro}
        </p>
      )}
      <button
        disabled={enviando}
        className="w-full rounded-botao bg-accent px-5 py-3 font-semibold text-accent-txt disabled:opacity-60"
      >
        {enviando ? 'Enviando…' : 'Enviar link'}
      </button>
    </form>
  );
}
