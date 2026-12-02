/**
 * O documento da prestação de contas — ADR-028. Componente de servidor,
 * usado pelo painel do produtor e pela área da plataforma.
 *
 * Desenhado para papel: fundo branco, texto preto, tabelas que não quebram no
 * meio de uma linha. Na tela, é o mesmo documento que sai no PDF.
 */
import { formatarCnpj } from '@/domain/cpf';
import { formatarBRL } from '@/lib/money';
import {
  faixaDoPico,
  NAO_MEDIDO,
  percentual,
  ROTULO_CANAL,
  ROTULO_MEIO,
  ROTULO_REPASSE,
  ROTULO_TIPO_INGRESSO,
  type PrestacaoDeContas,
} from '@/lib/prestacao-contas';
import { ROTULO_SOLICITACAO } from '@/lib/solicitacoes';

const ROTULO_STATUS_EVENTO: Record<string, string> = {
  rascunho: 'Rascunho',
  publicado: 'À venda',
  esgotado: 'Esgotado',
  encerrado: 'Encerrado',
  cancelado: 'Cancelado',
  adiado: 'Adiado',
};

const ROTULO_STATUS_SOLICITACAO: Record<string, string> = {
  aberta: 'Aberta',
  devolvida: 'Devolvida',
  recusada: 'Recusada',
};

const ROTULO_ESTORNO: Record<string, string> = {
  processando: 'Em andamento',
  concluido: 'Concluído',
  concluido_com_falhas: 'Concluído com falhas',
};

/** Documento que sai para órgão público: data sempre com ano, no horário de Brasília. */
const BRASILIA = { timeZone: 'America/Sao_Paulo' } as const;
const dia = (d: Date) => d.toLocaleDateString('pt-BR', BRASILIA);
const dh = (d: Date | null) =>
  d
    ? `${dia(d)} ${d.toLocaleTimeString('pt-BR', { ...BRASILIA, hour: '2-digit', minute: '2-digit' }).replace(':', 'h')}`
    : '—';

function Secao({ titulo, children }: { titulo: string; children: React.ReactNode }) {
  return (
    <section className="mt-8 break-inside-avoid-page">
      <h2 className="border-b-2 border-neutral-800 pb-1 text-sm font-bold uppercase tracking-wide">{titulo}</h2>
      <div className="mt-3">{children}</div>
    </section>
  );
}

function Tabela({
  cab,
  linhas,
  direita = [],
  vazio = 'Nada registrado.',
}: {
  cab: string[];
  linhas: (string | number)[][];
  /** Índices das colunas numéricas, alinhadas à direita. */
  direita?: number[];
  vazio?: string;
}) {
  if (linhas.length === 0) return <p className="text-sm text-neutral-500">{vazio}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-neutral-400 text-left text-xs uppercase text-neutral-600">
            {cab.map((c, i) => (
              <th key={c} className={`py-1.5 pr-3 font-semibold ${direita.includes(i) ? 'whitespace-nowrap text-right' : ''}`}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {linhas.map((l, i) => (
            <tr key={i} className="break-inside-avoid border-b border-neutral-200">
              {l.map((v, j) => (
                <td key={j} className={`py-1.5 pr-3 align-top ${direita.includes(j) ? 'whitespace-nowrap text-right tabular-nums' : ''}`}>
                  {v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Numeros({ itens }: { itens: [string, string | number][] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
      {itens.map(([rotulo, valor]) => (
        <div key={rotulo} className="border-b border-neutral-200 pb-1.5">
          <dt className="text-xs text-neutral-600">{rotulo}</dt>
          <dd className="text-base font-semibold tabular-nums">{valor}</dd>
        </div>
      ))}
    </dl>
  );
}

export function DocumentoPrestacaoDeContas({
  p,
  codigo,
  emitidoPor,
}: {
  p: PrestacaoDeContas;
  codigo: string;
  emitidoPor: string;
}) {
  const e = p.evento;
  const f = p.financeiro;
  const pt = p.portaria;
  const local = [e.local.nome, e.local.endereco, [e.local.cidade, e.local.uf].filter(Boolean).join('/')]
    .filter(Boolean)
    .join(' · ');
  const totalVendidos = p.vendas.porTipo.reduce((s, t) => s + t.vendidos, 0);
  const meiaLike = p.meiaEntrada.porCategoria.filter((m) => m.tipo !== 'inteira' && m.tipo !== 'cortesia');
  const meiaTotal = meiaLike.reduce((s, m) => s + m.ingressos, 0);
  const meiaBps =
    p.meiaEntrada.totalIngressos === 0 ? 0 : Math.floor((meiaTotal * 10_000) / p.meiaEntrada.totalIngressos);

  return (
    <article className="documento mx-auto max-w-4xl bg-white p-6 text-neutral-900 sm:p-10 print:max-w-none print:p-0">
      {/* Na impressão some tudo que é tela (menus, botões), e o fundo fica branco. */}
      <style>{`@media print {
        body { background: #fff !important; }
        body * { visibility: hidden; }
        .documento, .documento * { visibility: visible; }
        .documento { position: absolute; left: 0; top: 0; width: 100%; }
        @page { size: A4; margin: 14mm; }
      }`}</style>

      <div className="flex flex-wrap items-start justify-between gap-4 border-b-4 border-neutral-900 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-neutral-600">Prestação de contas do evento</p>
          <h1 className="mt-1 text-2xl font-bold">{e.titulo}</h1>
          <p className="mt-1 text-sm">
            {dh(e.inicio)} a {dh(e.fim)}
          </p>
          <p className="text-sm">{local}</p>
        </div>
        <div className="text-right text-xs text-neutral-700">
          <p className="font-semibold">{p.produtor.razaoSocial ?? p.produtor.nome}</p>
          {p.produtor.cnpj && <p>CNPJ {formatarCnpj(p.produtor.cnpj)}</p>}
          <p className="mt-2">Emitido em {dh(p.emitidoEm)}</p>
          <p>por {emitidoPor}</p>
          <p className="mt-1 font-mono font-semibold">Código {codigo}</p>
        </div>
      </div>

      <Secao titulo="Identificação">
        <Numeros
          itens={[
            ['Situação', ROTULO_STATUS_EVENTO[e.status] ?? e.status],
            ['Capacidade do evento', e.capacidade],
            ['Capacidade máxima do local', e.local.capacidadeMaxima],
            ['Classificação etária', e.classificacaoEtaria ?? '—'],
            ['Primeira venda', dh(p.vendas.primeiraVenda)],
            ['Última venda', dh(p.vendas.ultimaVenda)],
          ]}
        />
        {e.canceladoEm && (
          <p className="mt-3 text-sm">
            <strong>Evento cancelado em {dh(e.canceladoEm)}.</strong> {e.canceladoMotivo}
          </p>
        )}
      </Secao>

      <Secao titulo="Portaria e check-ins">
        <Numeros
          itens={[
            ['Check-ins (entradas registradas)', pt.checkIns],
            ['Pessoas que entraram', pt.pessoasQueEntraram],
            ['Ingressos válidos', pt.ingressosAtivos],
            ['Não compareceram', pt.naoCompareceram],
            ['Comparecimento', percentual(pt.comparecimentoBps)],
            ['Reentradas', pt.reentradas],
            ['Saídas registradas', pt.saidas],
            ['Pico de lotação', pt.picoLotacao === null ? NAO_MEDIDO : pt.picoEm ? `${pt.picoLotacao} pessoas (${faixaDoPico(pt.picoEm)})` : '—'],
            ['Registrados sem internet', pt.registradosOffline],
            ['Primeira entrada', dh(pt.primeiraEntrada)],
            ['Última entrada', dh(pt.ultimaEntrada)],
          ]}
        />
        <h3 className="mt-5 text-xs font-semibold uppercase text-neutral-600">Por tipo de ingresso</h3>
        <Tabela
          cab={['Ingresso', 'Válidos', 'Entraram', 'Comparecimento']}
          direita={[1, 2, 3]}
          linhas={pt.porTipo.map((t) => [
            t.nome,
            t.ativos,
            t.entraram,
            t.ativos === 0 ? '—' : percentual(Math.floor((t.entraram * 10_000) / t.ativos)),
          ])}
        />
        <div className="mt-5 grid gap-6 sm:grid-cols-2">
          <div>
            <h3 className="text-xs font-semibold uppercase text-neutral-600">Por aparelho (portão)</h3>
            <Tabela
              cab={['Aparelho', 'Check-ins', 'Saídas']}
              direita={[1, 2]}
              linhas={pt.porAparelho.map((a) => [a.aparelho, a.checkIns, a.saidas])}
            />
          </div>
          <div>
            <h3 className="text-xs font-semibold uppercase text-neutral-600">Por operador</h3>
            <Tabela
              cab={['Operador', 'Check-ins']}
              direita={[1]}
              linhas={pt.porOperador.map((o) => [o.operador, o.checkIns])}
            />
          </div>
        </div>
      </Secao>

      <Secao titulo="Vendas por tipo de ingresso (borderô)">
        <Tabela
          cab={['Ingresso', 'Lote', 'Categoria', 'Preço', 'Vendidos', 'Cortesias e listas', 'Bruto', 'Válidos', 'Cancelados']}
          direita={[3, 4, 5, 6, 7, 8]}
          linhas={[
            ...p.vendas.porTipo.map((t) => [
              t.nome,
              t.lote ?? '—',
              ROTULO_TIPO_INGRESSO[t.tipo] ?? t.tipo,
              formatarBRL(t.precoCentavos),
              t.vendidos,
              t.cortesias,
              formatarBRL(t.brutoCentavos),
              t.ativos,
              t.cancelados,
            ]),
            ['Total', '', '', '', totalVendidos, p.vendas.porTipo.reduce((s, t) => s + t.cortesias, 0), formatarBRL(p.vendas.porTipo.reduce((s, t) => s + t.brutoCentavos, 0)), '', ''],
          ]}
        />
        <h3 className="mt-5 text-xs font-semibold uppercase text-neutral-600">Por canal e meio de pagamento (só vendas; cortesias e listas no borderô acima)</h3>
        <Tabela
          cab={['Canal', 'Meio', 'Pedidos', 'Ingressos', 'Valor']}
          direita={[2, 3, 4]}
          linhas={p.vendas.porCanal.map((c) => [
            ROTULO_CANAL[c.canal] ?? c.canal,
            ROTULO_MEIO[c.meio] ?? c.meio,
            c.pedidos,
            c.ingressos,
            formatarBRL(c.brutoCentavos),
          ])}
        />
        <p className="mt-2 text-xs text-neutral-600">
          O preço por tipo é o valor do ingresso; o valor por canal é o que o comprador pagou, com taxa de
          conveniência e descontos.
        </p>
      </Secao>

      <Secao titulo="Financeiro">
        <Numeros
          itens={[
            ['Pedidos pagos', f.pedidosPagos],
            ['Valor total pago pelos compradores', formatarBRL(f.brutoCentavos)],
            ['Vendas online', formatarBRL(f.brutoOnlineCentavos)],
            ['Vendas na bilheteria', formatarBRL(f.brutoBilheteriaCentavos)],
            ['Descontos (cupons)', formatarBRL(f.descontosCentavos)],
            ['Taxa de conveniência', formatarBRL(f.convenienciaCentavos)],
            ['Parcela da plataforma', formatarBRL(f.operadorCentavos)],
            ['Parcela do produtor', formatarBRL(f.produtorCentavos)],
            ['Devoluções concluídas', `${formatarBRL(f.devolucoes.valorCentavos)} (${f.devolucoes.quantidade})`],
            ['Devoluções em andamento', formatarBRL(f.devolucoes.emAndamentoCentavos)],
            ['Contestações de cartão (chargeback)', `${formatarBRL(f.chargebacks.valorCentavos)} (${f.chargebacks.quantidade} pedidos)`],
          ]}
        />
        <p className="mt-2 text-xs text-neutral-600">
          A parcela da plataforma soma taxa de conveniência e comissão. Vendas na bilheteria são recebidas
          diretamente pelo produtor. Tarifas da operadora de pagamento constam do extrato dela.
        </p>
        <h3 className="mt-5 text-xs font-semibold uppercase text-neutral-600">Repasses ao produtor</h3>
        <Tabela
          cab={['Parcela', 'Meio', 'Situação', 'Previsto', 'Efetivado', 'Liberado', 'Retido']}
          direita={[5, 6]}
          vazio="Nenhum repasse agendado."
          linhas={f.repasses.map((r) => [
            r.tranche === 'principal' ? 'Principal' : 'Reserva',
            ROTULO_MEIO[r.metodo] ?? r.metodo,
            ROTULO_REPASSE[r.status] ?? r.status,
            r.dataPrevista ? dia(r.dataPrevista) : '—',
            r.dataEfetiva ? dia(r.dataEfetiva) : '—',
            formatarBRL(r.liberadoCentavos),
            formatarBRL(r.retidoCentavos),
          ])}
        />
      </Secao>

      <Secao titulo="Meia-entrada e categorias">
        <Tabela
          cab={['Categoria', 'Ingressos válidos']}
          direita={[1]}
          linhas={p.meiaEntrada.porCategoria.map((m) => [ROTULO_TIPO_INGRESSO[m.tipo] ?? m.tipo, m.ingressos])}
        />
        <p className="mt-2 text-sm">
          Meia-entrada e gratuidades legais: <strong>{meiaTotal}</strong> de {p.meiaEntrada.totalIngressos} ingressos
          válidos ({percentual(meiaBps)}).
          {p.meiaEntrada.cotaBps !== null && <> Cota configurada no evento: {percentual(p.meiaEntrada.cotaBps)}.</>}
        </p>
      </Secao>

      <Secao titulo="Cortesias e listas de convidados">
        <p className="text-sm">
          Ingressos de cortesia válidos: <strong>{p.cortesias.ingressosCortesia}</strong>
        </p>
        <div className="mt-3">
          <Tabela
            cab={['Lista', 'Responsável', 'Cota', 'Nomes', 'Emitidos', 'Entraram']}
            direita={[2, 3, 4, 5]}
            vazio="Nenhuma lista de convidados."
            linhas={p.cortesias.listas.map((l) => [l.nome, l.responsavel ?? '—', l.cota ?? '—', l.nomes, l.emitidos, l.entraram])}
          />
        </div>
      </Secao>

      <Secao titulo="Ocorrências">
        <h3 className="text-xs font-semibold uppercase text-neutral-600">Estornos aos compradores</h3>
        <Tabela
          cab={['Data', 'Problema', 'Devolução', 'Situação', 'Pedidos', 'Valor', 'Relato']}
          direita={[4, 5]}
          vazio="Nenhum estorno do evento."
          linhas={p.ocorrencias.estornos.map((x) => [
            dh(x.em),
            ROTULO_SOLICITACAO[x.problema as keyof typeof ROTULO_SOLICITACAO] ?? x.problema,
            x.modalidade === 'integral' ? 'Integral' : `Abatimento de ${percentual(x.percentualBps ?? 0)}`,
            ROTULO_ESTORNO[x.status] ?? x.status,
            x.pedidos,
            formatarBRL(x.valorCentavos),
            x.justificativa,
          ])}
        />
        <h3 className="mt-5 text-xs font-semibold uppercase text-neutral-600">Solicitações de compradores</h3>
        <Tabela
          cab={['Tipo', 'Situação', 'Quantidade']}
          direita={[2]}
          vazio="Nenhuma solicitação."
          linhas={p.ocorrencias.solicitacoes.map((s) => [
            ROTULO_SOLICITACAO[s.tipo as keyof typeof ROTULO_SOLICITACAO] ?? s.tipo,
            ROTULO_STATUS_SOLICITACAO[s.status] ?? s.status,
            s.quantidade,
          ])}
        />
        <p className="mt-3 text-sm">Transferências de titularidade: {p.ocorrencias.transferencias}</p>
      </Secao>

      <footer className="mt-10 border-t border-neutral-300 pt-3 text-xs text-neutral-600">
        Documento gerado pela plataforma YourTicket a partir dos registros do sistema no momento da emissão.
        Contém apenas totais, sem dados pessoais de compradores. Para confirmar a autenticidade, informe à
        plataforma o código {codigo}.
      </footer>
    </article>
  );
}
