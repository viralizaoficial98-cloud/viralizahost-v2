-- ============================================================================
-- 25 — Venda e entrega de Cloud VPS: validação do pagamento ≠ ativação.
-- Idempotente. Só acrescenta colunas/tabelas; nada é alterado nem apagado.
--   · vps_provider_orders: quem iniciou a ativação e quando; estado da CONFIGURAÇÃO (/setup) separado do estado da
--     COMPRA (status); resultado da verificação plano→SKU/recursos/duração; divergências por aprovar/aprovadas;
--     Monarx pedido; método de identificação da VM (resposta, hostname, subscrição, heurística).
--   · vps_access_secrets: acesso inicial (senha root) CIFRADO (AES-256-GCM, WHM_ENCRYPTION_KEY), com validade e
--     revelação única ao cliente; o valor nunca vai para registos, comprovativos nem histórico da encomenda.
-- ============================================================================
ALTER TABLE vps_provider_orders
  ADD COLUMN IF NOT EXISTS started_by CHAR(36) NULL,
  ADD COLUMN IF NOT EXISTS started_at DATETIME(6) NULL,
  ADD COLUMN IF NOT EXISTS setup_status VARCHAR(20) NULL,
  ADD COLUMN IF NOT EXISTS setup_message VARCHAR(500) NULL,
  ADD COLUMN IF NOT EXISTS setup_at DATETIME(6) NULL,
  ADD COLUMN IF NOT EXISTS plan_check LONGTEXT NULL,
  ADD COLUMN IF NOT EXISTS divergence LONGTEXT NULL,
  ADD COLUMN IF NOT EXISTS monarx TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS match_kind VARCHAR(16) NULL;

CREATE TABLE IF NOT EXISTS vps_access_secrets (
  id          CHAR(36)     NOT NULL PRIMARY KEY,
  service_id  CHAR(36)     NOT NULL,
  kind        VARCHAR(20)  NOT NULL DEFAULT 'root_password',
  secret_enc  TEXT         NULL,
  created_by  CHAR(36)     NULL,
  created_at  DATETIME(6)  NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  expires_at  DATETIME(6)  NOT NULL,
  revealed_at DATETIME(6)  NULL,
  UNIQUE KEY uq_vps_secret (service_id, kind),
  KEY idx_vps_secret_exp (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Encomendas VPS com compra já feita antes desta migração: consideradas com ativação iniciada
UPDATE vps_provider_orders SET started_at = created_at WHERE started_at IS NULL AND status <> 'pending';
UPDATE vps_provider_orders SET setup_status = 'done' WHERE setup_status IS NULL AND status = 'active';
