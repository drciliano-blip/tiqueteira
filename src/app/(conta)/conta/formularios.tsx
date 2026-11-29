'use client';

import { useActionState } from 'react';

import { salvarNome, trocarSenha, type EstadoConta } from './acoes';

const CAMPO =
  'mt-1.5 w-full rounded-botao border border-line bg-raised px-3 py-2.5 text-sm focus:border-accent focus:outline-none';

function Aviso({ estado, sucesso }: { estado: EstadoConta; sucesso: string }) {
  if (estado.erro)
    return (
      <p role="alert" className="text-sm text-perigo">
        {estado.erro}
      </p>
    );
  if (estado.ok)
    return (
      <p role="status" className="text-sm text-sucesso">
        {sucesso}
      </p>
    );
  return null;
}

export function FormularioNome({ nome }: { nome: string }) {
  const [estado, enviar, enviando] = useActionState(salvarNome, {});
  return (
    <form action={enviar} className="space-y-3">
      <label htmlFor="nome" className="sr-only">
        Nome
      </label>
      <input id="nome" name="nome" defaultValue={nome} required className={CAMPO} autoComplete="name" />
      <Aviso estado={estado} sucesso="Nome atualizado." />
      <button disabled={enviando} className="rounded-botao bg-accent px-4 py-2 text-sm font-semibold text-accent-txt disabled:opacity-60">
        {enviando ? 'Salvando…' : 'Salvar nome'}
      </button>
    </form>
  );
}

export function FormularioSenha() {
  const [estado, enviar, enviando] = useActionState(trocarSenha, {});
  return (
    <form action={enviar} className="space-y-3">
      <div>
        <label htmlFor="atual" className="block text-sm font-medium">
          Senha atual
        </label>
        <input id="atual" name="atual" type="password" required autoComplete="current-password" className={CAMPO} />
      </div>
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
      <Aviso estado={estado} sucesso="Senha trocada. Os outros aparelhos foram desconectados." />
      <button disabled={enviando} className="rounded-botao bg-accent px-4 py-2 text-sm font-semibold text-accent-txt disabled:opacity-60">
        {enviando ? 'Trocando…' : 'Trocar senha'}
      </button>
    </form>
  );
}
