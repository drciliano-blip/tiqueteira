#!/usr/bin/env node
/**
 * Guarda das regras invioláveis — roda sozinho depois de cada edição do
 * Claude Code (hook PostToolUse em .claude/settings.json).
 *
 * Lê do stdin o JSON da ferramenta (Edit, MultiEdit ou Write), olha só o
 * TEXTO NOVO e, se achar um padrão de risco, devolve um lembrete ao agente
 * (código de saída 2 = a mensagem volta para o Claude, que deve conferir).
 * Não bloqueia nem desfaz nada: é o "falhar de forma visível" da palestra.
 *
 * Para testar à mão:
 *   echo '{"tool_input":{"file_path":"src/lib/fees.ts","new_string":"parseFloat(x)"}}' \
 *     | node scripts/guardas/checar-invariantes.mjs; echo $?
 */
import { relative } from 'node:path';

let entrada = '';
for await (const pedaco of process.stdin) entrada += pedaco;

let dados;
try {
  dados = JSON.parse(entrada);
} catch {
  process.exit(0); // sem JSON, nada a conferir
}

const ti = dados.tool_input ?? {};
const raiz = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const caminho = ti.file_path ? relative(raiz, ti.file_path) : '';
const textoNovo = [ti.new_string, ti.content, ...(ti.edits ?? []).map((e) => e.new_string)]
  .filter(Boolean)
  .join('\n');

if (!caminho.startsWith('src/') || !textoNovo) process.exit(0);

const avisos = [];

// Regra 4: dinheiro em CENTAVOS inteiros. money.ts é o único lugar que
// converte texto/decimal em centavos, então fica de fora.
const arquivoDeDinheiro =
  /^src\/(domain\/|lib\/(fees|payouts|refunds|cupons|pdv|inventory|webhook-processor|financeiro-queries|relatorios)\.ts|lib\/payments\/)/.test(
    caminho,
  );
if (arquivoDeDinheiro && /\bparseFloat\b|\.toFixed\(/.test(textoNovo)) {
  avisos.push(
    'Regra 4 (centavos inteiros): o trecho novo usa parseFloat ou toFixed em código de dinheiro. ' +
      'Converta com as funções de src/lib/money.ts e exiba com formatarBRL.',
  );
}

// Recurso de teste liberado "quando NÃO é produção" falha aberto: se APP_ENV
// for esquecida no deploy, o recurso aparece em produção. Prefira liberar
// só quando APP_ENV === 'development' for explícito.
if (/APP_ENV\s*!==\s*['"]production['"]/.test(textoNovo)) {
  avisos.push(
    'Fail-open: "APP_ENV !== production" libera o recurso se a variável faltar no deploy. ' +
      "Use APP_ENV === 'development' (fail-closed).",
  );
}

// Regra 2: status de pagamento só muda por webhook verificado.
if (
  !caminho.startsWith('src/domain/') &&
  !caminho.startsWith('src/lib/payments/') && // a PSP falsa simula a operadora
  !caminho.startsWith('src/db/') && // seed, ensaio e bench montam dados de teste
  caminho !== 'src/lib/webhook-processor.ts' &&
  /status:\s*['"](paid|refunded|partially_refunded|chargeback)['"]/.test(textoNovo) &&
  /\.(set|update)\(/.test(textoNovo)
) {
  avisos.push(
    'Regra 2: o trecho novo parece gravar status de pagamento fora do webhook. ' +
      'Status de pagamento só muda pelo webhook verificado, via máquina de estado em src/domain/.',
  );
}

if (avisos.length > 0) {
  console.error(`Guarda das regras invioláveis — ${caminho}:\n- ${avisos.join('\n- ')}\n` +
    'Confira e corrija, ou explique ao usuário por que é uma exceção (exceção = entrada em docs/decisoes.md).');
  process.exit(2);
}
process.exit(0);
