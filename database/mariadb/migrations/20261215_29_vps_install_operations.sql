-- Instalação/reinstalação de imagens num VPS (SO e painéis) com reserva atómica e estado recuperável.
-- active = 1 enquanto a operação não terminou: o índice único (service_id, active) impede duas operações em simultâneo para o mesmo VPS
-- (NULL não colide). Sem credenciais: só ids, rótulos, resultado e referências de acção do fornecedor.
CREATE TABLE IF NOT EXISTS vps_install_operations (
  id CHAR(36) NOT NULL PRIMARY KEY,
  service_id CHAR(36) NOT NULL,
  profile_id CHAR(36) NOT NULL,
  provider_vm_id VARCHAR(40) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'os',                 -- os | panel | app
  template_id VARCHAR(40) NOT NULL,
  template_label VARCHAR(160) NOT NULL,
  included_os VARCHAR(80) NULL,
  license_type VARCHAR(10) NULL,
  license_confirmed TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('reserved','sending','accepted','running','succeeded','failed','unknown') NOT NULL DEFAULT 'reserved',
  active TINYINT NULL DEFAULT 1,
  action_id VARCHAR(40) NULL,
  baseline_action BIGINT NULL,                            -- maior id de acção do fornecedor ANTES do pedido: só acções posteriores contam como prova
  message VARCHAR(400) NULL,
  requested_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  sent_at DATETIME(6) NULL,
  finished_at DATETIME(6) NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  UNIQUE KEY vps_install_active (service_id, active),
  KEY vps_install_service (service_id, requested_at)
);
