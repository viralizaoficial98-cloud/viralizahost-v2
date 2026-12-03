-- Entrega de domínios: destino DNS indicado pelo administrador (IP para o adddns) e identificação do dono do bloqueio.
-- O bloqueio expira ao fim de 120 s: só quem o detém pode libertá-lo (lock_token), para uma operação lenta não apagar o bloqueio da seguinte.
ALTER TABLE registrar_operations
  ADD COLUMN IF NOT EXISTS lock_token CHAR(36) NULL,
  ADD COLUMN IF NOT EXISTS dns_target_ip VARCHAR(45) NULL;
