# Decisões de arquitetura (ADR)

Uma decisão por entrada. Formato curto: contexto, decisão, consequência.
Entrada nova vai no fim. Decisão revogada não é apagada — ganha um
"Substituída por ADR-XXX".

---

## ADR-001 — `reservations` ganha `tenant_id` e `liberada`

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** A seção 7 do plano descreve o índice
`reservations(expires_at) WHERE liberada = false`, mas a coluna `liberada` não
aparece na lista de colunas da tabela. A tabela também não tem `tenant_id`, o
que a deixaria fora da política de RLS — e `reservations` é justamente onde o
estoque de outro produtor poderia vazar por engano de join.

**Decisão.** `reservations` passa a ter:
- `tenant_id uuid not null` — entra na política de RLS como todas as demais;
- `liberada boolean not null default false` — marca a reserva já resolvida,
  seja por confirmação de pagamento, seja por expiração;
- `liberada_em timestamptz` e `liberada_motivo` (`paga` | `expirada` |
  `cancelada`) — para auditoria de estoque.

**Consequência.** O índice parcial do plano passa a ser válido. A confirmação
e a expiração de estoque ficam idempotentes (ver ADR-003).

---

## ADR-002 — Contadores de estoque protegidos por CHECK

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** O plano prevê
`CHECK (quantidade_vendida + quantidade_reservada <= quantidade_total)`.
Falta a guarda inferior: nada impede um dos contadores de ficar negativo se
uma devolução de estoque rodar duas vezes.

**Decisão.** Três CHECKs em `ticket_types`:
1. `quantidade_vendida >= 0`
2. `quantidade_reservada >= 0`
3. `quantidade_vendida + quantidade_reservada <= quantidade_total`

**Consequência.** Um bug de contabilidade de estoque falha alto, na hora, em
vez de vazar ingresso silenciosamente. O custo é que um caminho de código
errado gera erro de banco — o que é exatamente o desejado em estoque.

---

## ADR-003 — Confirmação e devolução de estoque partem da reserva, não do contador

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** O plano confirma o estoque com
`SET quantidade_reservada = quantidade_reservada - $2, quantidade_vendida = quantidade_vendida + $2`.
Se a reserva já expirou e o job de expiração devolveu o estoque, esse UPDATE
decrementa `quantidade_reservada` uma segunda vez — o contador vai a negativo
e o sistema passa a vender ingresso que não existe. É o caso de borda 1 do
plano (Pix pago depois da expiração), e o SQL como escrito não o cobre.

**Decisão.** Tanto a confirmação quanto a expiração começam por um UPDATE
condicional na linha de `reservations`:

```sql
UPDATE reservations
   SET liberada = true, liberada_em = now(), liberada_motivo = $2
 WHERE id = $1 AND liberada = false
RETURNING quantidade, ticket_type_id;
```

Só se essa instrução retornar linha é que o contador de `ticket_types` é
mexido. A linha de `reservations` é o token de uso único da operação de
estoque.

**Consequência.** Confirmação e expiração ficam idempotentes e mutuamente
exclusivas. Pix pago após a expiração não corrompe o estoque: a reserva já
está `liberada = true`, o pedido segue para reembolso automático (caso de
borda 1) e o contador não é tocado.

---

## ADR-004 — Cota de meia-entrada vive no evento

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** A Lei nº 12.933/2013 fixa cota de 40% do total de ingressos para
meia-entrada. O plano classifica o ingresso em `ticket_types.tipo`
(`inteira | meia | cortesia | pcd | idoso`), mas não há onde medir a cota
agregada por evento, nem como registrar que gratuidades legais (idoso, PCD)
não consomem essa cota.

**Decisão.** `events` ganha:
- `cota_meia_pct integer not null default 40` — configurável, porque a regra
  municipal pode ser mais generosa que a federal;
- `cota_meia_base` (`total_evento` | `por_tipo`) — como a cota é medida.

E `ticket_types` ganha:
- `consome_cota_meia boolean not null default false` — `true` para o tipo
  `meia`, `false` para `pcd` e `idoso`, que são gratuidade legal e ficam fora
  da cota.

A validação da cota é feita no cadastro do evento (soma das quantidades dos
tipos que consomem cota contra a capacidade), não na venda.

**Consequência.** A conformidade fica verificável por consulta, e o relatório
de bilheteria consegue provar a cota — que é o documento pedido em fiscalização.

---

## ADR-005 — Sessão própria com Argon2 e cookie assinado

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** O sistema tem quatro públicos com necessidades de sessão
diferentes: operador (admin), produtor (painel), portaria e comprador. A
portaria é o caso atípico e decisivo: precisa de sessão **restrita a um único
evento**, com expiração curta, que deixa de valer quando o evento termina.
Nem Supabase Auth nem Auth.js modelam escopo por recurso — nos dois casos
seria preciso construir essa camada por cima.

**Opções avaliadas.** Supabase Auth; Auth.js v5; sessão própria.

**Decisão.** Sessão própria:
- `users` e `sessions` no nosso banco;
- senha com Argon2id (`@node-rs/argon2`);
- cookie `httpOnly`, `secure`, `sameSite=lax`, com id de sessão opaco —
  o estado fica no banco, para que revogar sessão seja imediato;
- `sessions.scope_event_id` (nullable) implementa o escopo da portaria;
- magic link para o comprador, reaproveitando o e-mail transacional dos
  ingressos; a recuperação de senha usa a mesma peça.

**Razões.**
1. O RLS depende de `set_config('app.tenant_id', ...)` na conexão do Drizzle.
   Com sessão própria isso é direto; com Supabase Auth o JWT não chega ao
   Drizzle e conviveriam dois mecanismos de sessão.
2. O `audit_log` precisa de `user_id` com FK real. Em `auth.users`, schema que
   não é nosso, a FK fica frágil.
3. Sistema que move dinheiro não é lugar para dependência em beta
   (Auth.js v5 com Next 16).

**Consequência.** Recuperação de senha, rate limit de login e expiração de
sessão passam a ser responsabilidade nossa, com teste próprio. Em troca,
o escopo por evento da portaria e o isolamento por tenant saem de graça.

---

## ADR-006 — Percentuais em basis points, nunca em decimal

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** O plano nomeia as colunas de taxa como `taxa_conveniencia_pct`,
`comissao_pct`, `reserva_pix_pct`. "Pct" sugere `numeric(5,2)` ou, pior, um
`float` em JavaScript. A regra nº 4 do CLAUDE.md proíbe float em dinheiro —
mas a taxa é o **multiplicador** do dinheiro, e um multiplicador impreciso
estraga o valor exato tão bem quanto um valor impreciso.

**Decisão.** Todo percentual é armazenado em **basis points**, como `integer`:
`1000` = 10,00%; `4000` = 40,00%; `10000` = 100%. As colunas passam a se
chamar `*_bps` — `taxa_conveniencia_bps`, `comissao_bps`, `reserva_pix_bps`,
`reserva_cartao_bps`, `cota_meia_bps`, e os snapshots correspondentes em
`orders`. `coupons.valor` também: em cupom do tipo `pct` o valor é bps.

Todo cálculo vira aritmética inteira:
`conveniencia = Math.round(subtotal * bps / 10000)`, com o resíduo de
arredondamento indo para o operador (plano, seção 16).

CHECKs no banco garantem `between 0 and 10000`.

**Consequência.** Divergência de nome em relação à seção 7 do plano — este ADR
é a fonte da verdade. Em compensação, é impossível uma taxa entrar no sistema
como `0.1 + 0.2`. A interface converte para exibição, e só ali.

---

## ADR-007 — Dois papéis de banco e RLS forçada

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` não vale para o dono
da tabela. Como as migrations rodam com o papel dono (`postgres`), uma
aplicação que se conectasse com esse mesmo papel passaria pelo teste de
isolamento sem que política nenhuma estivesse sendo aplicada — o pior tipo de
teste verde.

**Decisão.**
1. `FORCE ROW LEVEL SECURITY` em todas as tabelas, para que nem o dono escape.
2. Dois papéis de login separados:
   - `tiqueteira_app` (`NOBYPASSRLS`) — tudo que atende requisição de usuário;
   - `tiqueteira_service` (`BYPASSRLS`) — só webhook da PSP, fila de jobs e
     autenticação, que chegam antes de existir um tenant.
3. O tenant entra por `set_config('app.tenant_id', $1, true)` dentro da
   transação. O terceiro argumento `true` é obrigatório: sem ele o valor
   sobrevive ao COMMIT e vaza para a próxima requisição que pegar a mesma
   conexão do pool.
4. `audit_log` é somente-leitura para `tiqueteira_app`. Trilha de auditoria que
   a aplicação pode reescrever não é trilha de auditoria.

**Consequência.** Três strings de conexão no ambiente em vez de uma
(`DATABASE_URL`, `DIRECT_URL`, `SERVICE_DATABASE_URL`). Em troca, o teste de
isolamento da Fase 0 prova alguma coisa, e um `serviceDb()` usado por engano
numa rota de usuário vira revisão de código, não vazamento silencioso.

---

## ADR-008 — Conexão ao Supabase pelo pooler, não pela conexão direta

**Data:** 2026-09-07
**Status:** aceita

**Contexto.** Projetos novos do Supabase expõem a conexão direta
(`db.<ref>.supabase.co:5432`) **apenas por IPv6**. O add-on de IPv4 é pago. A
maior parte das redes brasileiras, domésticas e corporativas, é IPv4 — então
migrations e seed falhariam com erro de resolução de nome, que é confuso de
diagnosticar porque parece problema de credencial.

**Decisão.** Nenhuma conexão usa o host direto:

| Variável | Host | Porta | Papel | Uso |
|---|---|---|---|---|
| `DIRECT_URL` | pooler | 5432 (session) | `postgres` | migrations, seed, rls |
| `DATABASE_URL` | pooler | 6543 (transaction) | `tiqueteira_app` | aplicação |
| `SERVICE_DATABASE_URL` | pooler | 6543 (transaction) | `tiqueteira_service` | jobs, webhooks |

O nome `DIRECT_URL` é mantido por convenção do Drizzle: significa "sem pooling
em modo transação", não "sem pooler".

O modo transação (6543) exige `prepare: false` no cliente `postgres.js` —
prepared statements não sobrevivem à troca de conexão do pooler. Isso já está
em `src/db/client.ts`.

**Verificado em 2026-09-07:** o Supavisor aceita papel customizado no formato
`<papel>.<project_ref>` como usuário. Os dois papéis conectam e o
`tiqueteira_app` é submetido ao RLS — comprovado pelo teste que lê
`pg_roles.rolbypassrls`.

**Consequência.** Funciona em rede IPv4 sem custo adicional. Em contrapartida,
toda conexão passa pelo Supavisor, então indisponibilidade dele é
indisponibilidade do sistema — item para o runbook.

---

## ADR-009 — Região do projeto Supabase (em aberto)

**Data:** 2026-09-07
**Status:** pendente

**Contexto.** O projeto `yccaeuqepknwnqnvyslx` foi criado em **us-east-1**
(Norte da Virgínia). O público comprador está no Brasil. Cada ida e volta ao
banco custa ~120 ms a mais do que custaria em `sa-east-1` (São Paulo), e o
checkout faz várias em sequência.

**Opções.** Manter; ou recriar o projeto em `sa-east-1` — indolor enquanto não
há dado de produção, já que as migrations e o `rls.sql` reproduzem tudo.

**Decisão (2026-09-07).** Manter `us-east-1` para **desenvolvimento** e criar o
projeto de **produção** já em `sa-east-1`, no momento em que ele for criado —
antes do evento piloto.

**Razão.** A tentativa de migrar agora produziu dois projetos e nenhuma
melhora: a região é escolhida na criação, e o projeto novo saiu na mesma
região por engano. O ganho é de ~120 ms por ida e volta, real mas não
bloqueante em desenvolvimento; o custo de manter dois projetos em paralelo é
confusão sobre qual está em uso — que é o tipo de erro que faz alguém rodar
migration no banco errado.

Produção nasce em São Paulo, com plano pago e sem dado a migrar. O risco
some junto com a pressa.

**Consequência.** `docs/pendencias.md` deixa de listar a mudança de região
como tarefa imediata e passa a listá-la como requisito da criação do ambiente
de produção.


---

## ADR-010 — Operador da plataforma

**Data:** 2026-09-08
**Status:** substituída pela ADR-020 em 2026-11-13

**Contexto.** A decisão nº 1 da seção 1 do plano — qual CNPJ do grupo opera a
plataforma — bloqueava a conta na PSP, o contrato com produtor e a nota fiscal.

**Decisão.** O operador é **CR ADMINISTRACAO E PARTICIPACOES LTDA**,
CNPJ **47.301.164/0001-12**. Dígitos verificadores conferidos.

É este CNPJ que:
- abre o cadastro de recebedor "operador" na PSP;
- assina o contrato plataforma–produtor;
- emite NFS-e sobre a comissão e a taxa de conveniência — **nunca** sobre o
  valor do ingresso;
- figura como controlador ou operador dos dados nos termos de LGPD.

**Consequências a resolver antes do go-live.**

1. **Inscrição municipal e habilitação para NFS-e.** Empresa de administração
   e participações frequentemente não tem inscrição municipal, porque holding
   pura não presta serviço. Sem ela, não há como emitir nota da conveniência —
   e obter leva de dias a semanas. É o item mais urgente de verificar.
2. **CNAE de serviço.** Ver a seção correspondente em `docs/pendencias.md`.
   Sem CNAE compatível, a PSP classifica como risco alto ou recusa.
3. **Regime tributário.** Holding costuma estar no Lucro Presumido. Para
   serviço, a base presumida é de 32%, não os 8% do comércio — muda a conta e
   precisa de confirmação do contador.
4. **Nome visível ao consumidor.** "CR ADMINISTRACAO E PARTICIPACOES" não diz
   nada a quem comprou um ingresso. Nome desconhecido na fatura e na nota é
   uma das causas mais comuns de contestação de cartão. Mitigação: descritor
   de fatura curto e reconhecível (já configurado como `INGRESSOS`), nome
   fantasia registrado, e identificação clara do operador no checkout e nos
   termos.

---

## ADR-011 — Controle de saída e reentrada na portaria

**Data:** 2026-09-09
**Status:** aceita

**Contexto.** Até aqui o ingresso ia de `valido` para `usado` e parava ali. O
contador da portaria dizia **quem já entrou**, e esse número só cresce. Ele
não responde às duas perguntas que aparecem na operação real: quantas pessoas
estão na casa agora — que é o que o bombeiro pergunta — e o que fazer com
quem sai para o carro e quer voltar, que em casa noturna é a regra, não a
exceção.

**Decisão.** A porta passa a registrar os dois sentidos, com duas chaves de
configuração **por evento**:

- `controla_saida` — desligado por padrão. Desligado, o evento se comporta
  exatamente como antes.
- `permite_reentrada` — ligado por padrão. Só tem efeito com o controle de
  saída ligado.

Três peças sustentam isso:

1. **`src/domain/portaria.ts`** — função pura que decide entrada, saída ou
   recusa. A recusa carrega motivo e uma frase pronta com a hora do fato.
2. **Colunas em `tickets`** (`dentro`, `entradas_count`, `ultima_entrada_em`,
   `ultima_saida_em`) — o estado atual, para o `UPDATE` condicional atômico.
3. **Tabela `ticket_movimentos`** — o livro da porta, com a chave natural
   (ingresso, tipo, hora).

**Razão de o estado ser coluna e não contagem sobre o livro.** A porta precisa
decidir com um `UPDATE` condicional: ler para depois decidir abre a janela por
onde dois portões deixam o mesmo QR passar duas vezes. Contar movimentos a
cada leitura seria ler antes de decidir, com outro nome.

**Razão de o livro existir mesmo assim.** O estado diz onde a pessoa está; o
livro diz o caminho que ela fez. É dele que sai a resposta para "a que horas
ela saiu", a curva de público da noite, e — principalmente — a convergência da
sincronização offline: o servidor recalcula o estado a partir do livro
inteiro, então filas que sobem fora de ordem, ou duas vezes, chegam ao mesmo
resultado.

**A regra que não pode cair: quem está dentro não entra de novo.** Sem ela, o
controle de saída viraria exatamente a brecha que o controle de entrada existe
para fechar — bastaria alternar leituras para o mesmo ingresso servir a duas
pessoas a noite inteira. Está no domínio, no `UPDATE` (`dentro = false` é
condição da reentrada) e no teste de concorrência.

**Sair é sempre permitido a quem está dentro**, inclusive com ingresso
cancelado depois da entrada. Reembolso ou chargeback às 23h não podem prender
ninguém lá dentro, e um contador que nunca zera é pior que um contador com uma
saída a mais. Por isso o CHECK de `dentro` se apoia em `entradas_count > 0`, e
não no status.

**Consequência para a portaria offline.** O manifesto passou a levar a
política e o estado de cada ingresso, e o aparelho decide com a **mesma
função pura** do servidor. Duplicar a regra no cliente seria garantir que um
dia as duas divergissem — e a divergência apareceria na porta, à uma da manhã.
O sentido escolhido (entrada ou saída) fica gravado no aparelho: um celular
escalado para a saída não pode voltar sozinho para "entrada" depois de
recarregar a página.

**Limite que continua o mesmo.** Offline, dois portões sem comunicação entre
si deixam o mesmo QR passar duas vezes. Nada resolve isso do lado do aparelho.
A sincronização registra que aconteceu; só portão único ou rede entre
aparelhos evita o furo.

---

## ADR-012 — Lista de convidados e o pedido de cortesia

**Data:** 2026-09-09
**Status:** aceita

**Contexto.** As tabelas `guest_lists` e `guest_list_entries` existiam no
esquema desde a Fase 0 e nunca tiveram tela. Sem tela, a lista VIP continua no
papel ou no WhatsApp — e é exatamente aí que o controle de portaria falha:
ninguém confere cota, ninguém sabe quem já entrou, e o mesmo nome passa em
dois portões.

**Decisão.** A cortesia é emitida **na porta**, numa transação só: reserva o
nome, consome o estoque, cria o pedido, emite o ingresso e registra a entrada.
O ingresso nasce `usado` e dentro da casa.

**Por que nasce usado.** A pessoa está atravessando a porta agora. Emitir um
ingresso válido e pedir ao segurança que escaneie o QR em seguida seria
trabalho inventado, com fila atrás.

**Cortesia é pedido de valor zero, canal `lista`, método `cortesia`.** Poderia
ser um ingresso sem pedido, e a tentação era essa. Mas ingresso sem pedido
some de todo relatório: o produtor nunca saberia quantas cortesias deu, que é
justamente a conta que ele quer fazer — cada cortesia é um ingresso que deixou
de ser vendido.

**Cortesia consome estoque.** A condição está no `WHERE` do `UPDATE` do lote.
É o que impede a lista de furar a capacidade do espaço, que é limite de
bombeiro, não de bilheteria. Quando o lote esgota, a porta recusa a cortesia e
**devolve o nome à lista** — ele não entrou, e vai ser preciso de novo.

**Consequência: `orders_comprador_ck` foi relaxado.** O CHECK exigia nome,
e-mail e CPF de todo pedido fora de `draft`. Ele foi escrito supondo que todo
pedido vem de um checkout — suposição falsa para os canais `lista` e `pdv`,
que o próprio esquema já declarava. Convidado de lista não tem e-mail para
dar, e exigir um produziria endereço inventado no banco, que é pior que campo
vazio. O CHECK passou a exigir a identificação completa **apenas no canal
`online`**; o nome continua obrigatório em todos os casos, porque sem ele não
há a quem entregar o ingresso. Os invariantes de dinheiro — o split fecha com
o total, o total é subtotal mais conveniência menos desconto — não foram
tocados.

**Convidado de `desconto` não é admitido pela porta.** Preço menor ainda é
venda: emitir cortesia para quem deveria pagar seria furar a bilheteria pelo
caminho mais silencioso possível. A porta mostra o nome, diz que é desconto e
manda para a bilheteria.

**A lista precisa de rede.** Diferente da leitura de QR, admitir alguém emite
um ingresso novo, e emitir exige o segredo do servidor — que o aparelho não
tem de propósito, para que um celular perdido não vire máquina de fabricar
cortesia. A tela diz isso quando está sem rede, em vez de falhar em silêncio.

---

## ADR-013 — O cadeado do lote e o tempo da fila

**Data:** 2026-09-09
**Status:** aceita

**Contexto.** A pergunta era direta: o sistema aguenta um festival de 5 a 10
mil pessoas, e três eventos abrindo venda no mesmo horário? Não dava para
responder com opinião, então virou `src/db/bench.ts` — que mede os dois
caminhos que **não são cacheáveis por natureza**: quem compra e quem passa
pela porta.

**O que a medição mostrou.** Com 500 compras simultâneas disputando o mesmo
lote, a taxa era de **5 reservas por segundo**, com p50 de 82 segundos. Não
era falta de conexão nem falta de CPU: nenhuma requisição falhou, e o estoque
fechou exato (200 vendidos para 200 disponíveis). Era **espera**.

A causa: o `UPDATE` que decrementa o lote tranca aquela linha, e o Postgres só
solta a tranca no `COMMIT`. Entre um e outro havia mais duas idas ao banco — o
`INSERT` da reserva e o próprio `COMMIT`. **Toda a fila espera por essas idas**,
porque todo mundo quer a mesma linha. A linha do lote é um ponto de
serialização global, e o que a serializa não é trabalho de banco: é latência
de rede multiplicada pelo tamanho da fila.

**Decisão 1 — o mínimo de idas ao banco com a tranca na mão.**

- A reserva virou **um comando só**: o `INSERT` em `reservations` mora dentro
  de um CTE junto do `UPDATE` do lote. Duas idas seguradas viraram uma.
- O check-in virou **um comando só**: `UPDATE` do ingresso, `INSERT` no livro
  da porta e o nome do lote saem juntos. Quatro idas por pessoa viraram duas.
- A sincronização offline virou **dois comandos para o lote inteiro**, em vez
  de três por movimento.

**Medido, na mesma máquina e no mesmo banco:**

| Caminho | Antes | Depois |
|---|---|---|
| 500 compras no mesmo lote | 5/s, p50 82 s | 11/s, p50 31 s |
| Check-in, uma leitura | p50 982 ms | p50 742 ms |
| 200 leituras simultâneas | 16/s, p95 12,0 s | 22/s, p95 8,7 s |
| Subir 300 passagens offline | ~3 idas × 300 | 2,4 s no total |

**Decisão 2 — a porta não depende do banco.** A validação offline foi medida
em **5 µs por leitura** contra um manifesto de 5.000 ingressos, sem tocar no
banco. É três ordens de grandeza mais rápida que a leitura online, e é a razão
de a portaria de um festival ser um problema resolvido enquanto a abertura de
vendas não é. **Recomendação operacional: em evento grande, a portaria opera
com o manifesto baixado, não online.**

**O que continua sendo o teto, e não se resolve com código.** Depois da
correção, o que sobra na fila de compra é latência de rede vezes o número de
pessoas esperando pela mesma linha. Dois caminhos, nesta ordem:

1. **Banco no mesmo continente.** O banco de desenvolvimento está em
   `us-east-1`, a uns 120 ms daqui. Produção nasce em `sa-east-1` (ADR-009),
   com ida e volta de 10 a 20 ms. Como o tempo de tranca é dominado por essa
   volta, a expectativa é de **5 a 10 vezes** mais vazão no mesmo código —
   algo entre 60 e 100 reservas por segundo por lote. **Precisa ser medido lá,
   não estimado.**
2. **Fila virtual** (Fase 4, já no plano). Acima disso, o caminho não é fazer
   a fila andar mais rápido: é não deixar todo mundo entrar na fila ao mesmo
   tempo.

**O que NÃO mudou, de propósito.** A correção do estoque continua sendo a
mesma: `UPDATE` condicional, sem leitura prévia. O teste de 50 compras
simultâneas para 10 ingressos continua verde, e a medição de 500 para 200
vendeu exatamente 200. Ganhar vazão à custa de vender ingresso a mais seria
troca ruim em qualquer velocidade.

---

## ADR-014 — Fila virtual

**Data:** 2026-09-09
**Status:** aceita

**Contexto.** A medição de ADR-013 mostrou o teto da abertura de vendas: cerca
de 11 reservas por segundo por lote. Para casa noturna isso é folgado. Para o
público novo — festivais de 5 a 10 mil pessoas — não é, e o motivo não é o
número: é **quem entra na fila**.

Numa abertura de festival não são 5 mil pessoas comprando 5 mil ingressos, são
20 mil tentando. As 15 mil que não vão conseguir **também disputam a mesma
linha travada do lote**, porque a tentativa que falha por falta de estoque
ainda precisa examinar aquela linha. Todo mundo espera por todo mundo, e quem
estava em primeiro lugar também estoura o tempo limite.

**Decisão.** Fila virtual, desligada por padrão e ligada por evento. Um número
fixo de pessoas compra por vez; as demais esperam **sabendo onde estão**.

O sistema não fica mais rápido. Fica **previsível** — e previsível é o que
impede a pessoa de recarregar a página dez vezes, que é o que transforma
lentidão em queda.

**A consulta precisa ser barata, e essa é a decisão técnica central.** Vinte
mil pessoas perguntando "já é minha vez?" a cada poucos segundos é carga de
sobra para derrubar exatamente o sistema que a fila protege. Então:

- cada pessoa recebe um **número de chegada**, imutável;
- o evento guarda uma **marca d'água**: todo número menor ou igual já foi
  chamado;
- a posição é a subtração de dois inteiros lidos da linha do evento. Nada
  percorre a fila.

Contar linhas a cada pergunta faria a fila virar o gargalo que ela existe para
evitar.

**O avanço é oportunista, não agendado.** Acontece dentro da própria consulta,
no máximo uma vez a cada poucos segundos por evento — a condição de tempo mora
no `WHERE`, então duas requisições simultâneas não avançam a fila duas vezes,
sem lock explícito. Sem cron, sem job, sem mais uma peça para dar errado às
duas da manhã.

**Entrar na fila é um comando só** (ADR-013): o contador do evento sobe e a
linha da fila nasce junto. É a operação mais disputada de uma abertura — 20 mil
pessoas passam por ela em poucos minutos, todas na mesma linha do evento.

**A vaga de quem some volta.** Cada pessoa chamada tem uma janela; quem não
conclui perde a vez e volta para o fim. É duro, e a alternativa é pior: a vaga
ficaria presa a quem fechou a aba, e a fila pararia de andar para todo mundo.

**A vez morre no uso.** Ao criar o pedido, a senha é queimada. Sem isso, quem
foi chamado uma vez compraria a noite inteira sem voltar para a fila — que é
precisamente o cambista com script que a fila existe para atrapalhar. E a vez
não é transferível: se fosse, viraria mercadoria.

**A estimativa vem do ritmo observado, não do teórico.** O teórico erra sempre
para pior — supõe que todo admitido usa a janela inteira, quando a maioria
compra em dois minutos. Uma fila que promete quarenta minutos e anda em cinco
perde a pessoa antes de andar. Enquanto não há ritmo medido, a tela diz
"calculando" em vez de inventar um número que a pessoa usaria para decidir se
fica.

**Consequência.** O `criarPedido` ganhou um porteiro: fila ligada sem vez
válida vira redirecionamento para a sala de espera, não mensagem de erro.
Evento com a fila desligada não paga nada por isso — uma leitura da linha do
evento, que já estava sendo lida.

---

## ADR-015 — A página do evento sai da borda

**Data:** 2026-09-09
**Status:** aceita

**Contexto.** O teste de carga anterior mediu teto de 500 acessos simultâneos
na página do evento. Para casa noturna sobra. Para uma abertura de festival em
que 20 mil pessoas abrem a página no mesmo minuto, não.

A causa estava escrita em `docs/pendencias.md` desde a medição de 08/09: o
cabeçalho lia o cookie de sessão para decidir entre "Entrar" e "Painel do
produtor", e **ler cookie torna a rota inteira dinâmica**. O Next passa a
ignorar `revalidate` em silêncio, e a página ia ao banco em toda visita.

**Decisão.** O estado de login saiu do servidor e foi para o navegador. O
cabeçalho virou HTML igual para todo mundo; um componente cliente pergunta a
`/api/sessao` se há painel e troca o botão depois.

**Segunda parte, e a que faltava no diagnóstico original:** numa rota com
parâmetros, `revalidate` sozinho **não faz nada**. Sem `generateStaticParams`,
o Next renderiza sob demanda a cada visita, e a configuração parece proteger
sem proteger — exatamente o defeito que a versão anterior tinha. A lista volta
vazia de propósito: não há o que pré-gerar no build, porque os eventos nascem
depois do deploy, e build que consulta banco é build que quebra quando o banco
pisca. O que importa é a rota entrar no regime de cache.

**Verificado, não suposto.** Antes: `Cache-Control: no-cache,
must-revalidate`. Depois: `x-nextjs-cache: MISS` na primeira visita, `HIT` nas
seguintes, com `s-maxage=15, stale-while-revalidate`. Com 500 acessos
simultâneos numa única máquina local: 500/500, p95 de 599 ms, zero falhas.

Na Vercel o ganho é maior que isso, e de outra natureza: a página cacheada é
servida pela borda e **não chega ao servidor**. A capacidade de quem só está
olhando deixa de depender do nosso banco.

**O preço.** O botão de conta aparece uma fração de segundo depois do resto da
página, como acontece na Sympla. O espaço dele é reservado antes, para que a
chegada não empurre o layout — botão que se mexe faz a pessoa clicar no lugar
errado. É troca de estética por capacidade, e numa abertura de festival não há
dúvida sobre qual das duas importa.

**O que continua fora do cache, de propósito.** Checkout, painel, portaria e
área do comprador são pessoais por natureza. E o contador de estoque na tela
pode envelhecer até 15 segundos: quem decide se ainda há ingresso é o `UPDATE`
atômico da reserva, que nunca lê cache. O pior caso é ver "disponível" e
receber "esgotou agora".

---

## ADR-016 — Bilheteria e relatórios: o que dá para entregar sem PSP

**Data:** 2026-09-10
**Status:** aceita

**Contexto.** A negociação com a PSP continua aberta, e sem ela não existe
venda online. A pergunta virou: o que ainda dá para construir que **não**
dependa dessa decisão?

**Decisão 1 — bilheteria física é canal completo hoje.** O canal `pdv` já
existia no esquema. A venda de balcão não depende de PSP porque **o dinheiro
não passa pela plataforma**: quem cobra é a maquininha do produtor, ou a mão
dele. O sistema registra a venda, consome estoque e emite o ingresso, para o
número da porta fechar com o do painel.

Num festival esse canal responde por uma fatia grande — muita gente decide na
porta. E é o único caminho de venda que funciona de ponta a ponta enquanto a
PSP não fecha, o que torna possível operar um evento real antes da Fase 2.

Consequências:

- **O valor inteiro vai para o produtor.** A plataforma não tocou nesse
  dinheiro e não tem o que reter dele; comissão de bilheteria, se houver, é
  cobrança à parte, fora do split.
- **Cortesia sai por zero e continua ocupando lugar.** A capacidade do espaço
  não distingue quem pagou.
- **`orders.vendido_por`** é coluna nova. Fechamento de caixa sem responsável
  não fecha nada.
- **O estoque vem primeiro**, com a condição no `WHERE`: se não couber a
  quantidade inteira, nada acontece. Vender três quando só há dois deixaria a
  bilheteria explicando na porta o que o sistema deveria ter impedido no
  balcão.

**Decisão 2 — os relatórios saem do livro da porta.** A tabela
`ticket_movimentos` (ADR-011) já guardava o dado; faltava a leitura. Três
perguntas que o produtor fazia e ninguém respondia:

1. **A que horas a casa encheu** — decide escala de bar e de segurança do
   próximo evento, e hoje é estimada de cabeça.
2. **Quanto vendi por dia** — mostra se a divulgação funcionou e quando parar
   de gastar com ela.
3. **Quantos compraram e não foram** — vender mil ingressos para setecentas
   pessoas aparecerem é outro evento, e essa conta ninguém fazia.

**As contas acontecem no banco, não em JavaScript.** A soma corrida de quem
está dentro sai de um `sum() over (order by faixa)`; trazer dez mil linhas
para somar no servidor é o tipo de coisa que funciona no teste e cai no evento
grande.

**Sem biblioteca de gráfico.** Uma `div` com largura percentual desenha o
mesmo que centenas de kilobytes de JavaScript desenhariam — e esta tela é
aberta às quatro da manhã, no celular, na rede da casa.

**A taxa de presença arredonda para baixo.** 999 de 1000 arredondado para cima
viraria 100% e esconderia a ausência, que é justamente o que o relatório
existe para mostrar.

---

## ADR-017 — Caminho A: infraestrutura white-label, não marketplace

**Data:** 2026-09-14
**Status:** aceita

**Contexto.** Havia duas estratégias possíveis para a plataforma, e elas puxam
o produto para lados opostos:

- **Marketplace de descoberta** — a plataforma tem público próprio, e o
  produtor vende para essa audiência. É o modelo da Sympla e da Ticket360.
  Exige investimento contínuo em SEO, em tráfego pago e em uma vitrine
  agregadora; a competição é por audiência, contra quem já tem dez anos de
  vantagem e um domínio consolidado.
- **Infraestrutura white-label** — a plataforma é o sistema por trás de casas
  e espaços que **já têm público próprio**. A competição não é por audiência;
  é por qualidade de ferramenta e por relação.

**Decisão.** Caminho A: infraestrutura white-label.

O argumento de venda tem três partes, e todas as três têm consequência técnica:

1. **O produtor mantém a própria marca.** O ingresso, a página e o e-mail
   parecem dele, não nossos.
2. **O produtor é dono dos próprios dados.** A base de compradores é dele, e
   ele leva embora quando quiser.
3. **Atendimento próximo.** Não competimos em escala de suporte; competimos em
   proximidade.

**Por que esta é a leitura honesta da nossa posição.** Não temos audiência e
não vamos ter tão cedo. Construir vitrine agregadora e SEO seria gastar o
único recurso escasso — tempo — disputando exatamente o terreno onde a
vantagem do incumbente é maior. Já a ferramenta é terreno onde a vantagem
deles é pequena: o produto da Sympla é o mesmo para um festival de dez mil
pessoas e para um sarau de cinquenta.

**O que isto promove no roadmap** (da Fase 4 para a Fase 3):

| O quê | Por que sobe |
|---|---|
| **Domínio customizado por CNAME** | Sem ele, "marca própria" é conversa: a URL continua dizendo o nosso nome. É o item que sustenta o argumento nº 1, e hoje só existe no esquema (`tenants.dominio_customizado`), sem roteamento |
| **Acento visual por tenant** | Benchmark, seção 4.2. **Já está implementado** — `tenants.cor_acento` injetado por `TemaTenant`. Sobe para a Fase 3 apenas como requisito explícito, não como trabalho |
| **Exportação da base em CSV e público recorrente** | É o argumento nº 2 transformado em botão. Na Sympla a base pertence à plataforma; aqui ela pertence ao produtor, e isso precisa ser demonstrável, não prometido |
| **Onboarding self-service** | Cadastro, KYC pela API da PSP e primeiro evento publicado sem intervenção humana. Sem isso, cada cliente novo é trabalho nosso — e o modelo não escala para dezenas de casas |
| **Autoatendimento do comprador** | Reembolso, ingresso não recebido e troca de titularidade respondem por quase todo o suporte. Num modelo de proximidade, o suporte que não escala é o que mata a margem |

**O que sai do escopo:**

- **Mapa de assentos complexo.** Casa noturna e festival vendem por setor, não
  por poltrona. Entra se e quando aparecer um cliente de teatro.
- **App nativo.** A portaria já funciona offline como PWA — que foi medido:
  validação local em 5 µs contra manifesto de 5 mil ingressos (ADR-013). App
  nativo acrescentaria loja, revisão e duas bases de código para resolver um
  problema que já está resolvido.
- **SEO e descoberta de marketplace.** É a disputa que decidimos não comprar.
- **Vitrine agregadora de todos os produtores.** A vitrine **por produtor**
  (`/[tenantSlug]`) continua e é essencial. O que sai é a página que junta
  todos, que só faz sentido para quem tem audiência própria.

**Consequência que vale registrar.** A página inicial e as consultas de
marketplace (`src/lib/marketplace-queries.ts`) foram construídas para o modelo
que estamos abandonando. Elas não atrapalham, mas deixam de receber
investimento — e a home passa a ser, na prática, uma página institucional de
venda da ferramenta, não uma vitrine de eventos.

**O que NÃO muda.** Nada da fundação: multi-tenant com RLS, dinheiro em
centavos, split na PSP, máquina de estado, idempotência. O Caminho A muda a
ordem do que se constrói em cima, não o que está embaixo.

---

## ADR-018 — Domínio próprio do produtor

**Data:** 2026-09-14
**Status:** aceita

**Contexto.** O Caminho A (ADR-017) vende três coisas, e a primeira é *"o
produtor mantém a própria marca"*. Sem domínio próprio isso não existe: a URL
continua dizendo o nosso nome, e o argumento vira conversa de reunião. As
colunas `tenants.dominio_customizado` e `dominio_verificado` existiam desde a
Fase 0, sem nada que as usasse.

### Decisão 1 — o arquivo se chama `proxy.ts`

No Next 16 a convenção `middleware.ts` foi **depreciada e renomeada para
`proxy.ts`**. Mesma função, nome novo. Está aqui porque é o tipo de coisa que
faz alguém procurar no lugar errado por meia hora.

### Decisão 2 — o proxy não consulta o banco

Ele lê o `Host`, decide se é nosso, e reescreve. Nada além disso.

Duas razões. A documentação do Next avisa que o proxy pode ser distribuído
para a CDN e que não se deve depender de módulos compartilhados. E uma ida ao
banco por requisição desfaria exatamente o trabalho de tornar a página do
evento cacheável na borda (ADR-015) — seria trocar o gargalo de lugar.

Quem resolve o tenant é a página, com o cache que ela já tem.

### Decisão 3 — ponto no parâmetro significa hostname

O proxy reescreve `/e/festa` para `/ingressos.acasa.com.br/e/festa`, e a rota
`[tenantSlug]` atende os dois casos. Funciona porque **slug de produtor nunca
tem ponto**: o `slugify` do cadastro remove tudo que não é letra, número ou
hífen. Um parâmetro com ponto é, sem ambiguidade, um hostname.

A alternativa seria duplicar as rotas da vitrine numa árvore paralela. Esta
decisão troca um pouco de esperteza por não ter duas cópias das mesmas telas
divergindo com o tempo.

### Decisão 4 — só domínio **verificado** resolve

`resolverTenantPorDominio` exige `dominio_verificado = true`. Sem isso,
qualquer pessoa apontaria um CNAME para nós, digitaria o domínio no próprio
cadastro, e passaria a servir a vitrine de outro produtor — ou nos deixaria
servindo conteúdo num endereço de terceiro.

O que prova posse é o CNAME: só quem tem o painel de DNS do domínio consegue
criar o registro. Trocar o domínio **derruba a verificação**, e tem que
derrubar: o registro do domínio novo ainda não existe.

### Decisão 5 — reescreve só o que é do tenant

`/` e `/e/*`. Checkout, entrar, meus-ingressos, painel e portaria continuam
funcionando no domínio do produtor, servidos pelo código da plataforma. O
comprador **não é jogado para fora do domínio no meio da compra**, que é onde
se perde venda.

**Consequência conhecida:** cookie de sessão é por domínio, então o comprador
que entrou pela plataforma não está logado no domínio do produtor, e
vice-versa. Aceitável — o acesso do comprador é por link mágico, que funciona
igual nos dois. Se um dia incomodar, a saída é sessão por token na URL do link
mágico, não cookie compartilhado.

### Decisão 6 — no domínio do produtor, o cabeçalho é dele

Busca e categorias do marketplace desaparecem. Deixá-las ali levaria o público
da casa para eventos de terceiros — o oposto do que o produtor contratou, e
incoerente com o Caminho A, que abandonou a vitrine agregadora.

### Decisão 7 — CNAME na raiz não existe, e a tela diz isso

É regra do DNS, não limitação nossa: raiz de domínio só aceita ALIAS ou ANAME,
que nem todo provedor oferece — a Cloudflare oferece, o Registro.br não. A
instrução muda conforme o produtor tenha escolhido subdomínio ou raiz, e a da
raiz sugere o subdomínio pelo nome. Sem esse aviso, ele tenta, falha, e o
suporte vira nosso.

**Recomendação que a tela repete:** subdomínio, como
`ingressos.suacasa.com.br`. Além do CNAME, o e-mail dos ingressos precisa de
reputação própria — problema de entrega não pode contaminar o domínio
institucional da casa.

### O que foi verificado, não suposto

Com o servidor de produção rodando e um `Host` forjado:

| Verificação | Resultado |
|---|---|
| Vitrine no domínio próprio | renderiza a casa certa |
| Página do evento no domínio próprio | renderiza, com os lotes |
| Link do evento no domínio próprio | `/e/ensaio-geral` |
| O mesmo link na plataforma | `/ensaio/e/ensaio-geral` |
| `/entrar` no domínio próprio | 200, sem reescrita |
| Categorias e busca no domínio próprio | zero |
| Categorias e busca na plataforma | presentes |

### Dívida assumida

**A emissão de certificado é manual por enquanto.** O domínio precisa ser
adicionado ao projeto na Vercel para que o TLS seja emitido. Automatizar exige
a API da Vercel e um token guardado — trabalho que só se paga a partir de
alguns clientes. Até lá, é um passo de onboarding.

**`tests/stubs/next-cache.ts`** foi criado para que a camada de consultas
públicas pudesse ser testada: `unstable_cache` exige contexto de requisição do
Next e lança em Node puro. O stub não finge cachear — devolve a função como
ela é, porque num teste de integração o que se quer verificar é a consulta ao
banco, e um cache real esconderia mudança de dado entre um caso e o seguinte.

---

## ADR-019 — Marca e domínio canônico: YourTicket

**Data:** 2026-09-14
**Status:** aceita

**Decisão.** A plataforma chama-se **YourTicket** e o domínio canônico é
**`yourticket.com.br`**.

**O que NÃO muda.** *(Superado pela ADR-020: a pessoa jurídica agora é a
YOUR TICKET LTDA.)* A pessoa jurídica continua sendo **CR ADMINISTRACAO E
PARTICIPACOES LTDA**, CNPJ 47.301.164/0001-12 (ADR-010). YourTicket é nome
fantasia — é ele que aparece para o comprador; é a CR que assina contrato,
abre cadastro na PSP e emite nota.

**Consequências aplicadas:**

| Onde | Antes | Agora |
|---|---|---|
| Marca visível, título, rodapé | Tiqueteira | YourTicket |
| Descritor de fatura do cartão | `TIQUETEIRA` | `YOURTICKET` |
| E-mail do operador | `contato@tiqueteira.app` | `contato@yourticket.com.br` |
| Termos e política de privacidade | Tiqueteira | YourTicket |

**O descritor de fatura é o item menos óbvio e o mais caro de errar.** ADR-010
já registrava: nome desconhecido na fatura é uma das causas mais comuns de
contestação de cartão, e contestação custa mais que a venda. `YOURTICKET` cabe
no limite de 22 caracteres e é o nome que o comprador vai ter visto no
checkout.

**Os papéis de banco continuam `tiqueteira_app` e `tiqueteira_service`.**
Renomeá-los exigiria migration, rotação de senha e reaplicação da RLS, com
risco real de derrubar o acesso — em troca de zero ganho visível, porque
nenhum comprador ou produtor vê nome de papel de Postgres. O mesmo vale para o
projeto no Supabase e o subdomínio `.vercel.app`: são identificadores
internos.

Duas ocorrências da palavra "tiqueteira" em minúscula continuam no código, e
estão certas: ali ela é substantivo comum — *"uma tiqueteira white-label não
pode ter uma cor só"* — e não a marca.

**Pendências que isto cria, e nenhuma é código:**

1. **Registrar o nome fantasia** YourTicket na Junta Comercial, vinculado ao
   CNPJ. Sem isso, o nome na nota e o nome na fatura divergem do que o
   comprador viu — que é exatamente a divergência que gera contestação.
2. **Comprar `yourticket.com.br` no Registro.br** (é o único caminho para
   `.com.br`, e exige CNPJ — que existe).
3. **Configurar `NEXT_PUBLIC_APP_URL`** como `https://yourticket.com.br` nos
   três ambientes da Vercel. Este valor alimenta o proxy de domínio próprio
   (ADR-018): é ele que decide o que é domínio nosso e o que é domínio de
   produtor. Errar aqui faz **toda** requisição procurar um tenant que não
   existe.
4. **E-mail transacional em subdomínio próprio** — `ingressos.yourticket.com.br`
   ou similar, com SPF, DKIM e DMARC. Hoje o remetente padrão é o domínio de
   teste do Resend, que só entrega para o dono da conta. Ingresso no spam é o
   pior suporte possível.

---

## ADR-020 — Operador próprio: YOUR TICKET LTDA

**Data:** 2026-11-13
**Status:** aceita — substitui a ADR-010

**Contexto.** A ADR-010 pôs a operação na CR ADMINISTRACAO E PARTICIPACOES
LTDA, uma holding. Isso deixou três problemas abertos: holding pura costuma
não ter inscrição municipal (sem ela não há NFS-e da conveniência), não tinha
CNAE de serviço (a PSP classificaria como risco alto ou recusaria) e o nome
na nota não batia com o nome que o comprador vê.

**Decisão.** O operador passa a ser uma empresa constituída só para a
plataforma:

| Campo | Valor |
|---|---|
| Razão social | **YOUR TICKET LTDA** |
| Nome fantasia | YOUR TICKET |
| CNPJ | **69.700.606/0001-36** (matriz) — dígitos verificadores conferidos |
| Constituição / inscrição | 19/10/2026 / 20/10/2026 |
| Situação cadastral | ATIVA |
| Natureza jurídica | 206-2 Sociedade Empresária Limitada |
| Porte | EPP |
| Sede | Rua Barra Funda, 1071, Barra Funda, São Paulo/SP, CEP 01152-000 |
| CNAE principal | 79.90-2-00 Serviços de reservas e outros serviços de turismo n.e.a. |
| CNAEs secundários | 62.09-1-00, 63.11-9-00, 63.19-4-00, 73.19-0-02, 82.30-0-01 |

Fonte: Comprovante de Inscrição e de Situação Cadastral, Receita Federal,
emitido em 20/10/2026.

Os CNAEs são exatamente os candidatos listados em `docs/pendencias.md`, e
nenhum sugere atividade financeira ou de pagamento — coerente com a regra de
que a plataforma nunca custodia dinheiro.

É este CNPJ que abre o cadastro de recebedor "operador" na PSP, assina o
contrato plataforma–produtor, emite NFS-e sobre comissão e conveniência
(**nunca** sobre o valor do ingresso) e figura nos termos de LGPD.

**O que isto resolve da ADR-010 e da ADR-019:**
- CNAE de serviço compatível — resolvido.
- Nome desconhecido na nota — resolvido: razão social e fantasia batem com a
  marca e com o descritor de fatura `YOURTICKET`.
- Registro do nome fantasia vinculado ao CNPJ — resolvido.

**Consequências aplicadas:**
- `src/lib/operador.ts`: razão social, CNPJ e endereço da sede.
- Termos de uso e política de privacidade passam a exibir o endereço da sede
  (site de venda ao consumidor precisa identificar o fornecedor com endereço
  físico).
- `CLAUDE.md`, `docs/pendencias.md`, `docs/estado-atual.md`.

**O e-mail e o telefone do comprovante não foram publicados.** O e-mail
cadastrado na Receita é de processos/contabilidade, não canal de atendimento;
o site continua com `contato@yourticket.com.br`.

**Ainda pendente, com o contador:**
1. **Inscrição municipal (CCM) em São Paulo e habilitação para NFS-e.** Deixa
   de ser o problema estrutural da holding, mas ainda precisa estar ativa
   antes do primeiro evento real.
2. **Regime tributário** e enquadramento (Simples: anexo III ou V?).
3. **Código de serviço da NFS-e** (item da LC 116/2003) e alíquota de ISS no
   município de São Paulo, confirmados com o contador e na legislação
   municipal.
4. **Conta bancária PJ** da YOUR TICKET LTDA, necessária ao cadastro de
   recebedor na PSP.
5. **Domínio `yourticket.com.br`**: se foi registrado no CNPJ da CR, transferir
   a titularidade no Registro.br para o CNPJ novo.

---

## ADR-021 — Motor de repasse

**Data:** 2026-11-13
**Status:** aceita

**Contexto.** O prompt 15 do plano era o maior buraco estrutural: a tabela
`payouts` existia e ninguém escrevia nela. O sistema sabia cobrar e
reembolsar, mas não sabia pagar o produtor.

Ao construir o motor apareceu um defeito anterior a ele: **o checkout não
pedia retenção à PSP.** `montarSplits` aceitava `holdUntil`, mas a chamada não
passava. A parcela do produtor entrava como saldo disponível no dia da venda —
antes do evento, da janela de arrependimento e da janela de chargeback. Um
evento cancelado viraria saldo a descoberto no primeiro reembolso.

**Decisão.**

1. **Retenção desde a venda.** O checkout passa `holdUntil` na parcela do
   produtor: fim do evento + `dias_liberacao_reserva` + 30 dias de folga
   (`retencaoAte`, em `src/domain/payout.ts`). É um teto de segurança, não a
   data do repasse: quem libera é o motor, por comando
   (`conditionalRelease`).

2. **Duas varreduras, no job `repasses`** (cron de hora em hora):
   - `agendarRepassesPendentes`: evento com `data_fim` vencida, status
     `publicado`, `esgotado` ou `encerrado`, e sem repasse → cria, **por
     meio de pagamento**, a tranche `principal` (fim + `dias_liberacao_evento`
     dias **úteis**) e a `reserva` (fim + `dias_liberacao_reserva` dias
     corridos). Evento cancelado não entra.
   - `executarRepassesVencidos`: tranche vencida → recalcula e manda a PSP
     liberar. Principal antes de reserva; a reserva só sai depois que a
     principal do mesmo evento e meio saiu.

3. **O cálculo** (puro, em `src/domain/payout.ts`), por evento e meio:
   - entram só pedidos **online com transação na PSP** — bilheteria de balcão
     nunca passou pelo split;
   - líquido = parcela do produtor − reembolsos (na proporção do split, como a
     PSP debita) − chargebacks (o valor contestado inteiro, porque o produtor é
     o responsável no split);
   - principal = líquido − `reserva_<metodo>_bps`;
   - **reserva = líquido na data dela − o que a principal liberou.** Não é
     percentual: é "o que sobrou". Chargeback que chega entre as duas datas
     sai da reserva sozinho.
   - Resultado negativo é **saldo a descoberto** (caso de borda 5): a tranche
     se encerra sem chamar a PSP, o valor negativo fica gravado em
     `liberado_centavos` e entra no `audit_log` como `repasse_a_descoberto`.

4. **Recalcular na execução, congelar depois da primeira tentativa.** Entre o
   fim do evento e a liberação ainda chegam estornos, então o valor do
   agendamento é só estimativa. Mas a PSP memoriza o resultado pela chave de
   idempotência: se a primeira chamada liberou e a resposta se perdeu, uma
   segunda com outro valor e a mesma chave devolve o primeiro resultado — e o
   banco gravaria um valor que não aconteceu. Por isso, da segunda tentativa
   em diante, o valor gravado é reaproveitado.

5. **Concorrência e falhas.**
   - O `UPDATE ... WHERE status in (...) and tentativas = N` é o cadeado: dois
     workers nunca processam a mesma tranche (teste com 6 simultâneos).
   - Chave de idempotência estável: `payout:<evento>:<tranche>:<metodo>`.
   - Coluna nova `payouts.tentativas` (migration `0010`). Erro temporário da
     PSP volta a ser tentado na próxima passagem, até 5 vezes. Erro definitivo
     (`retryable: false`) ou produtor sem recebedor vai direto ao teto e
     espera alguém olhar — o painel de saúde já acusa "Repasses com falha".
   - `processing` há mais de 10 minutos é processo que morreu no meio: é
     retomado com a mesma chave.
   - Toda liberação grava `liberacao_repasse` no `audit_log` (plano, seção 14).

6. **Máquina de estado** em `src/domain/payout.ts`: `scheduled → processing →
   released`, `processing → failed → processing`, `scheduled|failed →
   canceled`. `released` e `canceled` são terminais; `processing` não pode
   ser cancelado, porque a PSP pode já ter liberado.

**Premissas que dependem da PSP — conferir quando ela for escolhida.**

1. **De onde sai o estorno.** O motor assume que reembolso e chargeback de uma
   venda ainda retida são descontados **do saldo retido primeiro**. É o que
   faz a reserva absorver o chargeback tardio, como o plano pede. O
   `FakeProvider` foi ajustado para debitar nessa ordem (retido, a liberar,
   disponível). Se a PSP real debitar do disponível primeiro, a conta da
   reserva precisa mudar — senão sobra dinheiro do produtor preso na PSP.
2. **Proporção do reembolso.** Assumido: a PSP debita cada recebedor na
   proporção da parcela dele no split.
3. **Liberação por recebedor.** `releaseFunds` libera um valor do saldo retido
   do recebedor, não de um evento específico. Basta enquanto cada produtor
   tem um recebedor só.

O `FakeProvider` também passou a contestar no chargeback só o que ainda não
tinha sido reembolsado — antes ele debitava o valor cheio da transação mesmo
depois de reembolso parcial.

**Complementos entregues em 14/11/2026:**

- **Tela do produtor** `/painel/financeiro` (só dono e administrador): já
  liberado, a liberar, saldo a descoberto e, por evento, cada tranche com data,
  valor e situação. Antes da execução o valor aparece como estimativa, calculado
  pela mesma função do motor (`somarPedidos`). Leitura por `withTenant`, sob RLS.
- **Aviso ao produtor** por e-mail quando uma tranche libera dinheiro ou fica a
  descoberto. Entra na fila (`avisar-repasse`) na mesma hora em que o repasse
  se encerra e sai na mesma passagem do job `repasses`.
- **Dias sem expediente bancário** no cálculo dos dias úteis
  (`feriadosBancarios`): 1/1, 21/4, 1/5, 7/9, 12/10, 2/11, 15/11, 20/11, 25/12,
  segunda e terça de carnaval, sexta-feira santa e Corpus Christi (os móveis
  calculados a partir da Páscoa). Feriados estaduais e municipais não entram.
  **Base legal NÃO VERIFICADA EM FONTE OFICIAL NESTA CONSULTA** — o acesso ao
  Planalto foi recusado pelo ambiente. Conferir a lista contra o calendário da
  PSP escolhida e contra a legislação (em especial a inclusão de 20/11).

**Fora deste ADR, ainda não feito:**

- **Rateio entre sócios** (`event_splits`): a tabela existe, mas nem o
  checkout nem o repasse a usam ainda.
- **Reembolso sem conveniência.** Quando a política devolve só o preço do
  ingresso, a PSP debita os dois recebedores na proporção do split — o
  operador devolve uma fatia da conveniência que deveria manter. Achado
  durante este trabalho, anterior a ele; depende de a PSP aceitar estorno com
  valor por recebedor.

---

## ADR-022 — Devolução por falha na prestação do serviço

**Data:** 2026-11-14
**Status:** aceita

**Contexto.** O reembolso existente cobria três situações: arrependimento
dentro do prazo, evento cancelado pelo sistema e exceção manual "fora do
prazo". Faltava a mais delicada: **o serviço vendido não foi entregue como
prometido** — o evento não aconteceu e ninguém cancelou pelo sistema, o
comprador foi barrado, a atração anunciada não veio, ou houve reclamação que o
produtor reconheceu. Tratar isso como "exceção fora do prazo" escondia o
motivo e não deixava devolver só parte do valor.

**Decisão.**

1. **Quatro motivos tipificados**, gravados em `refunds.tipo` (migration
   `0011`, valores novos no enum `refund_type`):
   `evento_nao_realizado`, `servico_nao_prestado`,
   `servico_diferente_do_ofertado`, `reclamacao_procedente`.
2. **Duas modalidades:**
   - **Devolução integral** dos ingressos escolhidos, **taxa de conveniência
     incluída**. Os ingressos que ainda valem são cancelados; o que já foi
     usado na porta continua registrado como usado.
   - **Abatimento**: devolve um valor informado, até o que foi pago pelos
     ingressos escolhidos, e **o ingresso continua valendo** — para o evento
     que aconteceu pior do que o anunciado.
3. **Sem prazo e sem depender da política do evento.** Vale depois do evento
   e mesmo em evento que não permite reembolso parcial.
4. **Só dono ou administrador**, com **relato por escrito** (mínimo de 15
   caracteres), que vai para `refunds.observacao` e para o `audit_log`, junto
   com o motivo e a modalidade. É esse registro que responde a uma reclamação
   no Procon ou a uma contestação no cartão.
5. Na PSP, o estorno usa os motivos que o contrato `PaymentProvider` já tem
   (`event_canceled` para evento não realizado, `other` para os demais) — o
   contrato não mudou.
6. O estorno entra no repasse como qualquer outro reembolso: antes da
   liberação, reduz a tranche; depois dela, sai da reserva ou vira saldo a
   descoberto (ADR-021).

**Onde fica.** Regra pura em `reembolsoPorProblema`
(`src/domain/refund-policy.ts`); execução em `executarReembolso`
(`src/lib/refunds.ts`); tela na página do pedido, bloco "Problema no evento".

**Base legal — NÃO VERIFICADA EM FONTE OFICIAL NESTA CONSULTA.** A tela fala
apenas em "Código de Defesa do Consumidor", sem citar artigo, porque o texto
da Lei 8.078/1990 não pôde ser aberto no Planalto durante este trabalho (o
endereço redirecionou para a página inicial do gov.br, e o acesso direto foi
recusado pelo ambiente). Antes de citar dispositivos na tela, nos termos de
uso ou em resposta a cliente, conferir no texto compilado oficial, ao menos:
responsabilidade do fornecedor de serviço por defeito e por vício (inclusive
as opções do consumidor entre reexecução, restituição e abatimento),
solidariedade da cadeia de fornecedores, descumprimento da oferta, prazos de
reclamação por vício e cláusulas abusivas. Conferir também se a devolução
integral da taxa de conveniência nesses casos é a posição correta frente à
jurisprudência — o comentário de `refund-policy.ts` atribui ao Procon-SP um
entendimento sobre a taxa que **também não foi verificado** em fonte oficial.

**Não feito ainda:**
- **Pedido de devolução pelo próprio comprador** (autoatendimento): hoje o
  comprador reclama por fora e o produtor registra aqui.
- **Quem arca com a taxa de conveniência devolvida.** A PSP debita os dois
  recebedores na proporção do split; o operador devolve a parte dele. Cobrar
  do produtor a taxa devolvida por falha dele é decisão comercial, para o
  contrato plataforma–produtor.

---

## ADR-023 — Autoatendimento do comprador e solicitações

**Data:** 2026-11-14
**Status:** aceita

**Contexto.** O plano (Caminho A, argumento nº 3) pede que o atendimento
próximo não vire custo de suporte. As três dúvidas que geram quase todo o
suporte de bilheteria — "posso cancelar?", "não recebi o ingresso" e "o
evento deu problema" — não tinham resposta sem falar com alguém.

**Decisão.**

1. **Página do pedido para o comprador** (`/meus-ingressos/pedido/[id]`),
   aberta pela sessão do link mágico. Toda ação confere que o pedido é do
   e-mail da sessão.
   - **Cancelar:** a mesma regra automática do painel (arrependimento ou
     política do evento). A tela mostra antes se há direito e o porquê,
     pela simulação `simularReembolso`, que não executa nada.
   - **Reenviar ingresso:** pela fila, com limite de 3 por hora por pedido.
   - **Relatar problema com o evento:** abre uma **solicitação**.
2. **Tabela `solicitacoes`** (migration `0012`), com RLS por tenant: motivo
   (os mesmos quatro da ADR-022), relato, situação (`aberta`, `devolvida`,
   `recusada`), resposta e quem respondeu. Uma aberta por pedido.
3. **O produtor decide**, na caixa `/painel/solicitacoes` e na página do
   pedido, que passa a mostrar o relato em destaque:
   - devolve pelo "Problema no evento" (ADR-022), que já vem com o motivo do
     comprador marcado e fecha a solicitação como `devolvida`; ou
   - responde por escrito sem devolver — resposta obrigatória, mínimo de 15
     caracteres, também garantida por CHECK no banco.
4. **Avisos por e-mail** pela fila (`avisar-solicitacao`, cron `avisos` a
   cada 5 minutos): o produtor ao abrir, o comprador ao responder.
5. Tudo no `audit_log`.

**Corrigido no caminho:** pedido com devolução parcial sumia de "Meus
ingressos" (a consulta só aceitava `paid`), e o comprador não achava o
ingresso que restou.

---

## ADR-024 — Telas do produtor: configurações, recebimento, público e cadastro

**Data:** 2026-11-14
**Status:** aceita

**Decisão.**

1. **`/cadastro`:** usuário, conta e vínculo de dono numa transação, com
   aceite dos termos registrado no `audit_log` e limite de 5 por hora por
   origem. As taxas nascem dos padrões do banco e são revistas pela
   plataforma (ADR-025). Endereço de vitrine que coincide com rota do sistema
   (`admin`, `painel`, `checkout`…) ganha sufixo, senão a vitrine ficaria
   inalcançável. O "Publique seu evento" leva até lá.
2. **`/painel/configuracoes`:** dados da casa, marca e medição de campanha,
   com validação de CNPJ e registro do que mudou (antes e depois). Condições
   comerciais aparecem só para leitura.
3. **`/painel/recebimento`** (só o dono): o cadastro de recebedor vai para a
   PSP, com a conta bancária, que **não é gravada no nosso banco** — a
   auditoria guarda só banco e final da conta. A mudança de situação chega
   pelo webhook `recipient.status_changed`, e a situação é **lida de volta
   pela API**, não do corpo do webhook.
4. **`/painel/publico`:** base de compradores por e-mail, eventos
   frequentados, gasto líquido de devoluções, taxa de retorno, e **planilha
   CSV** para Excel em português (ponto e vírgula, BOM, vírgula decimal).
   **CPF não sai**; cada exportação fica no `audit_log`. A tela lembra o uso
   conforme a LGPD, sem citar dispositivo — base legal a conferir, como na
   ADR-022.
5. **Visão geral do painel:** lista de primeiros passos; aviso de
   recebimento conforme a situação real; próximo repasse mostra a data, não
   R$ 0,00.

**Corrigido no caminho:** **nenhuma tela levava ao gerenciamento do evento**
(lotes, cupons, listas, bilheteria, relatórios, cancelamento): o título do
evento no painel abria a página pública, e o botão de criar evento dizia "em
construção" embora a tela existisse.

---

## ADR-025 — Área administrativa da plataforma

**Data:** 2026-11-14
**Status:** aceita

**Contexto.** O plano (seção 13) prevê `/admin`: produtores, aprovação de
cadastro, taxas por produtor, todos os pedidos, reembolso manual, repasses,
fila de tarefas, webhooks e auditoria. Não existia, nem o conceito de
usuário da plataforma — todo login estava preso a um produtor.

**Decisão.**

1. **`users.admin_plataforma`** (migration `0013`). Não é papel de tenant: é
   da operadora. Liga-se só por SQL ou por outro administrador — nunca pelo
   cadastro.
2. Para quem não é administrador, `/admin` responde **404**, sem anunciar que
   existe.
3. A leitura é transversal, pela conexão de serviço; **toda escrita grava no
   `audit_log` com o usuário**: mudança de taxa (antes, depois e
   justificativa — plano, seção 14), situação do cadastro à mão, reabrir e
   cancelar repasse, reembolso pelo suporte.
4. Mudança de taxa vale só para pedidos novos (cada pedido grava o
   snapshot). A reserva não pode sair antes de 30 dias.
5. Reabrir repasse mantém a chave de idempotência: se a PSP chegou a
   liberar, a nova chamada devolve o mesmo resultado.
6. O login da equipe cai em `/admin`.

**Para usar em produção:** marcar o usuário da equipe no Supabase —
`update users set admin_plataforma = true where lower(email) = '…';`

---

## Nota — Checkout que voltava para a página inicial (2026-11-14)

O campo de busca do cabeçalho navegava para a home quando o componente
remontava (mudança de tamanho de tela, modo estrito do React), não só quando
a pessoa digitava. Na página do evento, o clique em "Comprar" podia terminar
na página inicial em vez do pagamento. Reproduzido no navegador e
corrigido: a busca só navega depois de digitação, e só se o termo mudou.

---

## ADR-026 — Estorno do evento inteiro por problema na festa

**Data:** 2026-11-29
**Status:** aceita

**Contexto.** Caso real: a festa teve problema e a casa quis devolver aos
compradores direto pela plataforma. A ADR-022 já cobria a devolução pedido a
pedido; para um evento inteiro, seria uma tarde de cliques e a chance de
esquecer alguém. E o comprador não era avisado: só descobria o estorno na
fatura.

**Decisão.**

1. **Tela no evento** (`/painel/eventos/<id>/estorno`, dono ou
   administrador): motivo, **abatimento percentual** (os ingressos continuam
   valendo) ou **devolução integral** (taxa incluída, ingressos cancelados),
   relato aos compradores, confirmação explícita. A prévia mostra quantos
   pedidos e quanto sai, com a mesma conta da execução.
2. **Execução registrada** em `estornos_evento` (migration `0014`, RLS por
   tenant), com contadores e lista de falhas. Cada devolução gerada aponta
   para ela (`refunds.estorno_evento_id`).
3. **Processada em lotes pela fila** (job `estorno-evento`, cron de minuto),
   cada devolução pelo mesmo `executarReembolso` da ADR-022: mesma regra,
   mesma idempotência na PSP, mesma auditoria.
4. **Retomável sem devolver duas vezes:** pedido que já tem devolução desta
   execução não entra de novo; pedido que falhou fica em `falhas` e também
   não. Pedido sem nada a devolver (sem ingresso, ou já devolvido) fica como
   **ignorado**, não como falha.
5. **Uma execução por vez** em cada evento (índice único parcial).
6. **O abatimento incide sobre o que ainda não foi devolvido** de cada pedido
   (`abatimentoPercentual`), de 0,01% a 99,99%. 100% é a devolução integral.
7. **Aviso ao comprador** por e-mail (job `avisar-devolucao`, cron `avisos`)
   em toda devolução por problema no evento, individual ou em massa — exceto
   quando a devolução fechou uma solicitação do próprio comprador, que já é
   avisada pela ADR-023.
8. O estorno sai do repasse do produtor; depois do repasse, sai da reserva de
   garantia ou vira saldo a descoberto (ADR-021).

**Corrigido no caminho:**
- O **pagamento simulado recusava estorno de compra feita em outra
  instância** (outro cold start na Vercel), porque guarda as transações em
  memória. No site de testes, quase todo estorno falharia. Agora aceita, sem
  mexer em saldo — só para identificador do provider falso.
- A detecção de restrição violada no banco olhava o texto da mensagem, mas o
  Drizzle guarda o nome da restrição em `cause`. "Já há um estorno em
  andamento" e "CNPJ já cadastrado" caíam em erro genérico.
- **A visão geral do painel ficava mais larga que o celular** (602 px num
  aparelho de 412): o texto de leitor de tela da tabela de eventos escapava da
  rolagem lateral. O navegador reduzia o zoom e o toque no nome do evento caía
  no lugar errado.

---

### Adendo — devolução que pode ser retomada (revisão de dinheiro)

A função tem 60 s; um lote pode morrer entre gravar a devolução e terminar o
efeito. Por isso a devolução virou duas fases:

1. **Decisão** (`executarReembolso`, transação com o pedido travado): calcula o
   valor sob a trava, grava `refunds` como `processing` com chave estável,
   quantos ingressos cancelar e se avisa o comprador, e a trilha de auditoria.
2. **Efetivação** (`efetivarReembolso`, repetível): chama a PSP com a MESMA
   chave e aplica o efeito uma única vez, guardado por `efetivado_em`. O status
   do pedido é recalculado sob trava pela soma das devoluções e passa pela
   máquina de estado de `src/domain/order.ts`.

Sem resposta da PSP não é recusa: a devolução fica `processing`, continua
contando no saldo e é conferida de novo. Só recusa explícita vira `failed`.
`reconciliarReembolsos` retoma o que ficou no meio a cada minuto (cron
`reembolso-automatico`) e no começo de cada lote do estorno. A execução só
conclui depois de tudo efetivado, ou após 1 hora (o que sobrar conta como
falha). Job travado sem tentativas vira `dead`; execução sem job é
reenfileirada. A tela de saúde alerta devolução sem confirmação há 1 hora.

## ADR-027 — Minha conta, troca e redefinição de senha

**Data:** 2026-11-29
**Status:** aceita

**Decisão.**

1. **`/conta`** para quem entra com senha (produtor, equipe, portaria,
   administração): nome, troca de senha (confere a atual, com limite de
   tentativas) e "sair de todos os aparelhos". Trocar a senha derruba as
   **outras** sessões. Link "Minha conta" no painel e na administração.
2. **"Esqueci minha senha"** (`/esqueci-senha`, link no login): link por
   e-mail, válido por **1 hora e uma vez**, com só o hash guardado
   (`password_reset_tokens`, migration `0014`, sem acesso pelo papel da
   aplicação). A resposta é sempre a mesma, exista a conta ou não. Usar o
   link derruba **todas** as sessões. Limite de 5 pedidos por 15 minutos, por
   e-mail e por origem.
3. O comprador continua sem senha: entra por link em "Meus ingressos".

**Depende do e-mail transacional** (`RESEND_API_KEY`): sem ele, o link é só
registrado no log do servidor.

## ADR-028 — Prestação de contas do evento

**Data:** 2026-12-02
**Status:** aceita

**Contexto.** Produtor precisa prestar contas do evento a órgão público,
sócio, patrocinador ou cliente. As plataformas do mercado mostram números em
tela, mas não emitem um documento — foi o caso concreto que motivou a
funcionalidade. Os números já existiam espalhados (relatórios, financeiro,
portaria); faltava o documento.

**Decisão.**

- **Um documento, duas saídas:** página desenhada para A4 (o navegador salva
  em PDF, sem biblioteca nova) e planilha CSV com `;` e BOM, que o Excel em
  português abre direto. Mesmos números nas duas.
- **Conteúdo:** identificação (evento, local, capacidades, razão social e
  CNPJ), **portaria com check-ins em destaque** (entradas registradas, pessoas
  únicas, reentradas, saídas, não comparecimento, pico de lotação, registros
  sem internet, por tipo, por aparelho e por operador), borderô por tipo e por
  canal/meio, financeiro (bruto, conveniência, parcelas, devoluções,
  contestações, repasses), meia-entrada, cortesias e listas, ocorrências
  (cancelamento, estornos com o relato, solicitações, transferências).
- **Sem dado pessoal de comprador.** O documento sai por e-mail a terceiros;
  só totais. Nome de operador de portaria aparece (é equipe do produtor). A
  lista nominal continua na tela Público, com permissão e trilha próprias.
- **Quem emite:** só o **dono** do produtor (`owner`) e a **plataforma**,
  quando solicitada (`/admin/produtores/<id>/eventos/<id>/prestacao-de-contas`).
  Terceiros não acessam: recebem o arquivo.
- **Cada emissão vai para o `audit_log`** (`prestacao_contas_emitida`): quem,
  quando, formato, se foi a plataforma, e um **código de verificação** — os 16
  primeiros hexadecimais do SHA-256 do conteúdo daquela emissão. Um PDF
  apresentado por terceiro pode ser conferido contra a trilha.
- **Leitura sob RLS** (`withTenant`), com `tenant_id` explícito em toda
  consulta. Nomes de operador vêm pelo papel de serviço, só pelos ids que o
  evento registrou (`users` não é legível pela aplicação).

**Limite conhecido.** Leituras recusadas na porta (ingresso já usado,
inválido) não são gravadas hoje; o relatório conta só passagens. Gravar as
recusas é uma mudança na portaria, a decidir.

**Correções da revisão independente (antes de publicar).**

- **Planilha sem fórmula:** texto que começa com `= + - @`, tab ou CR (título
  de evento, nome de lista) sai com apóstrofo e entre aspas — senão o Excel o
  executa como fórmula (CSV injection). Número e dinheiro passam como estão.
- **Contestação pelo status do pedido** (`chargeback`), como o Financeiro e o
  repasse: total menos o já devolvido. A tabela `chargebacks` não é preenchida
  em produção e daria sempre zero.
- **Cortesia e lista não são venda:** pedidos do canal `lista` ou com meio
  `cortesia` ficam fora de "pedidos pagos" e de "vendidos", e aparecem numa
  coluna própria ("Cortesias e listas") no borderô, contada por ingresso
  emitido (o convidado de lista não grava `order_items`). A tabela por canal
  mostra só vendas e fecha com "pedidos pagos".
- **Pico de lotação só com controle de saída.** Sem saída registrada, "pessoas
  dentro" só cresce; o relatório diz "não medido" em vez de um número falso.
  Quando medido, mostra a faixa de 15 minutos do pico.
- **Datas com ano** no documento, horário de Brasília.
