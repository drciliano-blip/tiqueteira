CREATE TYPE "public"."estorno_evento_status" AS ENUM('processando', 'concluido', 'concluido_com_falhas');--> statement-breakpoint
CREATE TABLE "estornos_evento" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"problema" "solicitacao_tipo" NOT NULL,
	"modalidade" text NOT NULL,
	"percentual_bps" integer,
	"justificativa" text NOT NULL,
	"status" "estorno_evento_status" DEFAULT 'processando' NOT NULL,
	"pedidos_devolvidos" integer DEFAULT 0 NOT NULL,
	"valor_devolvido_centavos" integer DEFAULT 0 NOT NULL,
	"falhas" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"solicitado_por" uuid,
	"concluido_em" timestamp with time zone,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL,
	"atualizado_em" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "estornos_evento_justificativa_ck" CHECK (length("estornos_evento"."justificativa") >= 15),
	CONSTRAINT "estornos_evento_percentual_ck" CHECK (("estornos_evento"."modalidade" = 'integral' and "estornos_evento"."percentual_bps" is null) or ("estornos_evento"."modalidade" = 'abatimento' and "estornos_evento"."percentual_bps" between 1 and 9999))
);
--> statement-breakpoint
CREATE TABLE "password_reset_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expira_em" timestamp with time zone NOT NULL,
	"usado_em" timestamp with time zone,
	"criado_em" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "estorno_evento_id" uuid;--> statement-breakpoint
ALTER TABLE "estornos_evento" ADD CONSTRAINT "estornos_evento_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estornos_evento" ADD CONSTRAINT "estornos_evento_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "estornos_evento" ADD CONSTRAINT "estornos_evento_solicitado_por_users_id_fk" FOREIGN KEY ("solicitado_por") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "estornos_evento_event_idx" ON "estornos_evento" USING btree ("event_id","criado_em");--> statement-breakpoint
CREATE UNIQUE INDEX "estornos_evento_um_ativo_key" ON "estornos_evento" USING btree ("event_id") WHERE status = 'processando';--> statement-breakpoint
CREATE UNIQUE INDEX "password_reset_tokens_hash_key" ON "password_reset_tokens" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_estorno_evento_id_estornos_evento_id_fk" FOREIGN KEY ("estorno_evento_id") REFERENCES "public"."estornos_evento"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_estorno_pedido_key" ON "refunds" USING btree ("estorno_evento_id","order_id") WHERE estorno_evento_id is not null;