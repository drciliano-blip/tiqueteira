import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { Marca } from '@/components/marca';
import { getAuth } from '@/lib/session-cookie';
import { sairDeTudo } from './acoes';
import { FormularioNome, FormularioSenha } from './formularios';

export const metadata: Metadata = { title: 'Minha conta', robots: { index: false, follow: false } };
export const dynamic = 'force-dynamic';

/**
 * Minha conta — ADR-027. Serve a quem entra com senha: produtor, equipe,
 * portaria e administração da plataforma. O comprador não tem senha: entra
 * por link no e-mail.
 */
export default async function MinhaConta() {
  const auth = await getAuth();
  if (!auth) redirect('/entrar');

  const voltar = auth.adminPlataforma && auth.papeis.length === 0 ? '/admin' : '/painel';

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="border-b border-line">
        <div className="mx-auto flex h-16 max-w-3xl items-center gap-3 px-4">
          <Marca href={voltar} />
          <span className="text-sm text-faint">/</span>
          <span className="text-sm font-medium">Minha conta</span>
          <Link href={voltar} className="ml-auto text-sm text-muted transition hover:text-txt">
            Voltar ao painel
          </Link>
        </div>
      </header>

      <main className="mx-auto w-full max-w-lg flex-1 px-4 py-10">
        <h1 className="font-titulo text-xl font-bold">Minha conta</h1>
        <p className="mt-1 text-sm text-muted">{auth.email}</p>

        <section className="mt-8">
          <h2 className="font-titulo font-bold">Nome</h2>
          <div className="mt-3">
            <FormularioNome nome={auth.nome} />
          </div>
        </section>

        <section className="mt-10">
          <h2 className="font-titulo font-bold">Trocar senha</h2>
          <p className="mt-1 text-sm text-muted">
            Ao trocar, os outros aparelhos onde você estava conectado são desconectados.
          </p>
          <div className="mt-3">
            <FormularioSenha />
          </div>
        </section>

        <section className="mt-10 border-t border-line pt-6">
          <h2 className="font-titulo font-bold">Sair de todos os aparelhos</h2>
          <p className="mt-1 text-sm text-muted">
            Perdeu o celular ou entrou num computador que não é seu? Isto desconecta todos,
            inclusive este.
          </p>
          <form action={sairDeTudo} className="mt-3">
            <button className="rounded-botao border border-line-forte px-4 py-2.5 text-sm font-medium transition hover:border-perigo hover:text-perigo">
              Sair de todos os aparelhos
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}
