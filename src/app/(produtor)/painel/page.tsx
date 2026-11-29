import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import { serviceDb } from '@/db/client';
import { tenants } from '@/db/schema';
import { eventosDoTenant, resumoDoTenant } from '@/lib/painel-queries';
import { dataCurta } from '@/lib/datas';
import { formatarBRL } from '@/lib/money';
import { getAuth } from '@/lib/session-cookie';
import { sair } from '@/app/(public)/entrar/acoes';
import { eq } from 'drizzle-orm';

export const metadata: Metadata = {
  title: 'Painel',
  robots: { index: false, follow: false },
};

export const dynamic = 'force-dynamic';

const ROTULO_STATUS: Record<string, string> = {
  rascunho: 'Rascunho',
  publicado: 'À venda',
  esgotado: 'Esgotado',
  encerrado: 'Encerrado',
  cancelado: 'Cancelado',
  adiado: 'Adiado',
};

export default async function Painel() {
  const auth = await getAuth();
  if (!auth) redirect('/entrar');

  // Sem vínculo com produtor nenhum, não há painel a mostrar.
  const primeiro = auth.papeis[0];
  if (!primeiro) {
    return (
      <main className="mx-auto max-w-md px-4 py-24 text-center">
        <h1 className="font-titulo text-lg font-bold">Sua conta ainda não tem acesso</h1>
        <p className="prosa mx-auto mt-2 text-sm text-muted">
          Peça a quem administra a plataforma para vincular seu usuário a um produtor.
        </p>
        {auth.adminPlataforma && (
          <Link href="/admin" className="mt-4 inline-block text-sm text-accent">
            Ir para a administração da plataforma
          </Link>
        )}
        <form action={sair} className="mt-6">
          <button className="text-sm text-accent">Sair</button>
        </form>
      </main>
    );
  }

  const [tenant] = await serviceDb()
    .select({ id: tenants.id, nome: tenants.nome, slug: tenants.slug, kyc: tenants.kycStatus })
    .from(tenants)
    .where(eq(tenants.id, primeiro.tenantId))
    .limit(1);

  if (!tenant) redirect('/entrar');

  const [resumo, eventos] = await Promise.all([
    resumoDoTenant(tenant.id),
    eventosDoTenant(tenant.id),
  ]);

  return (
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h1 className="font-titulo text-xl font-bold">Visão geral</h1>
          <p className="text-sm text-muted">
            Olá, {auth.nome.split(' ')[0]} · <span className="text-faint">{primeiro.role}</span>
          </p>
        </div>

        {tenant.kyc !== 'aprovado' && (
          <p className="mt-4 rounded-botao border border-alerta/40 bg-alerta/10 px-4 py-3 text-sm text-alerta">
            {tenant.kyc === 'pendente'
              ? 'Falta cadastrar a conta onde o dinheiro cai. Você já pode montar eventos, mas só vende online depois disso. '
              : tenant.kyc === 'em_analise'
                ? 'Cadastro em análise na operadora. Você já pode montar eventos; o repasse é liberado depois da aprovação. '
                : 'A operadora não aprovou o cadastro de recebimento. '}
            <Link href="/painel/recebimento" className="font-semibold underline">
              Recebimento
            </Link>
          </p>
        )}

        {(tenant.kyc === 'pendente' || eventos.length === 0) && (
          <section className="mt-6 rounded-cartao border border-line bg-raised p-4">
            <h2 className="font-titulo font-bold">Primeiros passos</h2>
            <ol className="mt-3 space-y-2 text-sm">
              <Passo feito={tenant.kyc !== 'pendente'} href="/painel/recebimento">
                Cadastrar a conta de recebimento
              </Passo>
              <Passo feito={eventos.length > 0} href="/painel/espacos">
                Cadastrar o espaço do evento
              </Passo>
              <Passo feito={eventos.length > 0} href="/painel/eventos/novo">
                Criar e publicar o primeiro evento
              </Passo>
              <Passo feito={false} href="/painel/configuracoes">
                Conferir a marca: cor, logo e contato
              </Passo>
            </ol>
          </section>
        )}

        <dl className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Indicador
            rotulo="Ingressos vendidos"
            valor={String(resumo.ingressosVendidos)}
            detalhe={`${resumo.ingressosUsados} já entraram`}
          />
          <Indicador
            rotulo="Faturamento bruto"
            valor={formatarBRL(resumo.brutoCentavos)}
            detalhe={`${resumo.pedidosAguardando} pedidos aguardando pagamento`}
          />
          <Indicador
            rotulo="Líquido a receber"
            valor={formatarBRL(resumo.liquidoCentavos)}
            detalhe="já descontadas taxa e comissão"
          />
          <Indicador
            rotulo="Próximo repasse"
            // O valor da tranche só existe depois de calculado na data; antes
            // disso, mostrar "R$ 0,00" seria mentir. A estimativa está no
            // Financeiro.
            valor={resumo.proximoRepasse ? dataCurta(resumo.proximoRepasse.dataPrevista) : '—'}
            detalhe={
              resumo.proximoRepasse ? 'valores no Financeiro' : 'nenhum repasse agendado'
            }
          />
        </dl>

        <section className="mt-12">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="font-titulo text-lg font-bold">Eventos</h2>
            <Link
              href="/painel/eventos/novo"
              className="rounded-botao bg-accent px-3 py-1.5 text-xs font-semibold text-accent-txt"
            >
              Criar evento
            </Link>
          </div>

          {eventos.length === 0 ? (
            <div className="mt-4 rounded-cartao border border-line bg-raised px-5 py-12 text-center">
              <p className="font-titulo font-semibold">Nenhum evento por aqui ainda</p>
              <p className="mt-2 text-sm text-muted">
                Cadastre o espaço e crie o primeiro evento — leva poucos minutos.
              </p>
            </div>
          ) : (
            <div className="relative mt-4 overflow-x-auto rounded-cartao border border-line">
              {/*
                `relative` prende o texto de leitor de tela (sr-only, absoluto)
                a este contêiner. Sem ele, o texto escapava da rolagem lateral
                e deixava a página mais larga que o celular: o navegador
                reduzia o zoom e o toque no nome do evento caía no lugar errado.
              */}
              <table className="w-full min-w-[42rem] text-sm">
                <thead className="bg-raised text-left text-xs uppercase tracking-wide text-faint">
                  <tr>
                    <th className="px-4 py-3 font-semibold">Evento</th>
                    <th className="px-4 py-3 font-semibold">Data</th>
                    <th className="px-4 py-3 font-semibold">Situação</th>
                    <th className="px-4 py-3 text-right font-semibold">Vendidos</th>
                    <th className="px-4 py-3 text-right font-semibold">Bruto</th>
                    <th className="px-4 py-3 font-semibold"><span className="sr-only">Portaria</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {eventos.map((e) => {
                    const ocupacao = e.capacidade > 0 ? e.vendidos / e.capacidade : 0;
                    return (
                      <tr key={e.id} className="transition hover:bg-raised">
                        <td className="px-4 py-3">
                          <Link
                            href={`/painel/eventos/${e.id}`}
                            className="font-medium transition hover:text-accent"
                          >
                            {e.titulo}
                          </Link>
                          <p className="text-xs text-faint">
                            {e.venueNome} ·{' '}
                            <Link href={`/${tenant.slug}/e/${e.slug}`} className="hover:text-txt">
                              ver página
                            </Link>
                          </p>
                        </td>
                        <td className="tabular px-4 py-3 text-muted">
                          {dataCurta(e.dataInicio)}
                        </td>
                        <td className="px-4 py-3 text-muted">
                          {ROTULO_STATUS[e.status] ?? e.status}
                        </td>
                        <td className="tabular px-4 py-3 text-right">
                          {e.vendidos}
                          <span className="text-faint"> / {e.capacidade}</span>
                          <div
                            aria-hidden
                            className="mt-1 h-1 w-full overflow-hidden rounded-full bg-line"
                          >
                            <div
                              className="h-full bg-accent"
                              style={{ width: `${Math.min(100, ocupacao * 100)}%` }}
                            />
                          </div>
                        </td>
                        <td className="tabular px-4 py-3 text-right font-medium">
                          {formatarBRL(e.brutoCentavos)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <Link
                            href={`/portaria/${e.id}`}
                            className="whitespace-nowrap rounded-botao border border-line-forte px-3 py-1.5 text-xs font-medium transition hover:border-accent hover:text-accent"
                          >
                            Portaria
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
  );
}

function Indicador({
  rotulo,
  valor,
  detalhe,
}: {
  rotulo: string;
  valor: string;
  detalhe: string;
}) {
  return (
    <div className="rounded-cartao border border-line bg-raised px-4 py-4">
      <dt className="text-xs uppercase tracking-wide text-faint">{rotulo}</dt>
      <dd className="tabular mt-1.5 font-titulo text-xl font-bold">{valor}</dd>
      <dd className="mt-1 text-xs text-faint">{detalhe}</dd>
    </div>
  );
}

function Passo({ feito, href, children }: { feito: boolean; href: string; children: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3">
      <span
        aria-hidden
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs ${
          feito ? 'border-sucesso bg-sucesso/20 text-sucesso' : 'border-line-forte text-faint'
        }`}
      >
        {feito ? '✓' : ''}
      </span>
      {feito ? (
        <span className="text-muted line-through">{children}</span>
      ) : (
        <Link href={href} className="text-accent">
          {children}
        </Link>
      )}
    </li>
  );
}
