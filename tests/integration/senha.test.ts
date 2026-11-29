/**
 * Troca e redefinição de senha — ADR-027.
 */
import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from '@/db/schema';
import { createSession, hashPassword, resolveSession } from '@/lib/auth';
import { linkValido, pedirRedefinicao, redefinirSenha, trocarMinhaSenha } from '@/lib/senha';

const DIRECT_URL = process.env.DIRECT_URL;
if (!DIRECT_URL) throw new Error('DIRECT_URL é obrigatória');
const conexao = postgres(DIRECT_URL, { max: 3, prepare: false });
const db = drizzle(conexao, { schema }) as unknown as PostgresJsDatabase<typeof schema>;
type Linha = Record<string, unknown>;
const linhas = async (q: ReturnType<typeof sql>) => (await db.execute(q)) as unknown as Linha[];

const sufixo = Date.now().toString(36);
const SENHA = 'senha-antiga-123';
let n = 0;

async function usuario(): Promise<{ id: string; email: string }> {
  n += 1;
  const email = `senha.${sufixo}.${n}@t.local`;
  const [u] = await linhas(sql`
    insert into users (email, nome, senha_hash) values (${email}, 'Pessoa Teste', ${await hashPassword(SENHA)}) returning id
  `);
  return { id: u!.id as string, email };
}

beforeAll(() => undefined);
afterAll(async () => {
  await conexao.end();
});

describe('trocar a própria senha', () => {
  it('confere a atual, troca e derruba só as OUTRAS sessões', async () => {
    const u = await usuario();
    const esta = await createSession({ userId: u.id });
    const outra = await createSession({ userId: u.id });

    expect(await trocarMinhaSenha({ userId: u.id, sessionId: esta.sessionId, atual: 'errada-123456', nova: 'nova-senha-123' }))
      .toEqual({ ok: false, erro: 'A senha atual não confere.' });
    expect((await trocarMinhaSenha({ userId: u.id, sessionId: esta.sessionId, atual: SENHA, nova: 'curta' })).ok).toBe(false);
    expect((await trocarMinhaSenha({ userId: u.id, sessionId: esta.sessionId, atual: SENHA, nova: SENHA })).ok).toBe(false);

    expect(await trocarMinhaSenha({ userId: u.id, sessionId: esta.sessionId, atual: SENHA, nova: 'nova-senha-123' }))
      .toEqual({ ok: true });
    expect(await resolveSession(esta.token)).not.toBeNull();
    expect(await resolveSession(outra.token)).toBeNull();

    const [a] = await linhas(sql`select acao from audit_log where entidade_id = ${u.id} and acao = 'senha_trocada'`);
    expect(a).toBeTruthy();
  });
});

describe('esqueci minha senha', () => {
  it('e-mail sem conta não gera link nenhum', async () => {
    const antes = await linhas(sql`select count(*)::int as c from password_reset_tokens`);
    await pedirRedefinicao(`ninguem.${sufixo}@t.local`, 'http://x');
    const depois = await linhas(sql`select count(*)::int as c from password_reset_tokens`);
    expect(depois[0]!.c).toBe(antes[0]!.c);
  });

  it('link vale uma vez, troca a senha e derruba todas as sessões', async () => {
    const u = await usuario();
    const sessao = await createSession({ userId: u.id });
    await pedirRedefinicao(u.email.toUpperCase(), 'http://x');
    const [t] = await linhas(sql`select id from password_reset_tokens where user_id = ${u.id}`);
    expect(t).toBeTruthy();

    // O token em claro não fica no banco; cria um conhecido para o teste.
    const token = `tok_${sufixo}_${n}_abcdefghijklmnop`;
    await db.execute(sql`
      insert into password_reset_tokens (user_id, token_hash, expira_em)
      values (${u.id}, ${createHash('sha256').update(token).digest('hex')}, now() + interval '1 hour')
    `);

    expect(await linkValido(token)).toBe(true);
    expect((await redefinirSenha(token, 'curta')).ok).toBe(false);
    expect(await redefinirSenha(token, 'senha-redefinida-1')).toEqual({ ok: true });
    expect(await resolveSession(sessao.token)).toBeNull();
    expect(await redefinirSenha(token, 'outra-senha-12345')).toMatchObject({ ok: false });
    expect(await linkValido(token)).toBe(false);
  });

  it('link vencido não vale', async () => {
    const u = await usuario();
    const token = `venc_${sufixo}_${n}_abcdefghijklmnop`;
    await db.execute(sql`
      insert into password_reset_tokens (user_id, token_hash, expira_em)
      values (${u.id}, ${createHash('sha256').update(token).digest('hex')}, now() - interval '1 minute')
    `);
    expect(await linkValido(token)).toBe(false);
    expect((await redefinirSenha(token, 'senha-redefinida-1')).ok).toBe(false);
  });
});
