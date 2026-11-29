ALTER TABLE "refunds" ADD COLUMN "ingressos_a_cancelar" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "avisar_comprador" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "efetivado_em" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "refunds_pendentes_idx" ON "refunds" USING btree ("solicitado_em") WHERE efetivado_em is null or status = 'processing';--> statement-breakpoint
-- Devoluções anteriores a esta migration já tiveram ingressos e pedido
-- atualizados na mesma execução: ficam como efetivadas. Exceção: a que ficou
-- `processing` sem resposta da PSP (o processo morreu antes) — essa a
-- reconciliação retoma inteira.
UPDATE "refunds" SET "efetivado_em" = coalesce("concluido_em", "solicitado_em")
 WHERE "status" <> 'requested' AND NOT ("status" = 'processing' AND "provider_refund_id" IS NULL);
