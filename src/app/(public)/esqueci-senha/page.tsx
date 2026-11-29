import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';

import { Cabecalho } from '@/components/cabecalho';
import { Rodape } from '@/components/rodape';
import { FormularioEsqueci } from './formulario';

export const metadata: Metadata = { title: 'Esqueci minha senha', robots: { index: false, follow: false } };

export default function EsqueciSenha() {
  return (
    <div className="flex min-h-dvh flex-col">
      <Suspense fallback={<div className="h-16 border-b border-line" />}>
        <Cabecalho comBusca={false} comCategorias={false} />
      </Suspense>
      <main className="mx-auto w-full max-w-sm flex-1 px-4 py-12">
        <h1 className="font-titulo text-xl font-bold">Esqueci minha senha</h1>
        <p className="prosa mt-2 text-sm text-muted">
          Informe o e-mail da sua conta de produtor, equipe ou administração. Enviamos um link
          para criar uma senha nova.
        </p>
        <FormularioEsqueci />
        <p className="mt-6 text-center text-sm text-muted">
          Comprou ingresso?{' '}
          <Link href="/meus-ingressos" className="text-accent">
            Seus ingressos não precisam de senha
          </Link>
          .
        </p>
      </main>
      <Rodape />
    </div>
  );
}
