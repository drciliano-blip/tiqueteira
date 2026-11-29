/**
 * Troca e redefinição de senha — ADR-027.
 *
 * Três regras:
 * - Trocar a senha derruba as OUTRAS sessões: quem troca porque suspeita de
 *   vazamento precisa expulsar quem entrou com a senha antiga.
 * - O link de redefinição vale uma vez e por uma hora, e só o hash dele fica
 *   no banco: um vazamento da tabela não entrega links válidos.
 * - "Esqueci minha senha" responde sempre a mesma coisa, exista a conta ou
 *   não. Dizer "não encontramos" transformaria a tela em consulta de quem
 *   tem conta na plataforma.
 */
import 'server-only';

import { createHash, randomBytes } from 'node:crypto';

import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';

import { serviceDb } from '@/db/client';
import { auditLog, passwordResetTokens, sessions, users } from '@/db/schema';
import { hashPassword, revokeAllSessions, verifyPassword } from '@/lib/auth';
import { enviarEmail, esc, moldura } from '@/lib/email';

export const SENHA_MINIMA = 10;
const VALIDADE_LINK_MS = 60 * 60 * 1000;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export type Resultado = { ok: true } | { ok: false; erro: string };

function validarNova(nova: string): string | null {
  if (nova.length < SENHA_MINIMA) return `A senha nova precisa de pelo menos ${SENHA_MINIMA} caracteres.`;
  if (nova.length > 200) return 'A senha nova está longa demais.';
  return null;
}

export async function trocarMinhaSenha(input: {
  userId: string;
  sessionId: string;
  atual: string;
  nova: string;
}): Promise<Resultado> {
  const problema = validarNova(input.nova);
  if (problema) return { ok: false, erro: problema };
  if (input.nova === input.atual) return { ok: false, erro: 'A senha nova precisa ser diferente da atual.' };

  const db = serviceDb();
  const [u] = await db
    .select({ senhaHash: users.senhaHash })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  if (!u?.senhaHash || !(await verifyPassword(u.senhaHash, input.atual))) {
    return { ok: false, erro: 'A senha atual não confere.' };
  }

  const senhaHash = await hashPassword(input.nova);
  await db.update(users).set({ senhaHash, atualizadoEm: new Date() }).where(eq(users.id, input.userId));

  // As outras sessões caem; esta continua, para a pessoa não ser jogada fora.
  await db
    .update(sessions)
    .set({ revogadaEm: new Date() })
    .where(
      and(
        eq(sessions.userId, input.userId),
        ne(sessions.id, input.sessionId),
        isNull(sessions.revogadaEm),
      ),
    );

  // Link de redefinição pedido antes da troca não pode mais valer.
  await db
    .update(passwordResetTokens)
    .set({ usadoEm: new Date() })
    .where(and(eq(passwordResetTokens.userId, input.userId), isNull(passwordResetTokens.usadoEm)));

  await db.insert(auditLog).values({
    userId: input.userId,
    acao: 'senha_trocada',
    entidade: 'users',
    entidadeId: input.userId,
  });
  return { ok: true };
}

export async function atualizarMeuNome(userId: string, nome: string): Promise<Resultado> {
  const limpo = nome.trim();
  if (limpo.length < 3 || !limpo.includes(' ')) return { ok: false, erro: 'Informe nome e sobrenome.' };
  if (limpo.length > 120) return { ok: false, erro: 'Nome longo demais.' };
  await serviceDb().update(users).set({ nome: limpo, atualizadoEm: new Date() }).where(eq(users.id, userId));
  return { ok: true };
}

/** Sai de todos os aparelhos, inclusive deste. */
export async function sairDeTodosOsAparelhos(userId: string): Promise<number> {
  const n = await revokeAllSessions(userId);
  await serviceDb().insert(auditLog).values({
    userId,
    acao: 'sessoes_encerradas',
    entidade: 'users',
    entidadeId: userId,
    depois: { sessoes: n },
  });
  return n;
}

/**
 * Pede o link. Não diz se a conta existe. Conta sem senha (comprador, que
 * entra por link mágico) também não recebe nada.
 */
export async function pedirRedefinicao(email: string, appUrl: string): Promise<void> {
  const db = serviceDb();
  const [u] = await db
    .select({ id: users.id, nome: users.nome, email: users.email, senhaHash: users.senhaHash, status: users.status })
    .from(users)
    .where(sql`lower(${users.email}) = lower(${email.trim()})`)
    .limit(1);
  if (!u?.senhaHash || u.status !== 'ativo') return;

  const token = randomBytes(32).toString('base64url');
  await db.insert(passwordResetTokens).values({
    userId: u.id,
    tokenHash: hash(token),
    expiraEm: new Date(Date.now() + VALIDADE_LINK_MS),
  });

  const link = `${appUrl}/redefinir-senha/${token}`;
  const r = await enviarEmail({
    para: u.email,
    assunto: 'Redefinir sua senha — YourTicket',
    html: moldura(
      `
<h1 style="margin:0;font-size:22px;line-height:1.25;">Redefinir sua senha</h1>
<p style="margin-top:12px;">Olá, ${esc(u.nome.split(' ')[0] ?? '')}. Recebemos um pedido para trocar a senha da sua conta.</p>
<div style="margin-top:20px;">
  <a href="${link}" style="display:inline-block;background:#5b4bff;color:#ffffff;text-decoration:none;padding:13px 22px;border-radius:10px;font-weight:600;">
    Criar senha nova
  </a>
</div>
<p style="margin-top:16px;color:#8a8b99;font-size:13px;">
  O link vale por 1 hora e uma vez só. Se não foi você, ignore este e-mail: a senha atual continua valendo.
</p>`,
    ),
    texto: `Para criar uma senha nova, abra: ${link}\nO link vale por 1 hora. Se não foi você, ignore.`,
  });
  if (!r.ok) console.error('[senha] falha ao enviar link', r.erro);
}

export async function linkValido(token: string): Promise<boolean> {
  const [t] = await serviceDb()
    .select({ id: passwordResetTokens.id })
    .from(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.tokenHash, hash(token)),
        isNull(passwordResetTokens.usadoEm),
        gt(passwordResetTokens.expiraEm, new Date()),
      ),
    )
    .limit(1);
  return Boolean(t);
}

/** Usa o link: grava a senha nova e derruba TODAS as sessões. */
export async function redefinirSenha(token: string, nova: string): Promise<Resultado> {
  const problema = validarNova(nova);
  if (problema) return { ok: false, erro: problema };

  // Hash antes da transação: é lento e não precisa segurar trava.
  const senhaHash = await hashPassword(nova);

  return serviceDb().transaction(async (tx) => {
    // Marca como usado na mesma instrução que confere: dois cliques no mesmo
    // link não redefinem duas vezes.
    const [t] = await tx
      .update(passwordResetTokens)
      .set({ usadoEm: new Date() })
      .where(
        and(
          eq(passwordResetTokens.tokenHash, hash(token)),
          isNull(passwordResetTokens.usadoEm),
          gt(passwordResetTokens.expiraEm, new Date()),
        ),
      )
      .returning({ userId: passwordResetTokens.userId });
    if (!t) return { ok: false, erro: 'Este link expirou ou já foi usado. Peça um novo.' } as const;

    await tx.update(users).set({ senhaHash, atualizadoEm: new Date() }).where(eq(users.id, t.userId));
    // Os outros links pedidos caem junto, e todas as sessões.
    await tx
      .update(passwordResetTokens)
      .set({ usadoEm: new Date() })
      .where(and(eq(passwordResetTokens.userId, t.userId), isNull(passwordResetTokens.usadoEm)));
    await tx
      .update(sessions)
      .set({ revogadaEm: new Date() })
      .where(and(eq(sessions.userId, t.userId), isNull(sessions.revogadaEm)));
    await tx.insert(auditLog).values({
      userId: t.userId,
      acao: 'senha_redefinida',
      entidade: 'users',
      entidadeId: t.userId,
    });
    return { ok: true } as const;
  });
}
