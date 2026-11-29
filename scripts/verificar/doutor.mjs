#!/usr/bin/env node
/**
 * Doutor — check-up SÓ DE LEITURA antes de verificar qualquer mudança.
 *
 *   pnpm doutor
 *
 * Responde uma pergunta: "esta instância está em condições de ser testada?".
 * Não altera banco, arquivo nem servidor. Cada linha diz OK, AVISO ou FALHA;
 * qualquer FALHA encerra com código 1 e diz como corrigir.
 *
 * Ideia tirada do comando `doctor` da skill control-glass (Lauren Tan).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { config } from 'dotenv';
import postgres from 'postgres';

const raiz = resolve(import.meta.dirname, '..', '..');
const arquivoEnv = resolve(raiz, '.env.local');

let falhas = 0;
const ok = (msg) => console.log(`  OK     ${msg}`);
const aviso = (msg) => console.log(`  AVISO  ${msg}`);
const falha = (msg, conserto) => {
  falhas += 1;
  console.log(`  FALHA  ${msg}`);
  if (conserto) console.log(`         → ${conserto}`);
};

console.log('\nDoutor YourTicket — check-up antes de verificar\n');

// 1. Node ------------------------------------------------------------------
const nodeMaior = Number(process.versions.node.split('.')[0]);
if (nodeMaior >= 24) ok(`Node ${process.versions.node}`);
else aviso(`Node ${process.versions.node}; o CI usa Node 24`);

// 2. Variáveis de ambiente ---------------------------------------------------
if (!existsSync(arquivoEnv)) {
  falha('.env.local não existe', 'crie a partir das variáveis do .github/workflows/ci.yml');
} else {
  config({ path: arquivoEnv, quiet: true });
  ok('.env.local encontrado');
}

const obrigatorias = [
  'DATABASE_URL',
  'DIRECT_URL',
  'SERVICE_DATABASE_URL',
  'AUTH_SECRET',
  'TICKET_HMAC_SECRET',
  'JOB_SECRET',
  'NEXT_PUBLIC_APP_URL',
  'PAYMENT_PROVIDER',
  // Sem esta, o checkout recusa com "Este produtor ainda não pode receber
  // pagamentos" — o erro não aponta para a variável.
  'PAYMENT_OPERATOR_RECIPIENT_ID',
];
const faltando = obrigatorias.filter((v) => !process.env[v]);
if (faltando.length === 0) ok('variáveis obrigatórias presentes');
else falha(`variáveis faltando: ${faltando.join(', ')}`, 'acrescente ao .env.local');

// Mesma regra de simulacaoDePagamentoPermitida() (src/lib/payments/provider.ts):
// as duas variáveis escritas, sem valor padrão.
const appEnv = process.env.APP_ENV;
if (process.env.PAYMENT_PROVIDER !== 'fake') {
  aviso(`PAYMENT_PROVIDER=${process.env.PAYMENT_PROVIDER}; os roteiros de verificação usam a PSP falsa`);
} else if (appEnv === 'development' || appEnv === 'staging') {
  ok(`PSP falsa ativa, APP_ENV=${appEnv} — "Simular pagamento" disponível`);
} else {
  falha(
    `APP_ENV=${appEnv ?? '(vazia)'}: "Simular pagamento" fica escondido e a compra não fecha`,
    'acrescente APP_ENV=development ao .env.local',
  );
}

// 3. Banco -------------------------------------------------------------------
const urlDona = process.env.DIRECT_URL;
if (urlDona) {
  const sql = postgres(urlDona, { max: 1, prepare: false, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`select 1`;
    ok('banco responde');

    const [{ fuso }] = await sql`select current_setting('TimeZone') as fuso`;
    if (fuso === 'UTC' || fuso === 'Etc/UTC') ok('fuso do banco = UTC (igual ao CI)');
    else
      falha(
        `fuso do banco = ${fuso}; o CI usa UTC e os testes contam com isso`,
        "alter system set timezone='UTC'; select pg_reload_conf();",
      );

    const journal = JSON.parse(
      readFileSync(resolve(raiz, 'src/db/migrations/meta/_journal.json'), 'utf8'),
    );
    const [{ aplicadas }] = await sql`
      select count(*)::int as aplicadas from drizzle.__drizzle_migrations`.catch(() => [
      { aplicadas: 0 },
    ]);
    if (aplicadas === journal.entries.length) ok(`migrations em dia (${aplicadas})`);
    else falha(`migrations: ${aplicadas} de ${journal.entries.length} aplicadas`, 'pnpm db:migrate');

    const semRls = await sql`
      select c.relname from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
         and (c.relrowsecurity = false or c.relforcerowsecurity = false)`;
    if (semRls.length === 0) ok('RLS habilitada e forçada em todas as tabelas');
    else falha(`tabelas sem RLS: ${semRls.map((r) => r.relname).join(', ')}`, 'pnpm db:rls');

    const seed = await sql`select 1 from tenants where slug = 'complexo-jussara'`.catch(() => []);
    if (seed.length > 0) ok('dados do seed presentes');
    else falha('seed ausente (tenant complexo-jussara)', 'pnpm db:seed');
  } catch (e) {
    falha(`banco não responde (${e.code ?? e.message})`, 'suba o Postgres e confira DIRECT_URL');
  } finally {
    await sql.end({ timeout: 2 });
  }
}

// 4. Servidor ----------------------------------------------------------------
const base = process.env.E2E_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000';
try {
  const r = await fetch(base, { signal: AbortSignal.timeout(15_000) });
  if (r.ok) ok(`servidor responde em ${base}`);
  else falha(`servidor respondeu ${r.status} em ${base}`, 'veja o log do pnpm dev');
} catch {
  aviso(`nada respondendo em ${base} — o Playwright sobe o pnpm dev sozinho`);
}

console.log(
  falhas === 0
    ? '\nPronto para verificar.\n'
    : `\n${falhas} falha(s). Corrija antes de verificar: teste em ambiente quebrado não prova nada.\n`,
);
process.exitCode = falhas === 0 ? 0 : 1;
