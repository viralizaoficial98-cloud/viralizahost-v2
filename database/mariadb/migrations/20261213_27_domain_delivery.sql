-- Entrega automatizada de domínios («Aprovar e entregar domínio»): estado da entrega e do DNS por operação de registo,
-- e registo das zonas DNS criadas no WHM (uma por domínio: impede zonas duplicadas). Só acrescenta colunas/tabelas (idempotente).
-- Nenhum dado pessoal nem credencial é guardado nestas colunas (mensagens já sanitizadas).

ALTER TABLE registrar_operations
  ADD COLUMN IF NOT EXISTS delivery_stage VARCHAR(32) NULL,          -- validating | purchasing | setup | confirming | registered | dns | delivered
  ADD COLUMN IF NOT EXISTS dns_mode VARCHAR(16) NULL,                -- hosting | viraliza | external
  ADD COLUMN IF NOT EXISTS dns_stage VARCHAR(32) NULL,               -- waiting_hosting | applying_ns | zone_missing | zone_created | propagating | refused | wrong_delegation | confirmed | external_confirmed | failed
  ADD COLUMN IF NOT EXISTS dns_detail VARCHAR(500) NULL,
  ADD COLUMN IF NOT EXISTS last_response VARCHAR(500) NULL,
  ADD COLUMN IF NOT EXISTS approved_by CHAR(36) NULL,
  ADD COLUMN IF NOT EXISTS approved_at DATETIME(6) NULL;

CREATE TABLE IF NOT EXISTS domain_zones (
  id CHAR(36) NOT NULL PRIMARY KEY,
  domain VARCHAR(255) NOT NULL,
  service_id CHAR(36) NULL,
  server_id CHAR(36) NULL,
  status ENUM('creating','created','existing','failed') NOT NULL DEFAULT 'creating',
  source VARCHAR(20) NOT NULL DEFAULT 'delivery',                   -- delivery | hosting | existing
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY domain_zones_domain (domain)
);
