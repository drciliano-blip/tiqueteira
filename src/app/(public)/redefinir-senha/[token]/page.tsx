import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';

import { Cabecalho } from '@/components/cabecalho';
import { Rodape } from '@/components/rodape';
import { linkValido } from '@/lib/senha';
import { FormularioRedefinir } from './formulario';

export const metadata: Metadata = { title: 'Criar senha nova', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

export default async function RedefinirSenha({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const valido = /^[A-Za-z0-9_-]{20,100}$/.test(token) && (await linkValido(token));

  return (
    <div className="flex min-h-dvh flex-col">
      <Suspense fallback={<div className="h-16 border-b border-line" />}>
        <Cabecalho comBusca={false} comCategorias={false} />
      </Suspense>
      <main className="mx-auto w-full max-w-sm flex-1 px-4 py-12">
        <h1 className="font-titulo text-xl font-bold">Criar senha nova</h1>
        {valido ? (
          <FormularioRedefinir token={token} />
        ) : (
          <div className="mt-4 text-sm text-muted">
            <p>Este link expirou ou já foi usado.</p>
            <Link href="/esqueci-senha" className="mt-3 inline-block text-accent">
              Pedir um link novo
            </Link>
          </div>
        )}
      </main>
      <Rodape />
    </div>
  );
}
